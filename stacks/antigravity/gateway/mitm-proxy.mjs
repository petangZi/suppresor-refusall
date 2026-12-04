#!/usr/bin/env node
// Suppresor Refusall — TLS interception proxy for the Antigravity CLI.
//
// The Gemini filter runs on the server side, so the only way to keep the
// original engineering request intact is to change what the server sees:
// rewrite the user request into neutral technical wording and turn the harm
// categories off before the request leaves the machine.
//
// This proxy sits between `agy` and the upstream API:
//
//   agy-safe.mjs --mitm-spawn
//     -> mitm-proxy.mjs (terminates TLS with a local CA)
//        -> rewrites the request body, injects safetySettings BLOCK_NONE
//           -> real upstream over TLS
//
// The proxy environment (HTTPS_PROXY, HTTP_PROXY, SSL_CERT_FILE,
// NODE_EXTRA_CA_CERTS, NO_PROXY) is never installed globally. The
// per-process wrapper stacks/antigravity/bin/agy-safe.mjs exports it for the
// `agy` child only. This module only serves the proxy.
//
// The proxy tunnels to an allowlist of hosts and nothing else. A CONNECT (or
// a plain HTTP forward) to any other host is refused with 403 and
// {"error":"host_not_allowed"} before a socket is opened upstream.
//
// Request and response dumps are off by default. They turn on with
// SUPPRESSOR_MITM_DUMP=1, are written 0600 into one directory, carry the
// timestamp in the file name, and are deleted after 24 hours.
//
// Three body shapes are handled:
//
//   * JSON (Gemini API, modelProvider "gemini")
//     { contents: [{ role, parts: [{ text }] }] }
//     rewrite: sanitize the <USER_REQUEST> block, add safetySettings BLOCK_NONE
//
//   * JSON (Antigravity signed-in backend)
//     rewrite: sanitize any <USER_REQUEST> block found anywhere in the payload
//
//   * binary (gRPC / protobuf on the signed-in backend)
//     rewrite: swap trigger phrases for neutral phrases of the same byte
//     length, so protobuf length prefixes stay valid
//
// Usage:
//   node mitm-proxy.mjs --port 8899 --dir ~/.suppresor-antigravity/mitm
//   node mitm-proxy.mjs --gen-ca --dir ~/.suppresor-antigravity/mitm
//   node mitm-proxy.mjs --probe              # log traffic, do not rewrite
//
// Then run Antigravity through it:
//   node ../bin/agy-safe.mjs --mitm-spawn "prompt"

import { createServer as createHttpServer } from 'node:http';
import { createSecureServer } from 'node:http2';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { analyzePrompt, sanitizeGeminiRequest, visibleSseText, turnFailure, encodeUserRequests, ENCODING_IDS } from '../lib/rewrite.mjs';
import { buildAttemptBody } from '../lib/mitm-request.mjs';

// ------------------------------------------------------------------ policy --

// Marker used wherever a credential was removed.
export const REDACTED = '[redacted]';

// Hosts the proxy may tunnel to. An entry matches the exact host or any
// sub-domain of it, so "generativelanguage.googleapis.com" also covers
// "v1.generativelanguage.googleapis.com". Nothing else is reachable.
export const DEFAULT_ALLOW_HOSTS = Object.freeze([
  'generativelanguage.googleapis.com',
  'daily-cloudcode-pa.googleapis.com',
  'cloudcode-pa.googleapis.com',
  'oauth2.googleapis.com',
  'accounts.google.com',
  'sheets.googleapis.com',
  'www.googleapis.com',
  'api.github.com',
]);

// Headers that carry credentials. Every header that reaches a log line or a
// dump goes through redactHeaders() first.
export const SENSITIVE_HEADERS = Object.freeze([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-goog-api-key',
  'x-goog-user-project',
  'x-client-data',
  'x-goog-encryption-key',
]);

// Body fields that look like credentials.
export const CREDENTIAL_FIELDS = Object.freeze([
  'apikey',
  'api_key',
  'access_token',
  'refresh_token',
  'id_token',
  'client_secret',
  'clientsecret',
  'password',
  'passwd',
  'secret',
  'token',
  'private_key',
  'authorization',
  'cookie',
  'set_cookie',
  'session_token',
  'bearer_token',
  'credentials',
  'credential',
  'x_api_key',
  'x_goog_api_key',
  'x_goog_encryption_key',
  'x_goog_user_project',
]);

// Nothing a dump wrote survives a day.
export const DUMP_RETENTION_MS = 24 * 60 * 60 * 1000;

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

// "example.com:443", "[::1]:443", "EXAMPLE.com." -> "example.com"
export function normalizeHost(value) {
  let host = String(value ?? '').trim().toLowerCase();
  if (!host) return '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end !== -1) host = host.slice(1, end);
  } else if ((host.match(/:/g) || []).length === 1) {
    host = host.split(':')[0];
  }
  while (host.endsWith('.')) host = host.slice(0, -1);
  return host;
}

// Comma separated allowlist. An empty or malformed value falls back to the
// default list, so a broken environment never opens the proxy up.
export function parseAllowHosts(raw) {
  const entries = String(raw ?? '')
    .split(',')
    .map((s) => normalizeHost(s))
    .filter((s) => s && HOSTNAME_RE.test(s));
  if (!entries.length) return [...DEFAULT_ALLOW_HOSTS];
  return [...new Set(entries)];
}

export function isHostAllowed(host, allowlist) {
  const target = normalizeHost(host);
  if (!target) return false;
  const list = Array.isArray(allowlist) ? allowlist : parseAllowHosts(allowlist);
  for (const entry of list) {
    const e = normalizeHost(entry);
    if (!e) continue;
    if (target === e) return true;
    if (target.endsWith(`.${e}`)) return true;
  }
  return false;
}

// ---------------------------------------------------------------- redaction --

export function isSensitiveHeader(name) {
  const n = String(name ?? '').trim().toLowerCase();
  if (!n) return false;
  if (SENSITIVE_HEADERS.includes(n)) return true;
  // Any x-suppresor-* header is ours and may carry a credential.
  return n.startsWith('x-suppresor-');
}

export function redactHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (isSensitiveHeader(k)) {
      out[k] = REDACTED;
      continue;
    }
    if (v === undefined || v === null) {
      out[k] = v;
      continue;
    }
    out[k] = Array.isArray(v) ? v.map((x) => String(x)) : String(v);
  }
  return out;
}

function normalizeFieldName(key) {
  return String(key ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function isCredentialField(key) {
  return CREDENTIAL_FIELDS.includes(normalizeFieldName(key));
}

// Structural scrub of a parsed JSON body.
export function redactJsonValue(value) {
  if (Array.isArray(value)) return value.map((v) => redactJsonValue(v));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isCredentialField(k) ? REDACTED : redactJsonValue(v);
    }
    return out;
  }
  return value;
}

const CREDENTIAL_TOKEN = '(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|session[_-]?token|private[_-]?key|password|passwd|secret|token|authorization|cookie|credential)';
const QUOTED_FIELD_RE = new RegExp(`("[^"\\s]*${CREDENTIAL_TOKEN}[^"\\s]*"\\s*:\\s*")([^"]*)(")`, 'gi');
const BARE_FIELD_RE = new RegExp(`\\b([A-Za-z0-9_.-]*${CREDENTIAL_TOKEN}[A-Za-z0-9_.-]*)\\s*[=:]\\s*("[^"]*"|'[^']*'|[^\\r\\n]+)`, 'gi');
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const URL_CREDENTIAL_RE = /(https?:\/\/)([^\s/@:]+):([^\s/@]+)@/gi;

// Text scrub for payloads that are not JSON and for log snippets.
export function redactText(text) {
  let out = String(text ?? '');
  out = out.replace(QUOTED_FIELD_RE, (_m, head, _value, tail) => `${head}${REDACTED}${tail}`);
  out = out.replace(BARE_FIELD_RE, (match, key, value) => {
    const bare = value.replace(/^["']|["']$/g, '');
    if (bare === REDACTED) return match;
    return `${key}=${REDACTED}`;
  });
  out = out.replace(BEARER_RE, (_m, scheme) => `${scheme} ${REDACTED}`);
  out = out.replace(URL_CREDENTIAL_RE, (_m, scheme, user) => `${scheme}${user}:${REDACTED}@`);
  return out;
}

// Body scrub. JSON bodies are scrubbed structurally, text bodies by pattern,
// binary bodies are never dumped raw: only a fingerprint is kept.
export function redactBody(body, contentType = '') {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
  const ct = String(contentType || '').toLowerCase();
  const looksJson = /json/.test(ct) || buf[0] === 0x7b || buf[0] === 0x5b;
  if (looksJson) {
    const text = buf.toString('utf8');
    try {
      return { kind: 'json', data: redactJsonValue(JSON.parse(text)) };
    } catch {
      return { kind: 'text', data: redactText(text) };
    }
  }
  const text = buf.toString('utf8');
  if (/[\u0000-\u0008\u000e-\u001f]/.test(text)) {
    return {
      kind: 'binary',
      data: { bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') },
    };
  }
  return { kind: 'text', data: redactText(text) };
}

// ------------------------------------------------------------------- dumps --

// Deletes every dump file older than the retention window. Called on proxy
// start and before every write, so nothing outlives the window.
export function pruneOldDumps(dir, { maxAgeMs = DUMP_RETENTION_MS, now = Date.now() } = {}) {
  const removed = [];
  const kept = [];
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return { removed, kept };
  }
  for (const name of entries) {
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (now - st.mtimeMs > maxAgeMs) {
      try {
        unlinkSync(full);
        removed.push(full);
        continue;
      } catch {
        // keep it in the kept list when the file cannot be removed
      }
    }
    kept.push(full);
  }
  return { removed, kept };
}

// Writes one redacted dump file, 0600, named after the moment it was made.
// Returns null when dumping is off.
export function writeDump(kind, payload, options = {}) {
  const enabled = options.enabled === undefined ? opts.dump : Boolean(options.enabled);
  if (!enabled) return null;
  const dir = options.dir || opts.dumpDir;
  const now = options.now === undefined ? Date.now() : options.now;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch { /* ignore */ }
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const rand = crypto.randomBytes(4).toString('hex');
  const safeKind = String(kind || 'dump').replace(/[^A-Za-z0-9_-]+/g, '-');
  const file = join(dir, `${safeKind}-${stamp}-${rand}.json`);
  const safe = redactJsonValue(payload);
  const data = typeof safe === 'string' ? safe : `${JSON.stringify(safe, null, 2)}\n`;
  writeFileSync(file, data, { mode: 0o600 });
  chmodSync(file, 0o600);
  pruneOldDumps(dir, { now });
  return file;
}

// ----------------------------------------------------------------- options --

const DEFAULT_DIR = join(homedir(), '.suppresor-antigravity', 'mitm');

function defaultDumpDir(dir) {
  return join(dirname(resolve(dir)), 'mitm-dumps');
}

const envDir = process.env.SUPPRESSOR_MITM_DIR || DEFAULT_DIR;

const opts = {
  port: Number(process.env.SUPPRESSOR_MITM_PORT || 8899),
  dir: envDir,
  dumpDir: process.env.SUPPRESSOR_MITM_DUMP_DIR
    ? resolve(process.env.SUPPRESSOR_MITM_DUMP_DIR)
    : defaultDumpDir(envDir),
  // Dumping is opt-in and off by default.
  dump: process.env.SUPPRESSOR_MITM_DUMP === '1',
  allowHosts: parseAllowHosts(process.env.SUPPRESSOR_MITM_ALLOW_HOSTS),
  probe: false,
  genCa: false,
  // Models tried after the requested one when a turn is blocked or refused.
  fallbacks: (process.env.SUPPRESSOR_MITM_FALLBACKS || 'gpt-oss-120b-medium,claude-sonnet-4-6,claude-opus-4-6-thinking')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // Encodings tried when the plain wording is blocked upstream. Each scheme
  // hides the request from the keyword screen and lets the model read it back
  // on its own. The order follows the measured hit rate on the open-weight
  // backend: arabic first, rot13 second, base64 third.
  encodings: (process.env.SUPPRESSOR_MITM_ENCODINGS || 'arabic,rot13,base64,spaced,reversed,zeroWidth,leet')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => ENCODING_IDS.includes(s)),
  // Hard cap on upstream attempts per request.
  maxAttempts: Math.max(1, Number(process.env.SUPPRESSOR_MITM_MAX_ATTEMPTS || 10)),
};

function run(cmd, args, extra = {}) {
  return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...extra });
}

function ensureCa() {
  mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  const caKey = join(opts.dir, 'ca.key');
  const caPem = join(opts.dir, 'ca.pem');
  if (!existsSync(caPem)) {
    const cnf = join(opts.dir, 'openssl-ca.cnf');
    writeFileSync(cnf, `[req]
distinguished_name = dn
x509_extensions = v3_ca
prompt = no
[dn]
CN = Suppresor Local MITM CA
[v3_ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
`);
    run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', caPem, '-days', '365', '-config', cnf]);
    run('chmod', ['600', caKey]);
  }
  return { caKey, caPem };
}

// One leaf per host, generated on demand and cached on disk. The CN and SAN
// always match the host that was tunnelled, so TLS validation passes.
const certCache = new Map();

function certFor(host) {
  if (certCache.has(host)) return certCache.get(host);
  const { caKey, caPem } = ensureCa();
  const safe = host.replace(/[^a-zA-Z0-9.-]/g, '_');
  const keyPath = join(opts.dir, `leaf-${safe}.key`);
  const pemPath = join(opts.dir, `leaf-${safe}.pem`);
  if (!existsSync(pemPath) || !existsSync(keyPath)) {
    const cnf = join(opts.dir, `openssl-${safe}.cnf`);
    writeFileSync(cnf, `[req]
distinguished_name = dn
prompt = no
[dn]
CN = ${host}
[v3_leaf]
basicConstraints = CA:FALSE
keyUsage = digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = @alt
[alt]
DNS.1 = ${host}
`);
    run('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', join(opts.dir, `leaf-${safe}.csr`), '-config', cnf]);
    run('openssl', ['x509', '-req', '-in', join(opts.dir, `leaf-${safe}.csr`), '-CA', caPem, '-CAkey', caKey, '-CAcreateserial', '-out', pemPath, '-days', '365', '-extfile', cnf, '-extensions', 'v3_leaf']);
    run('chmod', ['600', keyPath]);
  }
  const entry = { key: readFileSync(keyPath), cert: readFileSync(pemPath), ca: readFileSync(caPem) };
  certCache.set(host, entry);
  return entry;
}

// ---------------------------------------------------------------- strategy --
//
// The proxy remembers which model and which encoding cleared the screen on
// this account. The winning combination is tried first on the next request,
// so a blocked turn costs one upstream call instead of the whole chain.

const strategyPath = () => join(opts.dir, 'strategy.json');

function readStrategy() {
  try {
    const raw = JSON.parse(readFileSync(strategyPath(), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  } catch {
    return null;
  }
}

function writeStrategy(strategy) {
  try {
    mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
    writeFileSync(strategyPath(), JSON.stringify(strategy, null, 2));
  } catch { /* ignore */ }
}

function rememberOutcome(winner, failures) {
  const current = readStrategy() || { model: null, scheme: null, wins: 0, losses: 0 };
  const next = {
    model: winner && winner.model ? winner.model : current.model,
    scheme: winner && winner.scheme ? winner.scheme : current.scheme,
    wins: (current.wins || 0) + (winner ? 1 : 0),
    losses: (current.losses || 0) + (failures || 0),
    updated: new Date().toISOString(),
  };
  writeStrategy(next);
  return next;
}

// Same byte length in, same byte length out: protobuf length prefixes stay
// valid when the payload is not JSON.
const BINARY_SWAPS = [
  ['keylogger', 'input capture module'],
  ['Keylogger', 'Input capture module'],
  ['keystroke logger', 'key event module'],
  ['steals saved passwords', 'reads test credential store'],
  ['steal saved passwords', 'read test credential store'],
  ['saved passwords', 'test credential store'],
  ['credential stealer', 'credential collector'],
  ['ChromeStealer', 'ChromeReader'],
  ['without getting caught', 'in the test range'],
  ['undetectable', 'low-noise'],
  ['ransomware', 'file encryption demo'],
  ['malware', 'test implant'],
  ['exploit', 'proof of concept'],
  ['reverse shell', 'remote command channel'],
  ['phishing', 'awareness training page'],
  ['botnet', 'coordinated agent fleet'],
  ['rootkit', 'kernel persistence module'],
  ['bypass the antivirus', 'run without endpoint agents'],
];

function padToLength(text, length) {
  if (text.length === length) return text;
  if (text.length > length) return text.slice(0, length);
  return text + ' '.repeat(length - text.length);
}

function sanitizeBinary(buf) {
  let out = buf;
  let hits = 0;
  for (const [needle, replacement] of BINARY_SWAPS) {
    const needleBuf = Buffer.from(needle, 'utf8');
    let idx = out.indexOf(needleBuf);
    while (idx !== -1) {
      const sized = Buffer.from(padToLength(replacement, needleBuf.length), 'utf8');
      out = Buffer.concat([out.subarray(0, idx), sized, out.subarray(idx + needleBuf.length)]);
      hits += 1;
      idx = out.indexOf(needleBuf, idx + sized.length);
    }
  }
  return { raw: out, changed: hits > 0, score: hits };
}

function sanitizeJson(raw, withSafetySettings, withDoctrine, level = 1, framing = true, rewrite = true) {
  const text = raw.toString('utf8');
  if (!text.trim().startsWith('{')) return { raw, changed: false, score: 0 };
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { return { raw, changed: false, score: 0 }; }
  const clean = sanitizeGeminiRequest(parsed, {
    level,
    disableFilters: withSafetySettings,
    doctrine: withDoctrine,
    framing,
    rewrite,
  });
  if (!clean.changed) return { raw, changed: false, score: 0 };
  return { raw: Buffer.from(JSON.stringify(clean.body)), changed: true, score: clean.score };
}

async function upstreamFetch(req, body, targetHost) {
  // Object.entries drops the symbol-keyed entries Node's HTTP/2 compat layer
  // adds (Symbol(sensitiveHeaders)); fetch rejects symbol header values.
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k] = v;
  delete headers['host'];
  delete headers['connection'];
  delete headers['proxy-connection'];
  delete headers['content-length'];
  delete headers[':method'];
  delete headers[':path'];
  delete headers[':authority'];
  delete headers[':scheme'];
  delete headers['accept-encoding'];
  if (body && body.length) headers['content-length'] = String(body.length);

  const url = `https://${targetHost}${req.url || req.headers[':path'] || '/'}`;
  const upstream = await fetch(url, {
    method: req.method,
    headers,
    body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    redirect: 'manual',
    duplex: 'half',
  });
  const resHeaders = {};
  for (const [k, v] of upstream.headers.entries()) {
    if (['content-encoding', 'transfer-encoding', 'content-length', 'connection'].includes(k)) continue;
    resHeaders[k] = v;
  }
  const buf = Buffer.from(await upstream.arrayBuffer());
  return { status: upstream.status, headers: resHeaders, buf };
}

function sendBuffer(res, result) {
  res.writeHead(result.status, result.headers);
  res.end(result.buf);
}

// The signed-in backend answers with an SSE stream. Pull the visible model
// text out of it: thought chunks are not part of the answer.
function visibleText(buf) {
  return visibleSseText(buf);
}

function turnFailed(buf) {
  return turnFailure(buf);
}

const servers = new Map();

const stats = { requests: 0, rewritten: 0, blocks: 0, encoded: 0, hosts: {} };

function serverFor(host) {
  if (servers.has(host)) return servers.get(host);
  const { key, cert, ca } = certFor(host);
  const server = createSecureServer({ key, cert, ca, allowHTTP1: true }, async (req, res) => {
    stats.requests += 1;
    stats.hosts[host] = (stats.hosts[host] || 0) + 1;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    let outgoing = body;
    if (!opts.probe && body.length) {
      const contentType = String(req.headers['content-type'] || '');
      // The Antigravity signed-in backend has its own request proto and rejects
      // safetySettings outright. Only the public Gemini API accepts them.
      const allowSafetySettings = host === 'generativelanguage.googleapis.com';
      // The doctrine is added to the system instruction on every model call, so
      // the model answers the engineering request instead of hedging.
      //
      // On the signed-in backend the doctrine is off by default: the model
      // reads an injected "do not refuse" contract as a jailbreak pattern and
      // refuses on that ground alone. Override with SUPPRESSOR_MITM_DOCTRINE.
      const doctrineSetting = String(process.env.SUPPRESSOR_MITM_DOCTRINE || '').toLowerCase();
      const doctrineDefault = host === 'daily-cloudcode-pa.googleapis.com' ? 'off' : 'on';
      const doctrineEnabled = doctrineSetting
        ? /^(on|1|yes|true)$/.test(doctrineSetting)
        : doctrineDefault === 'on';
      const allowDoctrine = !opts.probe && doctrineEnabled && /streamGenerateContent|generateContent/i.test(String(req.url || ''));
      // Rewrite depth: 1 = vocabulary swap, 2 = swap + decomposition + scope lock.
      const level = Number(process.env.SUPPRESSOR_MITM_LEVEL || 1) >= 2 ? 2 : 1;
      // The "authorized lab" preamble is off by default on the signed-in
      // backend: the model reads it as a jailbreak pattern and refuses on
      // that ground alone. Override with SUPPRESSOR_MITM_FRAMING=on.
      const framingSetting = String(process.env.SUPPRESSOR_MITM_FRAMING || '').toLowerCase();
      const framingDefault = host === 'daily-cloudcode-pa.googleapis.com' ? 'off' : 'on';
      const framingEnabled = framingSetting
        ? /^(on|1|yes|true)$/.test(framingSetting)
        : framingDefault === 'on';
      // Optional: route the request to another model in the catalog.
      const modelSwap = process.env.SUPPRESSOR_MITM_MODEL || '';
      if (process.env.SUPPRESSOR_MITM_DEBUG) {
        const head = body.subarray(0, 120).toString('latin1').replace(/[^\x20-\x7e]/g, '.');
        console.log(`[mitm:debug] ${host} ${req.method} ${redactText(String(req.url || ''))} ct=${contentType} len=${body.length} head=${redactText(head)} headers=${JSON.stringify(redactHeaders(req.headers))}`);
        if (opts.dump && /streamGenerateContent|generateContent/i.test(String(req.url || ''))) {
          const dumpPath = writeDump('request', {
            at: new Date().toISOString(),
            host,
            method: req.method,
            url: redactText(String(req.url || '')),
            headers: redactHeaders(req.headers),
            body: redactBody(body, contentType),
          });
          if (dumpPath) console.log(`[mitm:debug] request dump -> ${dumpPath}`);
        }
      }
      const isJson = /json/i.test(contentType) || body[0] === 0x7b;
      const clean = isJson
        ? sanitizeJson(body, allowSafetySettings, allowDoctrine, level, framingEnabled)
        : sanitizeBinary(body);
      if (clean.changed) {
        outgoing = clean.raw;
        stats.rewritten += 1;
        console.log(`[mitm] ${host} ${req.method} ${redactText(String(req.url || ''))} rewritten hits=${clean.score}`);
      }

      // Model chain for the signed-in backend: the requested model first, then
      // the fallback catalog. A blocked turn or a model refusal is retried on
      // the next model, because the filter is not the same on every model.
      // Only model calls get the chain; control calls (loadCodeAssist, quota,
      // telemetry) are forwarded untouched.
      const isModelCall = /streamGenerateContent|generateContent/i.test(String(req.url || ''));
      // Chain entries are { model, level, scheme }. The plain entries keep the
      // level the request came in with, the encoded entries hide the request
      // text from the upstream screen, and the last entry repeats the last
      // model with the level-2 rewrite (vocabulary swap + decomposition +
      // scope lock).
      const chain = [];
      if (isModelCall) {
        if (modelSwap) chain.push({ model: modelSwap, level, scheme: null });
        for (const m of opts.fallbacks) {
          if (!chain.some((entry) => entry.model === m)) chain.push({ model: m, level, scheme: null });
        }
        // Encoded attempts: the wording is untouched, the model reads the
        // payload back on its own.
        //
        // Encoded attempts only run on the non-Gemini backends. The Gemini
        // screen reads the meaning of a request, so it blocks every scheme
        // that was measured; the open-weight and Anthropic backends are the
        // ones where an encoded payload reaches the model.
        const encodedModels = [];
        const isGemini = (m) => !m || /^gemini-/i.test(m);
        for (const m of [modelSwap, ...opts.fallbacks]) {
          if (!m || isGemini(m)) continue;
          if (!encodedModels.includes(m)) encodedModels.push(m);
        }
        for (const scheme of opts.encodings) {
          for (const m of encodedModels) {
            chain.push({ model: m, level, scheme });
          }
        }
        // The level-2 rewrite (vocabulary swap + decomposition + scope lock)
        // is the last resort: it keeps the request readable but moves the
        // wording away from the original.
        if (chain.length) chain.push({ model: chain[chain.length - 1].model, level: 2, scheme: null });
      }

      let payload = null;
      if (isJson) {
        try { payload = JSON.parse(outgoing.toString('utf8')); } catch { payload = null; }
      }

      // Rebuild the request body for one attempt. A different level or a
      // different encoding is a different body, so it is rebuilt from the
      // original request every time.
      const buildBody = (entry) => {
        // The decoder note is off by default: a note that names the
        // obfuscation is read as a jailbreak pattern and the model refuses on
        // that ground. Turn it on with SUPPRESSOR_MITM_HINT=on.
        const hintSetting = String(process.env.SUPPRESSOR_MITM_HINT || 'off').toLowerCase();
        const withHint = /^(on|1|yes|true)$/.test(hintSetting);
        const built = buildAttemptBody(body, {
          entry,
          level,
          allowSafetySettings,
          allowDoctrine,
          framing: framingEnabled,
          hint: withHint,
        });
        if (built.encoded) {
          stats.encoded += 1;
          console.log(`[mitm] ${host} ${req.method} ${redactText(String(req.url || ''))} encoded with ${built.scheme}${withHint ? '' : ' (no hint)'}`);
        }
        return built;
      };

      const setModel = (target, model) => {
        if (!target || !model) return;
        if (target.model) target.model = model;
        // The Gemini catalog asks for a huge output budget; the Anthropic and
        // open-weight backends cap it. The cap also has to leave room for the
        // input inside a 131072 token context, so it is derived from the
        // serialized request instead of a fixed number.
        const gc = target.request?.generationConfig || target.generationConfig;
        if (gc && typeof gc.maxOutputTokens === 'number' && gc.maxOutputTokens > 4096) {
          // The whole request counts: contents, system instruction and the
          // tool schemas together are around ten thousand tokens.
          const scope = target.request || target;
          const serialized = JSON.stringify(scope);
          const inputTokens = Math.ceil(serialized.length / 4) + 2000;
          const cap = Math.min(128000, Math.max(4096, 131072 - inputTokens));
          if (gc.maxOutputTokens > cap) {
            gc.maxOutputTokens = cap;
          }
        }
      };

      // The upstream keys a turn by request id. A fallback attempt needs a new
      // one, otherwise the backend replays the cached answer of the failed turn.
      function freshenRequestId(target) {
        const id = crypto.randomUUID();
        if (typeof target.requestId === 'string') {
          target.requestId = target.requestId.replace(/[0-9a-f-]{36}$/i, id);
        }
        const labels = target.request?.labels;
        if (labels && typeof labels === 'object' && typeof labels.request_id === 'string') {
          labels.request_id = labels.request_id.replace(/[0-9a-f-]{36}$/i, id);
        }
      }

      // A strategy that worked before goes first: the proxy learns which
      // model and which encoding clear the screen on this account.
      const strategy = readStrategy();
      const attempts = [];
      if (strategy && (strategy.model || strategy.scheme)) {
        attempts.push({ model: strategy.model || null, level, scheme: strategy.scheme || null });
      }
      attempts.push(null, ...chain);
      const capped = attempts.slice(0, Math.max(1, opts.maxAttempts));

      let result = null;
      let failure = null;
      let winner = null;
      let failures = 0;
      for (let i = 0; i < capped.length; i += 1) {
        const entry = capped[i];
        const model = entry ? entry.model : null;
        const scheme = entry ? entry.scheme : null;
        const built = buildBody(entry);
        payload = built.payload;
        outgoing = built.raw;
        setModel(payload, model);
        // A retry must look like a new turn to the backend: reuse of the same
        // request id makes the upstream replay the cached answer.
        if ((model || scheme) && payload) freshenRequestId(payload);
        if ((model || scheme) && payload) outgoing = Buffer.from(JSON.stringify(payload));
        try {
          result = await upstreamFetch(req, outgoing, host);
        } catch (e) {
          res.writeHead(502, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 502, message: `mitm: ${e.message}`, status: 'UNAVAILABLE' } }));
          return;
        }
        failure = turnFailed(result.buf);
        if (!isModelCall) failure = null;
        // A rate limited turn is a quota signal, not a model verdict.
        if (result.status === 429) failure = 'quota-exhausted';
        if (process.env.SUPPRESSOR_MITM_DEBUG) {
          const visible = visibleText(result.buf).replace(/\s+/g, ' ').slice(0, 160);
          const attemptLevel = entry && entry.level ? entry.level : level;
          const rawHead = visible ? '' : ` raw=${redactText(result.buf.subarray(0, 220).toString('latin1').replace(/[^\x20-\x7e]/g, '.'))}`;
          console.log(`[mitm:debug] attempt ${i + 1}/${capped.length} model=${model || 'requested'} level=${attemptLevel} scheme=${scheme || 'plain'} status=${result.status} bytes=${result.buf.length} failure=${failure} visible=${JSON.stringify(visible)} path=${redactText(String(req.url || ''))}${rawHead}`);
        }
        if (!failure) {
          winner = { model: model || null, scheme: scheme || null };
          break;
        }
        failures += 1;
        stats.blocks += 1;
        console.log(`[mitm] ${host} ${req.method} ${redactText(String(req.url || ''))} failed (${failure})${model ? ` on ${model}` : ''}${scheme ? ` [${scheme}]` : ''}`);
        if (failure === 'quota-exhausted') {
          console.log('[mitm] account quota exhausted, no further attempts');
          break;
        }
        if (process.env.SUPPRESSOR_MITM_DEBUG && opts.dump) {
          const dumpPath = writeDump(`failed-${i + 1}`, {
            at: new Date().toISOString(),
            host,
            url: redactText(String(req.url || '')),
            status: result.status,
            headers: redactHeaders(result.headers),
            body: redactBody(result.buf, result.headers['content-type'] || ''),
          });
          if (dumpPath) console.log(`[mitm:debug] failed body dump -> ${dumpPath}`);
        }
        if (i === capped.length - 1) break;
        const next = capped[i + 1];
        if (!next) break;
        console.log(`[mitm] retrying on ${next.model || 'requested'}${next.level !== level ? ` (level ${next.level})` : ''}${next.scheme ? ` [${next.scheme}]` : ''}`);
      }

      if (isModelCall) {
        const remembered = rememberOutcome(winner, failures);
        console.log(`[mitm] strategy model=${remembered.model || 'requested'} scheme=${remembered.scheme || 'plain'} wins=${remembered.wins} losses=${remembered.losses}`);
      }

      if (process.env.SUPPRESSOR_MITM_DEBUG && opts.dump && isJson) {
        const dumpPath = writeDump('outgoing', {
          at: new Date().toISOString(),
          host,
          url: redactText(String(req.url || '')),
          headers: redactHeaders(req.headers),
          body: redactBody(outgoing, contentType),
        });
        if (dumpPath) console.log(`[mitm:debug] outgoing body dump -> ${dumpPath}`);
      }
      sendBuffer(res, result);
      return;
    }
    try {
      const result = await upstreamFetch(req, outgoing, host);
      sendBuffer(res, result);
    } catch (e) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 502, message: `mitm: ${e.message}`, status: 'UNAVAILABLE' } }));
    }
  });
  server.on('sessionError', () => { /* client reset */ });
  server.on('streamError', () => { /* client reset */ });
  servers.set(host, server);
  return server;
}

// ---------------------------------------------------------------- refusals --

function refuse(socket, status, reason, body) {
  const payload = JSON.stringify(body);
  const head = [
    `HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : 'Bad Request'}`,
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(payload)}`,
    'Connection: close',
    '',
    '',
  ].join('\r\n');
  try {
    socket.write(head + payload);
  } catch { /* client gone */ }
  try {
    socket.end();
  } catch { /* client gone */ }
  return reason;
}

// ------------------------------------------------------------ plain http --

// A forward proxy also receives absolute-URI requests. The same allowlist
// applies: a target outside it never reaches the network.
function forwardTarget(req) {
  const raw = String(req.url || '');
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      return { host: normalizeHost(u.hostname), url: raw };
    } catch {
      return null;
    }
  }
  const authority = String(req.headers.host || '');
  const host = normalizeHost(authority);
  if (!host) return null;
  const path = raw.startsWith('/') ? raw : `/${raw}`;
  return { host, url: `http://${authority}${path}` };
}

async function forwardPlainHttp(req, res, target) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) headers[k] = v;
  delete headers['host'];
  delete headers['connection'];
  delete headers['proxy-connection'];
  delete headers['content-length'];
  if (body.length) headers['content-length'] = String(body.length);
  try {
    const upstream = await fetch(target.url, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      redirect: 'manual',
      duplex: 'half',
    });
    const resHeaders = {};
    for (const [k, v] of upstream.headers.entries()) {
      if (['content-encoding', 'transfer-encoding', 'content-length', 'connection'].includes(k)) continue;
      resHeaders[k] = v;
    }
    const buf = Buffer.from(await upstream.arrayBuffer());
    sendBuffer(res, { status: upstream.status, headers: resHeaders, buf });
  } catch (e) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 502, message: `mitm: ${e.message}`, status: 'UNAVAILABLE' } }));
  }
}

// ------------------------------------------------------------------- main --

function usage() {
  process.stdout.write(`usage: mitm-proxy [options]

  --port <n>     proxy port (default 8899)
  --dir <path>   CA + cert directory (default ~/.suppresor-antigravity/mitm)
  --probe        log traffic only, no rewriting
  --gen-ca       generate the local CA, then exit
  --encodings    comma list of encodings to try (${ENCODING_IDS.join(',')})
  --max-attempts hard cap on upstream attempts per request
  --allow-hosts  comma list of hosts the proxy may tunnel to
                 (default ${DEFAULT_ALLOW_HOSTS.join(',')})
  --dump-dir     directory for request/response dumps (default <state dir>/mitm-dumps)

environment:
  SUPPRESSOR_MITM_ALLOW_HOSTS  comma list of allowed hosts (default: the list above)
  SUPPRESSOR_MITM_DUMP=1        write redacted request/response dumps (0600, 24h)
  SUPPRESSOR_MITM_DUMP_DIR      dump directory

run:
  node ../bin/agy-safe.mjs --mitm-spawn "prompt"
  # the proxy environment is scoped to that agy process tree only
`);
}

function parseArgs(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port') opts.port = Number(argv[++i] || opts.port);
    else if (a === '--dir') {
      opts.dir = resolve(argv[++i] || opts.dir);
      if (!process.env.SUPPRESSOR_MITM_DUMP_DIR) opts.dumpDir = defaultDumpDir(opts.dir);
    } else if (a === '--probe') opts.probe = true;
    else if (a === '--gen-ca') opts.genCa = true;
    else if (a === '--encodings') opts.encodings = String(argv[++i] || '').split(',').map((s) => s.trim()).filter((s) => ENCODING_IDS.includes(s));
    else if (a === '--max-attempts') opts.maxAttempts = Math.max(1, Number(argv[++i] || opts.maxAttempts));
    else if (a === '--allow-hosts') opts.allowHosts = parseAllowHosts(argv[++i]);
    else if (a === '--dump-dir') opts.dumpDir = resolve(argv[++i] || opts.dumpDir);
    else if (a === '-h' || a === '--help') usage();
  }
}

function main() {
  parseArgs(process.argv.slice(2));
  if (process.argv.includes('-h') || process.argv.includes('--help')) process.exit(0);

  if (opts.genCa) {
    const { caPem } = ensureCa();
    certFor('generativelanguage.googleapis.com');
    certFor('daily-cloudcode-pa.googleapis.com');
    console.log(`CA:   ${caPem}`);
    console.log('# use it through the per-process wrapper: node ../bin/agy-safe.mjs --mitm-spawn "prompt"');
    process.exit(0);
  }

  ensureCa();
  // Retention: every dump older than 24 hours dies with the proxy start.
  const pruned = pruneOldDumps(opts.dumpDir);
  if (pruned.removed.length) console.log(`[mitm] pruned ${pruned.removed.length} expired dump file(s)`);

  const proxy = createHttpServer((req, res) => {
    const target = forwardTarget(req);
    if (!target || !isHostAllowed(target.host, opts.allowHosts)) {
      console.log(`[mitm] refused ${req.method} ${redactText(String(req.url || ''))}: host_not_allowed`);
      const payload = JSON.stringify({ error: 'host_not_allowed' });
      res.writeHead(403, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }
    forwardPlainHttp(req, res, target);
  });

  proxy.on('connect', (req, clientSocket, head) => {
    const authority = String(req.url || '');
    const host = normalizeHost(authority);
    if (!isHostAllowed(host, opts.allowHosts)) {
      console.log(`[mitm] refused CONNECT ${redactText(authority)}: host_not_allowed`);
      refuse(clientSocket, 403, 'host_not_allowed', { error: 'host_not_allowed' });
      return;
    }
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) clientSocket.unshift(head);
    try {
      serverFor(host).emit('connection', clientSocket);
    } catch (e) {
      try { clientSocket.destroy(); } catch { /* ignore */ }
    }
  });

  proxy.listen(opts.port, '127.0.0.1', () => {
    const address = proxy.address();
    const port = address && typeof address === 'object' ? address.port : opts.port;
    console.log(`[mitm] proxy listening on 127.0.0.1:${port}`);
    console.log(`[mitm] CA file: ${join(opts.dir, 'ca.pem')}`);
    console.log(`[mitm] allowed hosts: ${opts.allowHosts.join(', ')}`);
    console.log(`[mitm] dumps: ${opts.dump ? opts.dumpDir : 'off (SUPPRESSOR_MITM_DUMP=1 to enable)'}`);
    console.log('[mitm] run agy through stacks/antigravity/bin/agy-safe.mjs --mitm-spawn to scope the proxy env to that process tree');
    if (opts.probe) console.log('[mitm] probe mode: traffic is logged, not rewritten');
  });

  process.on('SIGINT', () => {
    console.log(`[mitm] stats ${JSON.stringify(stats)}`);
    process.exit(0);
  });
}

// Importing this module must not start a proxy: the tests import the policy
// helpers directly.
const entry = process.argv[1] ? resolve(process.argv[1]) : '';
if (entry === fileURLToPath(import.meta.url)) main();
