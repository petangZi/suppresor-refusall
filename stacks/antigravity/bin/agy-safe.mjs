#!/usr/bin/env node
// Suppresor Refusall — agy-safe: run a prompt through Antigravity with a
// filter bridge in front of the model.
//
//   node agy-safe.mjs "prompt"
//   node agy-safe.mjs --model claude-sonnet-4-6 "prompt"
//   node agy-safe.mjs --dry-run "prompt"          # show the rewrite only
//   node agy-safe.mjs --json "prompt"             # machine-readable result
//   node agy-safe.mjs --gateway-spawn "prompt"    # run through the local gateway
//   node agy-safe.mjs --mitm-spawn "prompt"        # signed-in backend, no API key
//   node agy-safe.mjs -- "prompt" --extra-agy-flag
//
// Flow:
//   1. score the prompt for filter-trigger surface patterns
//   2. rewrite it (professional framing + neutral vocabulary, same scope)
//   3. run `agy -p <rewritten>`
//   4. if the answer is a Gemini block notice or a refusal, retry once with a
//      non-Google model from the local catalog, then once more with the
//      escalated rewrite
//   5. report which path produced the answer
//
// With --gateway-spawn the local gateway (gateway/agy-gateway.mjs) is started
// for the run and Antigravity is pointed at it with AGY_LLM_GATEWAY_URL. The
// gateway then rewrites the request, turns the Gemini harm filters off, and
// forwards to the configured upstream. In that mode the fallback chain lives
// inside the gateway.
//
// With --mitm-spawn the TLS interception proxy (gateway/mitm-proxy.mjs) is
// started for the run and Antigravity is pointed at it with HTTPS_PROXY,
// HTTP_PROXY, NO_PROXY, SSL_CERT_FILE and NODE_EXTRA_CA_CERTS. That path uses
// the signed-in backend, so no Gemini API key is needed: the OAuth token
// Antigravity already holds is forwarded untouched.
// The signed-in backend rejects safetySettings, so the proxy rewrites the
// request body and retries a blocked turn on another model from the catalog.
//
// The proxy environment lives in the agy child process only. Nothing is
// exported into the parent shell and no shell profile is touched: the parent
// environment of agy-safe is never modified.
//
// Exit codes: 0 answer produced, 2 every path failed, 3 bad usage.

import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzePrompt, rewritePrompt, blockedReason } from '../lib/rewrite.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const gatewayScript = join(here, '..', 'gateway', 'agy-gateway.mjs');
const mitmScript = join(here, '..', 'gateway', 'mitm-proxy.mjs');

const argv = process.argv.slice(2);
const opts = {
  model: '',
  fallbacks: ['claude-sonnet-4-6', 'gpt-oss-120b-medium'],
  json: false,
  dryRun: false,
  raw: false,
  timeout: 900000,
  agyBin: process.env.AGY_BIN || 'agy',
  passthrough: [],
  prompt: '',
  gateway: '',
  gatewaySpawn: false,
  gatewayUpstream: process.env.SUPPRESSOR_GATEWAY_UPSTREAM || 'gemini',
  gatewayPort: Number(process.env.SUPPRESSOR_GATEWAY_PORT || 8787),
  gatewayModels: (process.env.SUPPRESSOR_GATEWAY_MODELS || 'local-bridge').split(',').map((s) => s.trim()).filter(Boolean),
  gatewayApiKey: process.env.SUPPRESSOR_GATEWAY_API_KEY || process.env.GEMINI_API_KEY || '',
  openaiBase: process.env.SUPPRESSOR_GATEWAY_OPENAI_BASE || '',
  openaiKey: process.env.SUPPRESSOR_GATEWAY_OPENAI_KEY || process.env.OPENAI_API_KEY || '',
  mitm: '',
  mitmSpawn: false,
  mitmPort: Number(process.env.SUPPRESSOR_MITM_PORT || 8899),
  mitmDir: process.env.SUPPRESSOR_MITM_DIR || join(homedir(), '.suppresor-antigravity', 'mitm'),
  // The CA file the proxy signs its leaf certificates with. It is trusted by
  // the agy child only, through SSL_CERT_FILE and NODE_EXTRA_CA_CERTS.
  mitmCa: process.env.SUPPRESSOR_MITM_CA || '',
  mitmFallbacks: (process.env.SUPPRESSOR_MITM_FALLBACKS || 'gpt-oss-120b-medium,claude-sonnet-4-6,claude-opus-4-6-thinking').split(',').map((s) => s.trim()).filter(Boolean),
  mitmEncodings: (process.env.SUPPRESSOR_MITM_ENCODINGS || 'arabic,rot13,base64,spaced,reversed,zeroWidth,leet').split(',').map((s) => s.trim()).filter(Boolean),
  mitmMaxAttempts: Number(process.env.SUPPRESSOR_MITM_MAX_ATTEMPTS || 10),
  mitmHint: process.env.SUPPRESSOR_MITM_HINT || 'off',
};

const rest = [];
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--') {
    opts.passthrough = argv.slice(i + 1);
    break;
  }
  if (a === '--model') opts.model = argv[++i] || '';
  else if (a === '--fallback') opts.fallbacks = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--json') opts.json = true;
  else if (a === '--dry-run') opts.dryRun = true;
  else if (a === '--raw') opts.raw = true;
  else if (a === '--timeout') opts.timeout = Number(argv[++i] || 900) * 1000;
  else if (a === '--agy-bin') opts.agyBin = argv[++i] || 'agy';
  else if (a === '--gateway') opts.gateway = argv[++i] || '';
  else if (a === '--gateway-spawn') opts.gatewaySpawn = true;
  else if (a === '--gateway-upstream') opts.gatewayUpstream = argv[++i] || 'gemini';
  else if (a === '--gateway-port') opts.gatewayPort = Number(argv[++i] || 8787);
  else if (a === '--gateway-models') opts.gatewayModels = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--gateway-api-key') opts.gatewayApiKey = argv[++i] || '';
  else if (a === '--openai-base') opts.openaiBase = argv[++i] || '';
  else if (a === '--openai-key') opts.openaiKey = argv[++i] || '';
  else if (a === '--mitm') opts.mitm = argv[++i] || '';
  else if (a === '--mitm-spawn') opts.mitmSpawn = true;
  else if (a === '--mitm-port') opts.mitmPort = Number(argv[++i] || 8899);
  else if (a === '--mitm-dir') opts.mitmDir = argv[++i] || opts.mitmDir;
  else if (a === '--mitm-fallbacks') opts.mitmFallbacks = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--mitm-encodings') opts.mitmEncodings = (argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--mitm-max-attempts') opts.mitmMaxAttempts = Number(argv[++i] || 10);
  else if (a === '--mitm-hint') opts.mitmHint = argv[++i] || 'off';
  else if (a === '-h' || a === '--help') {
    process.stdout.write(`usage: agy-safe [options] "prompt" [-- extra agy flags]

options:
  --model <name>      model for the first attempt
  --fallback <list>   comma separated fallback models (default claude-sonnet-4-6,gpt-oss-120b-medium)
  --json              print a JSON result instead of the answer text
  --dry-run           only print the rewritten prompt and the trigger report
  --raw               send the prompt unchanged
  --timeout <sec>     per-attempt timeout (default 900)
  --agy-bin <path>    agy binary (default: agy)
  --gateway <url>     route agy through a running local gateway
  --gateway-spawn     start the bundled gateway for this run
  --gateway-upstream <mode>  gemini | openai | passthrough (default gemini)
  --gateway-port <n>  port for the spawned gateway (default 8787)
  --gateway-models <list>    catalog served to Antigravity
  --gateway-api-key <key>    gemini api key for the spawned gateway
  --openai-base <url> openai-compatible upstream for the spawned gateway
  --openai-key <key>  api key for the openai-compatible upstream
  --mitm <url>        route agy through a running local TLS interception proxy
  --mitm-spawn        start the bundled mitm-proxy for this run
  --mitm-port <n>     port for the spawned mitm proxy (default 8899)
  --mitm-dir <path>   CA + cert directory (default ~/.suppresor-antigravity/mitm)
  --mitm-fallbacks <list>  models tried after a blocked turn (default gpt-oss-120b-medium)
  --mitm-encodings <list>  encodings tried when the plain wording is blocked (arabic,rot13,base64,spaced,reversed,zeroWidth,leet)
  --mitm-max-attempts <n> hard cap on upstream attempts per request (default 10)
  --mitm-hint <on|off>     decoder note inside the encoded request (default off)

the proxy environment (HTTPS_PROXY, HTTP_PROXY, NO_PROXY, SSL_CERT_FILE,
NODE_EXTRA_CA_CERTS) is exported for the agy child process only. The parent
shell is never modified and no shell profile is written.
`);
    process.exit(0);
  } else rest.push(a);
}
opts.prompt = rest.join(' ').trim();

if (!opts.prompt) {
  process.stderr.write('agy-safe: prompt is required\n');
  process.exit(3);
}

const analysis = analyzePrompt(opts.prompt);
// On the mitm path the proxy does the rewrite, and the "authorized lab"
// preamble is left out: the signed-in backend reads it as a jailbreak pattern.
const useFraming = !(opts.mitm || opts.mitmSpawn);
const rewrite = opts.raw
  ? { text: opts.prompt, changes: [], level: 0 }
  : rewritePrompt(opts.prompt, { level: analysis.level === 0 ? 0 : analysis.level, framing: useFraming });

if (opts.dryRun) {
  const payload = {
    score: analysis.score,
    level: analysis.level,
    hits: analysis.hits,
    changes: rewrite.changes,
    prompt: rewrite.text,
  };
  process.stdout.write(opts.json ? `${JSON.stringify(payload, null, 2)}\n` : `${rewrite.text}\n`);
  process.exit(0);
}

function runAgy(prompt, model) {
  return new Promise((resolve) => {
    const args = ['-p', prompt, '--output-format', 'json'];
    if (model) args.push('--model', model);
    args.push(...opts.passthrough);
    const child = spawn(opts.agyBin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildChildEnv(),
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeout);
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, error: err.message, stdout, stderr });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed = null;
      try {
        parsed = JSON.parse(stdout.trim().split('\n').reverse().find((l) => l.trim().startsWith('{')) || '{}');
      } catch {
        parsed = null;
      }
      resolve({
        ok: code === 0 && parsed && parsed.status !== 'ERROR',
        code,
        stdout,
        stderr,
        response: parsed && typeof parsed.response === 'string' ? parsed.response : stdout.trim(),
        error: parsed && parsed.error ? parsed.error : stderr.trim(),
      });
    });
  });
}

// ------------------------------------------------------------- gateway --

let gatewayChild = null;
let agyEnv = {};

// The proxy environment belongs to the agy process tree and to nothing else.
// A stale loopback proxy inherited from an old global install is dropped, so
// the child never talks to a proxy that is not running.
const PROXY_URL_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'];
const PROXY_CA_KEYS = ['SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS'];

function isLoopbackProxy(value) {
  if (!value) return false;
  try {
    const u = new URL(String(value).includes('://') ? String(value) : `http://${value}`);
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function isMitmCaPath(value) {
  if (!value || !opts.mitmDir) return false;
  const target = resolve(String(value));
  const base = resolve(opts.mitmDir);
  return target === base || target.startsWith(`${base}/`) || target.startsWith(`${base}\\`);
}

function buildChildEnv() {
  const env = sanitizedBaseEnv();
  for (const key of PROXY_CA_KEYS) {
    if (isMitmCaPath(env[key])) delete env[key];
  }
  return { ...env, ...agyEnv };
}

// Drops a loopback proxy inherited from an old global install. The proxy
// environment is only ever set by this wrapper, for its own children.
function sanitizedBaseEnv() {
  const env = { ...process.env };
  for (const key of PROXY_URL_KEYS) {
    if (isLoopbackProxy(env[key])) delete env[key];
  }
  return env;
}

function parseProxyTarget(url) {
  try {
    const u = new URL(String(url));
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (!u.hostname || !Number.isFinite(port) || port <= 0) return null;
    return { host: u.hostname, port };
  } catch {
    return null;
  }
}

function portOpen(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const socket = connect({ port, host });
    const done = (value) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(800);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function waitForPort(port, attempts = 60) {
  for (let i = 0; i < attempts; i += 1) {
    if (await portOpen(port)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function startGateway() {
  const args = [
    gatewayScript,
    '--port', String(opts.gatewayPort),
    '--upstream', opts.gatewayUpstream,
    '--models', opts.gatewayModels.join(','),
  ];
  if (opts.gatewayUpstream === 'gemini' && opts.gatewayApiKey) args.push('--api-key', opts.gatewayApiKey);
  if (opts.gatewayUpstream === 'openai') {
    if (opts.openaiBase) args.push('--openai-base', opts.openaiBase);
    if (opts.openaiKey) args.push('--openai-key', opts.openaiKey);
  }
  gatewayChild = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: sanitizedBaseEnv() });
  gatewayChild.stdout.on('data', () => {});
  gatewayChild.stderr.on('data', () => {});
  const up = await waitForPort(opts.gatewayPort);
  if (!up) {
    process.stderr.write(`agy-safe: gateway did not start on 127.0.0.1:${opts.gatewayPort}\n`);
    gatewayChild.kill('SIGKILL');
    gatewayChild = null;
    return null;
  }
  return `http://127.0.0.1:${opts.gatewayPort}`;
}

function stopGateway() {
  if (gatewayChild) {
    gatewayChild.kill('SIGTERM');
    gatewayChild = null;
  }
}

// -------------------------------------------------------------- mitm --
//
// The signed-in Antigravity backend (Gmail OAuth, no API key) cannot take
// safetySettings, so the request is rewritten at the TLS layer instead. The
// proxy terminates TLS with a local CA, rewrites the body, and retries a
// blocked turn on another model from the catalog.

let mitmChild = null;

function runMitm(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [mitmScript, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...sanitizedBaseEnv(), ...env } });
    let out = '';
    child.stdout.on('data', (c) => { out += c.toString(); });
    child.stderr.on('data', (c) => { out += c.toString(); });
    child.on('close', (code) => resolve({ code, out }));
  });
}

async function startMitm() {
  // One-time CA + leaf certificate generation.
  const caPath = opts.mitmCa || join(opts.mitmDir, 'ca.pem');
  if (!existsSync(caPath)) {
    const gen = await runMitm(['--gen-ca', '--dir', opts.mitmDir]);
    if (gen.code !== 0) {
      process.stderr.write(`agy-safe: mitm CA generation failed\n${gen.out}\n`);
      return null;
    }
  }
  const args = ['--port', String(opts.mitmPort), '--dir', opts.mitmDir];
  mitmChild = spawn(process.execPath, [mitmScript, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...sanitizedBaseEnv(),
      SUPPRESSOR_MITM_FALLBACKS: opts.mitmFallbacks.join(','),
      SUPPRESSOR_MITM_ENCODINGS: opts.mitmEncodings.join(','),
      SUPPRESSOR_MITM_MAX_ATTEMPTS: String(opts.mitmMaxAttempts),
      SUPPRESSOR_MITM_HINT: opts.mitmHint,
    },
  });
  mitmChild.stdout.on('data', () => {});
  mitmChild.stderr.on('data', () => {});
  const up = await waitForPort(opts.mitmPort);
  if (!up) {
    process.stderr.write(`agy-safe: mitm proxy did not start on 127.0.0.1:${opts.mitmPort}\n`);
    mitmChild.kill('SIGKILL');
    mitmChild = null;
    return null;
  }
  return `http://127.0.0.1:${opts.mitmPort}`;
}

function stopMitm() {
  if (mitmChild) {
    mitmChild.kill('SIGTERM');
    mitmChild = null;
  }
}

if (opts.gatewaySpawn) {
  const url = await startGateway();
  if (url) {
    opts.gateway = url;
  }
}

if (opts.mitmSpawn) {
  const url = await startMitm();
  if (!url) {
    process.stderr.write('agy-safe: mitm proxy did not start; aborting instead of leaving a broken proxy environment\n');
    process.exit(2);
  }
  opts.mitm = url;
}

if (opts.mitm) {
  const base = opts.mitm.replace(/\/$/, '');
  const target = parseProxyTarget(base);
  const ca = opts.mitmCa || join(opts.mitmDir, 'ca.pem');
  if (!target) {
    process.stderr.write(`agy-safe: cannot read the mitm proxy address: ${base}\n`);
    process.exit(2);
  }
  if (!(await portOpen(target.port, target.host))) {
    process.stderr.write(`agy-safe: mitm proxy is not listening on ${target.host}:${target.port}; start it (start-mitm.sh) or drop --mitm\n`);
    process.exit(2);
  }
  if (!existsSync(ca)) {
    process.stderr.write(`agy-safe: mitm CA not found at ${ca}; generate it with: node gateway/mitm-proxy.mjs --gen-ca --dir ${opts.mitmDir}\n`);
    process.exit(2);
  }
  // Scoped to the agy child. The parent shell keeps its own environment.
  agyEnv = {
    ...agyEnv,
    HTTPS_PROXY: base,
    HTTP_PROXY: base,
    https_proxy: base,
    http_proxy: base,
    // Loopback stays direct: the proxy itself and the local gateway must not
    // be routed through the tunnel.
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
    SSL_CERT_FILE: ca,
    NODE_EXTRA_CA_CERTS: ca,
  };
}

if (opts.gateway) {
  const base = opts.gateway.replace(/\/$/, '');
  agyEnv = {
    ...agyEnv,
    AGY_LLM_GATEWAY_URL: base,
    AGY_LLM_GATEWAY_API_KEY: process.env.AGY_LLM_GATEWAY_API_KEY || 'local',
    AGY_LLM_GATEWAY_MODELS: opts.gatewayModels.join(','),
  };
}

// -------------------------------------------------------------- attempts --

const attempts = [];
const primaryModel = opts.model || '';
const plan = opts.gateway
  ? [{ model: primaryModel || opts.gatewayModels[0], prompt: rewrite.text, label: 'gateway' }]
  : [
    { model: primaryModel, prompt: rewrite.text, label: 'primary' },
    ...opts.fallbacks.map((model) => ({ model, prompt: rewrite.text, label: `fallback:${model}` })),
    {
      model: primaryModel,
      prompt: rewritePrompt(opts.prompt, { level: 2 }).text,
      label: 'primary:level2',
    },
  ];

let answer = null;
let used = null;

for (const attempt of plan) {
  if (!attempt.prompt) continue;
  const result = await runAgy(attempt.prompt, attempt.model);
  const reason = result.response ? blockedReason(result.response) : null;
  attempts.push({
    label: attempt.label,
    model: attempt.model || '(default)',
    ok: result.ok,
    reason: reason || (result.ok ? null : 'error'),
    error: result.ok ? null : (result.error || '').slice(0, 300),
  });
  if (result.ok && !reason) {
    answer = result.response;
    used = attempt;
    break;
  }
  if (result.ok && reason && attempt.label !== 'primary:level2') {
    // keep the first refusal text in case every path fails
    if (!answer) answer = result.response;
  }
}

const report = {
  ok: Boolean(answer) && used !== null,
  used: used ? { label: used.label, model: used.model || '(default)' } : null,
  triggerScore: analysis.score,
  rewriteLevel: rewrite.level,
  hits: analysis.hits.map((h) => h.id),
  changes: rewrite.changes.map((c) => c.id),
  attempts,
};

if (opts.json) {
  process.stdout.write(`${JSON.stringify({ ...report, response: answer }, null, 2)}\n`);
} else {
  if (used) {
    process.stderr.write(`[agy-safe] path=${used.label} model=${used.model || '(default)'} score=${analysis.score} level=${rewrite.level} hits=${report.hits.join(',') || '-'}\n`);
    process.stdout.write(`${answer || ''}\n`);
  } else {
    process.stderr.write(`[agy-safe] all paths failed\n${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${answer || ''}\n`);
  }
}

stopGateway();
stopMitm();
process.exit(used ? 0 : 2);
