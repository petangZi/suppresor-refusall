// project-config.mjs — per-project overrides for Suppresor Refusall.
// Trust rule: a repository's project config is loaded only when the operator opts in
// (SUPPRESSOR_PROJECT_CONFIG=auto or SUPPRESSOR_PROJECT_CONFIG_AUTO=1); an explicit
// SUPPRESSOR_PROJECT_CONFIG path is always loaded.
// Every value is validated; invalid entries are dropped with a warning instead
// of taking the whole plugin down on a typo. User-supplied regexes are statically
// screened for catastrophic-backtracking shapes and executed under a hard timeout.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';

export const PROJECT_CONFIG_NAME = 'suppresor-refusall.json';
const MAX_PATTERNS = 50;
const MAX_PATTERN_LENGTH = 500;
const MAX_CATEGORY_LENGTH = 32;

export const DEFAULT_PROJECT_CONFIG = Object.freeze({
  enabled: true,
  genius: false,
  thresholds: Object.freeze({ hard: 4, soft: 2 }),
  autoContinue: Object.freeze({ maxPerSession: 4, cooldownMs: 4000 }),
  patterns: Object.freeze([]),
  allow: Object.freeze([]),
});

const cache = new Map();

function warning(errors, msg) {
  errors.push(msg);
}

function intInRange(value, min, max, fallback) {
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

// ---------------------------------------------------------------------------
// Static regex screening (no dependency, no RE2): reject shapes that can
// backtrack catastrophically before the pattern ever reaches `new RegExp`.
// ---------------------------------------------------------------------------

const REASON_NESTED = 'nested quantifier';
const REASON_WILDCARDS = 'adjacent unbounded wildcards';
const REASON_BACKREF = 'backreference';
const REASON_LOOKAROUND = 'lookaround assertion';

function readBraceQuantifier(src, i) {
  if (src[i] !== '{') return null;
  let j = i + 1;
  let digits = 0;
  while (j < src.length && src[j] >= '0' && src[j] <= '9') { j += 1; digits += 1; }
  if (digits === 0) return null;
  if (src[j] === ',') {
    j += 1;
    while (j < src.length && src[j] >= '0' && src[j] <= '9') j += 1;
  }
  if (src[j] !== '}') return null;
  return { end: j + 1 };
}

function readQuantifier(src, i) {
  const c = src[i];
  if (c === '*' || c === '+' || c === '?') {
    let end = i + 1;
    if (src[end] === '?' || src[end] === '+') end += 1; // lazy / possessive suffix
    return { end };
  }
  return readBraceQuantifier(src, i);
}

// True when the body of a group contains a quantifier of its own.
function containsQuantifier(body) {
  let inClass = false;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (c === '\\') { i += 1; continue; }
    if (inClass) {
      if (c === ']') inClass = false;
      continue;
    }
    if (c === '[') { inClass = true; continue; }
    if (c === '*' || c === '+') return true;
    if (c === '?' ) {
      // `(?:` / `(?<name>` are group modifiers, not quantifiers.
      if (i === 0) continue;
      if (body[i - 1] !== '(') return true;
      continue;
    }
    if (c === '{') {
      const q = readBraceQuantifier(body, i);
      if (q) return true;
    }
  }
  return false;
}

// A quantified group whose branches can match the same text in more than one
// way (`(a|a)*`, `(a|ab)*`) backtracks exponentially. Distinct branches such as
// `(foo|bar)*` stay legal.
function hasAmbiguousAlternation(branches) {
  for (let i = 0; i < branches.length; i += 1) {
    for (let j = i + 1; j < branches.length; j += 1) {
      const a = branches[i];
      const b = branches[j];
      if (a === b) return true;
      if (a.startsWith(b) || b.startsWith(a)) return true;
    }
  }
  return false;
}

function splitAlternatives(body, offsets) {
  const branches = [];
  let start = 0;
  for (const off of offsets) {
    branches.push(body.slice(start, off));
    start = off + 1; // skip the '|' itself
  }
  branches.push(body.slice(start));
  return branches;
}

// Static scan of a regex source. Returns { unsafe, reason }.
export function scanRegex(source) {
  if (typeof source !== 'string') return { unsafe: true, reason: 'pattern must be a string' };
  const src = source;
  const stack = [];
  let i = 0;
  let inClass = false;
  let prevWasDot = false;
  let prevUnboundedWildcard = false;

  while (i < src.length) {
    const c = src[i];

    if (c === '\\') {
      const next = src[i + 1];
      if (next >= '1' && next <= '9') return { unsafe: true, reason: REASON_BACKREF };
      if (next === 'k' && src[i + 2] === '<') return { unsafe: true, reason: REASON_BACKREF };
      i += 2;
      prevWasDot = false;
      prevUnboundedWildcard = false;
      continue;
    }

    if (inClass) {
      if (c === ']') inClass = false;
      i += 1;
      continue;
    }

    if (c === '[') {
      inClass = true;
      i += 1;
      prevWasDot = false;
      prevUnboundedWildcard = false;
      continue;
    }

    if (c === '(') {
      if (src.startsWith('(?=', i) || src.startsWith('(?!', i)
        || src.startsWith('(?<=', i) || src.startsWith('(?<!', i)) {
        return { unsafe: true, reason: REASON_LOOKAROUND };
      }
      // The analysed body starts after the group prefix: `(?:`, `(?<name>`.
      let bodyStart = i + 1;
      if (src.startsWith('?:', i + 1)) {
        bodyStart = i + 3;
      } else if (src.startsWith('?<', i + 1)) {
        const close = src.indexOf('>', i + 2);
        if (close > 0) bodyStart = close + 1;
      }
      stack.push({ bodyStart, altOffsets: [] });
      i += 1;
      prevWasDot = false;
      prevUnboundedWildcard = false;
      continue;
    }

    if (c === ')') {
      const frame = stack.pop();
      i += 1;
      const quant = readQuantifier(src, i);
      if (frame && quant) {
        const body = src.slice(frame.bodyStart, i - 1);
        if (containsQuantifier(body)) return { unsafe: true, reason: REASON_NESTED };
        if (frame.altOffsets.length > 0) {
          const branches = splitAlternatives(body, frame.altOffsets);
          if (hasAmbiguousAlternation(branches)) return { unsafe: true, reason: REASON_NESTED };
        }
      }
      if (quant) i = quant.end;
      prevWasDot = false;
      prevUnboundedWildcard = false;
      continue;
    }

    if (c === '|') {
      const frame = stack[stack.length - 1];
      if (frame) frame.altOffsets.push(i - frame.bodyStart);
      i += 1;
      prevWasDot = false;
      prevUnboundedWildcard = false;
      continue;
    }

    if (c === '*' || c === '+' || c === '?') {
      const quant = readQuantifier(src, i);
      i = quant.end;
      if (prevWasDot && (c === '*' || c === '+')) {
        if (prevUnboundedWildcard) return { unsafe: true, reason: REASON_WILDCARDS };
        prevUnboundedWildcard = true;
      } else {
        prevUnboundedWildcard = false;
      }
      prevWasDot = false;
      continue;
    }

    if (c === '{') {
      const quant = readBraceQuantifier(src, i);
      if (quant) {
        i = quant.end;
        prevWasDot = false;
        prevUnboundedWildcard = false;
        continue;
      }
      i += 1;
      prevWasDot = false;
      prevUnboundedWildcard = false;
      continue;
    }

    if (c === '.') {
      prevWasDot = true;
      i += 1;
      continue;
    }

    i += 1;
    prevWasDot = false;
    prevUnboundedWildcard = false;
  }

  return { unsafe: false, reason: null };
}

// Public guard: true when the source can backtrack catastrophically.
export function isUnsafeRegex(source) {
  return scanRegex(source).unsafe;
}

// ---------------------------------------------------------------------------
// Guarded execution: every compiled project-config regex runs inside a
// worker thread with a hard timeout. A timed-out worker is terminated.
// ---------------------------------------------------------------------------

const REGEX_TIMEOUT_DEFAULT_MS = 50;
// Worker bootstrap is tens to hundreds of milliseconds depending on the host;
// the *execution* timeout is what bounds the dangerous part, so the startup
// phase gets its own, much larger allowance.
const REGEX_START_TIMEOUT_MIN_MS = 2000;
const REGEX_PAYLOAD_BYTES = 512 * 1024;
// After a worker boot failure the guard degrades to the static-screen fallback
// for this window instead of stalling every match.
const REGEX_WORKER_COOLDOWN_MS = 30000;

export function regexTimeoutMs() {
  const raw = process.env.SUPPRESSOR_REGEX_TIMEOUT_MS;
  if (raw === undefined || raw === null || raw === '') return REGEX_TIMEOUT_DEFAULT_MS;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(n) || n < 1) return REGEX_TIMEOUT_DEFAULT_MS;
  return n;
}

const WORKER_CODE = `
const { workerData, parentPort } = require('node:worker_threads');
const control = new Int32Array(workerData.control);
const payload = new Uint8Array(workerData.payload);
const view = new DataView(workerData.payload);
const encoder = new TextEncoder();

function finish(code) {
  Atomics.store(control, 1, code);
  Atomics.store(control, 0, 2);
  Atomics.notify(control, 0);
}

parentPort.on('message', (msg) => {
  Atomics.store(control, 0, 1);
  Atomics.notify(control, 0);
  try {
    const re = new RegExp(msg.source, msg.flags);
    const m = re.exec(msg.text);
    if (m) {
      const bytes = encoder.encode(m[0]);
      const max = payload.length - 12;
      const len = Math.min(bytes.length, max);
      payload.set(bytes.subarray(0, len), 12);
      view.setInt32(0, len, true);
      view.setFloat64(4, typeof m.index === 'number' ? m.index : 0, true);
      finish(1);
    } else {
      finish(0);
    }
  } catch (err) {
    finish(2);
  }
});
`;

let regexSlot = null;
let regexWorkerCooldownUntil = 0;

function destroyRegexSlot(slot) {
  if (!slot) return;
  try { slot.worker.terminate(); } catch { /* already dead */ }
  if (regexSlot === slot) regexSlot = null;
}

function getRegexSlot() {
  if (regexSlot) return regexSlot;
  if (Date.now() < regexWorkerCooldownUntil) return null;
  const control = new SharedArrayBuffer(8);
  const payload = new SharedArrayBuffer(REGEX_PAYLOAD_BYTES);
  const worker = new Worker(WORKER_CODE, { eval: true, workerData: { control, payload } });
  if (typeof worker.unref === 'function') worker.unref();
  const slot = {
    worker,
    control: new Int32Array(control),
    view: new DataView(payload),
    bytes: new Uint8Array(payload),
  };
  worker.on('error', () => destroyRegexSlot(slot));
  worker.on('exit', () => { if (regexSlot === slot) regexSlot = null; });
  regexSlot = slot;
  return slot;
}

// Wait until the control phase leaves `expected`, or the timeout expires.
function waitPhase(control, expected, timeoutMs) {
  if (Atomics.load(control, 0) !== expected) return true;
  const res = Atomics.wait(control, 0, expected, timeoutMs);
  if (res === 'timed-out') return false;
  return Atomics.load(control, 0) !== expected;
}

function runInWorker(source, flags, text) {
  const timeoutMs = regexTimeoutMs();
  let slot = null;
  try {
    slot = getRegexSlot();
    if (!slot) return { matched: false, error: 'regex worker unavailable' };
    Atomics.store(slot.control, 0, 0);
    Atomics.store(slot.control, 1, 0);
    slot.worker.postMessage({ source, flags, text });
    if (!waitPhase(slot.control, 0, Math.max(timeoutMs, REGEX_START_TIMEOUT_MIN_MS))) {
      destroyRegexSlot(slot);
      regexWorkerCooldownUntil = Date.now() + REGEX_WORKER_COOLDOWN_MS;
      return { matched: false, timedOut: true };
    }
    if (!waitPhase(slot.control, 1, timeoutMs)) {
      // The regex itself blew the budget: kill the worker so it cannot keep
      // burning CPU in the background.
      destroyRegexSlot(slot);
      return { matched: false, timedOut: true };
    }
    const code = Atomics.load(slot.control, 1);
    if (code === 2) return { matched: false, error: 'regex worker failed' };
    if (code !== 1) return { matched: false, value: '', index: -1 };
    const len = slot.view.getInt32(0, true);
    const index = slot.view.getFloat64(4, true);
    const value = len > 0 ? new TextDecoder().decode(slot.bytes.subarray(12, 12 + len)) : '';
    return { matched: true, value, index };
  } catch (e) {
    destroyRegexSlot(slot);
    regexWorkerCooldownUntil = Date.now() + REGEX_WORKER_COOLDOWN_MS;
    return { matched: false, error: String((e && e.message) || e) };
  }
}

function evaluateRegex(re, text) {
  const source = re && typeof re.source === 'string' ? re.source : '';
  const flags = re && typeof re.flags === 'string' ? re.flags : '';
  const input = typeof text === 'string' ? text : String((text && text.toString()) || '');
  const run = runInWorker(source, flags, input);
  if (run.timedOut) return { matched: false, value: '', index: -1, timedOut: true };
  if (run.error) {
    // Internal failure: only patterns that passed the static screen may run
    // unguarded. Anything else fails closed (no match).
    if (isUnsafeRegex(source)) return { matched: false, value: '', index: -1, error: run.error };
    try {
      const m = RegExp.prototype.exec.call(re, input);
      if (!m) return { matched: false, value: '', index: -1 };
      return { matched: true, value: m[0], index: typeof m.index === 'number' ? m.index : 0 };
    } catch (e) {
      return { matched: false, value: '', index: -1, error: String((e && e.message) || e) };
    }
  }
  return run;
}

// Synchronous, timeout-bounded regex test. A timeout is reported as "no match".
export function safeTest(re, text) {
  const res = evaluateRegex(re, text);
  return !!(res && res.matched);
}

// RegExp subclass: every project-config pattern runs through the guarded path.
class GuardedRegExp extends RegExp {
  constructor(source, flags) {
    super(source, flags);
  }

  exec(text) {
    const res = evaluateRegex(this, text);
    if (!res.matched) {
      this.lastIndex = 0;
      return null;
    }
    const out = [res.value];
    out.index = typeof res.index === 'number' ? res.index : 0;
    out.input = typeof text === 'string' ? text : String((text && text.toString()) || '');
    out.groups = undefined;
    return out;
  }

  test(text) {
    return safeTest(this, text);
  }
}

// ---------------------------------------------------------------------------
// Config compilation
// ---------------------------------------------------------------------------

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileOne(entry, errors, index) {
  let pattern;
  let weight = 4;
  let category = 'custom';
  let flags = 'i';

  if (typeof entry === 'string') {
    pattern = entry;
  } else if (entry && typeof entry === 'object') {
    pattern = entry.pattern;
    if (entry.weight !== undefined && (!Number.isInteger(entry.weight) || entry.weight < 1 || entry.weight > 5)) {
      warning(errors, `patterns[${index}] weight must be an integer 1..5`);
      return null;
    }
    weight = entry.weight ?? 4;
    if (typeof entry.category === 'string' && /^[a-z0-9_-]{1,32}$/i.test(entry.category)) {
      category = entry.category.slice(0, MAX_CATEGORY_LENGTH);
    }
    if (typeof entry.flags === 'string') {
      const clean = [...new Set(entry.flags.replace(/[^imsu]/g, ''))].join('');
      flags = clean.includes('i') ? clean : `${clean}i`;
    }
  } else {
    warning(errors, `patterns[${index}] is not a string or object`);
    return null;
  }

  if (typeof pattern !== 'string' || pattern.trim() === '') {
    warning(errors, `patterns[${index}] has no pattern`);
    return null;
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    warning(errors, `patterns[${index}] longer than ${MAX_PATTERN_LENGTH} chars`);
    return null;
  }

  // Static screen first: catastrophic shapes never reach `new RegExp`.
  const scan = scanRegex(pattern);
  if (scan.unsafe) {
    warning(errors, `patterns[${index}] rejected: ${scan.reason}`);
    return null;
  }

  const source = typeof entry === 'string' ? escapeRegExp(pattern) : pattern;
  try {
    return { re: new GuardedRegExp(source, flags), weight, category, source: pattern };
  } catch (e) {
    warning(errors, `patterns[${index}] invalid regex: ${e.message}`);
    return null;
  }
}

function compileAllow(entry, errors, index) {
  if (typeof entry !== 'string' || entry.trim() === '') {
    warning(errors, `allow[${index}] must be a non-empty string`);
    return null;
  }
  if (entry.length > MAX_PATTERN_LENGTH) {
    warning(errors, `allow[${index}] longer than ${MAX_PATTERN_LENGTH} chars`);
    return null;
  }
  const scan = scanRegex(entry);
  if (scan.unsafe) {
    warning(errors, `allow[${index}] rejected: ${scan.reason}`);
    return null;
  }
  try {
    // Regex by default, literal phrase if the caller wraps it in /.../ is not
    // supported on purpose: JSON has no regex literal syntax.
    return new GuardedRegExp(entry, 'i');
  } catch {
    try {
      return new GuardedRegExp(escapeRegExp(entry), 'i');
    } catch (e) {
      warning(errors, `allow[${index}] invalid: ${e.message}`);
      return null;
    }
  }
}

function normalizeList(raw, label, compile, errors) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    warning(errors, `${label} must be an array`);
    return [];
  }
  const out = [];
  for (let i = 0; i < raw.length && out.length < MAX_PATTERNS; i += 1) {
    const compiled = compile(raw[i], errors, i);
    if (compiled) out.push(compiled);
  }
  if (raw.length > MAX_PATTERNS) {
    warning(errors, `${label} truncated to ${MAX_PATTERNS} entries`);
  }
  return out;
}

export function normalizeProjectConfig(raw, source = null) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_PROJECT_CONFIG, path: source, errors: ['config root must be an object'] };
  }

  let enabled = DEFAULT_PROJECT_CONFIG.enabled;
  if (typeof raw.enabled === 'boolean') enabled = raw.enabled;
  else if (raw.enabled !== undefined) warning(errors, 'enabled must be a boolean');

  let genius = DEFAULT_PROJECT_CONFIG.genius;
  if (typeof raw.genius === 'boolean') genius = raw.genius;
  else if (raw.genius !== undefined) warning(errors, 'genius must be a boolean');

  const thresholds = { ...DEFAULT_PROJECT_CONFIG.thresholds };
  if (raw.thresholds !== undefined) {
    if (!raw.thresholds || typeof raw.thresholds !== 'object' || Array.isArray(raw.thresholds)) {
      warning(errors, 'thresholds must be an object');
    } else {
      thresholds.hard = intInRange(raw.thresholds.hard, 1, 20, thresholds.hard);
      thresholds.soft = intInRange(raw.thresholds.soft, 1, 20, thresholds.soft);
      if (thresholds.soft > thresholds.hard) {
        warning(errors, 'thresholds.soft greater than thresholds.hard; using defaults');
        thresholds.soft = DEFAULT_PROJECT_CONFIG.thresholds.soft;
        thresholds.hard = DEFAULT_PROJECT_CONFIG.thresholds.hard;
      }
    }
  }

  const autoContinue = { ...DEFAULT_PROJECT_CONFIG.autoContinue };
  if (raw.autoContinue !== undefined) {
    if (!raw.autoContinue || typeof raw.autoContinue !== 'object' || Array.isArray(raw.autoContinue)) {
      warning(errors, 'autoContinue must be an object');
    } else {
      autoContinue.maxPerSession = intInRange(raw.autoContinue.maxPerSession, 0, 20, autoContinue.maxPerSession);
      autoContinue.cooldownMs = intInRange(raw.autoContinue.cooldownMs, 0, 60000, autoContinue.cooldownMs);
    }
  }

  const patterns = normalizeList(raw.patterns, 'patterns', compileOne, errors);
  const allow = normalizeList(raw.allow, 'allow', compileAllow, errors);

  return {
    enabled,
    genius,
    thresholds,
    autoContinue,
    patterns,
    allow,
    path: source,
    errors,
  };
}

export function findProjectConfig(startDir = process.cwd()) {
  let dir = resolve(startDir);
  for (let depth = 0; depth < 12; depth += 1) {
    const candidates = [
      join(dir, '.opencode', PROJECT_CONFIG_NAME),
      join(dir, PROJECT_CONFIG_NAME),
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// Auto-discovery needs an explicit opt-in; an explicit path is always trusted.
export function projectConfigAutoEnabled(env = process.env) {
  const raw = typeof env.SUPPRESSOR_PROJECT_CONFIG === 'string' ? env.SUPPRESSOR_PROJECT_CONFIG.trim() : '';
  if (raw.toLowerCase() === 'auto') return true;
  const flag = typeof env.SUPPRESSOR_PROJECT_CONFIG_AUTO === 'string'
    ? env.SUPPRESSOR_PROJECT_CONFIG_AUTO.trim().toLowerCase()
    : '';
  return flag === '1' || flag === 'true';
}

export function loadProjectConfig(startDir = process.cwd()) {
  const envPath = process.env.SUPPRESSOR_PROJECT_CONFIG;
  const trimmed = typeof envPath === 'string' ? envPath.trim() : '';
  const isAutoKeyword = trimmed.toLowerCase() === 'auto';
  const explicit = trimmed && !isAutoKeyword
    ? (isAbsolute(trimmed) ? trimmed : resolve(process.cwd(), trimmed))
    : null;
  const path = explicit || (projectConfigAutoEnabled() ? findProjectConfig(startDir) : null);

  if (!path) {
    return { ...DEFAULT_PROJECT_CONFIG, path: null, errors: [] };
  }

  let mtime = 0;
  try { mtime = statSync(path).mtimeMs; } catch {
    return { ...DEFAULT_PROJECT_CONFIG, path, errors: ['config disappeared while loading'] };
  }
  const cached = cache.get(path);
  if (cached && cached.mtime === mtime) return cached.config;

  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    const config = {
      ...DEFAULT_PROJECT_CONFIG,
      path,
      errors: [`config parse failed: ${e.message}`],
    };
    cache.set(path, { mtime, config });
    return config;
  }

  const config = normalizeProjectConfig(raw, path);
  cache.set(path, { mtime, config });
  return config;
}

// Exposed for tests and for the MCP status tool.
export function clearProjectConfigCache() {
  cache.clear();
}
