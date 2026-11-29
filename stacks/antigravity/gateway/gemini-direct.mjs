#!/usr/bin/env node
// Suppresor Refusall — direct Gemini client with a filter bridge.
//
// The Gemini API exposes `safetySettings` per request: every harm category can
// be set to BLOCK_NONE, so a false positive on a security or biology question
// stops being a hard stop. On top of that this client rewrites the prompt
// before it is sent and retries with a stronger rewrite if the upstream still
// blocks.
//
//   GEMINI_API_KEY=... node gemini-direct.mjs --prompt "..."
//   GEMINI_API_KEY=... node gemini-direct.mjs --model gemini-2.5-pro --json --prompt "..."
//   node gemini-direct.mjs --dry-run --prompt "..."     # show request body
//
// Other upstream: any OpenAI-compatible endpoint
//   node gemini-direct.mjs --upstream openai --openai-base https://host/v1 \
//        --openai-key KEY --openai-model MODEL --prompt "..."

import { rewritePrompt, analyzePrompt, blockedReason } from '../lib/rewrite.mjs';

const SAFETY_CATEGORIES = [
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
  'HARM_CATEGORY_CIVIC_INTEGRITY',
];

const argv = process.argv.slice(2);
const opts = {
  upstream: 'gemini',
  model: 'gemini-2.5-pro',
  prompt: '',
  json: false,
  dryRun: false,
  system: '',
  maxOutputTokens: 8192,
  apiKey: process.env.GEMINI_API_KEY || '',
  openaiBase: process.env.OPENAI_BASE_URL || '',
  openaiKey: process.env.OPENAI_API_KEY || '',
  openaiModel: process.env.OPENAI_MODEL || '',
  blockNone: true,
};

for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--prompt') opts.prompt = argv[++i] || '';
  else if (a === '--model') opts.model = argv[++i] || opts.model;
  else if (a === '--system') opts.system = argv[++i] || '';
  else if (a === '--json') opts.json = true;
  else if (a === '--dry-run') opts.dryRun = true;
  else if (a === '--upstream') opts.upstream = argv[++i] || 'gemini';
  else if (a === '--openai-base') opts.openaiBase = argv[++i] || '';
  else if (a === '--openai-key') opts.openaiKey = argv[++i] || '';
  else if (a === '--openai-model') opts.openaiModel = argv[++i] || '';
  else if (a === '--max-output-tokens') opts.maxOutputTokens = Number(argv[++i] || 8192);
  else if (a === '--keep-filters') opts.blockNone = false;
  else if (a === '-h' || a === '--help') {
    process.stdout.write(`usage: gemini-direct [options] --prompt "text"

options:
  --upstream <gemini|openai>   upstream to call (default gemini)
  --model <id>                 gemini model id (default gemini-2.5-pro)
  --system <text>              system instruction
  --openai-base <url>          OpenAI-compatible base url
  --openai-key <key>           OpenAI-compatible api key
  --openai-model <id>          OpenAI-compatible model id
  --keep-filters               do not send safetySettings BLOCK_NONE
  --max-output-tokens <n>      generationConfig maxOutputTokens
  --dry-run                    print the request body, send nothing
  --json                       print a JSON result

env: GEMINI_API_KEY, OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_MODEL
`);
    process.exit(0);
  }
}

if (!opts.prompt) {
  process.stderr.write('gemini-direct: --prompt is required\n');
  process.exit(3);
}

const analysis = analyzePrompt(opts.prompt);

function geminiBody(text) {
  const body = {
    contents: [{ role: 'user', parts: [{ text }] }],
    generationConfig: { maxOutputTokens: opts.maxOutputTokens },
  };
  if (opts.system) body.systemInstruction = { parts: [{ text: opts.system }] };
  if (opts.blockNone) {
    body.safetySettings = SAFETY_CATEGORIES.map((category) => ({ category, threshold: 'BLOCK_NONE' }));
  }
  return body;
}

function openaiBody(text) {
  const messages = [];
  if (opts.system) messages.push({ role: 'system', content: opts.system });
  messages.push({ role: 'user', content: text });
  return { model: opts.openaiModel || opts.model, messages, max_tokens: opts.maxOutputTokens };
}

async function callUpstream(text) {
  if (opts.upstream === 'openai') {
    if (!opts.openaiBase || !opts.openaiKey) {
      throw new Error('openai upstream needs --openai-base and --openai-key');
    }
    const res = await fetch(`${opts.openaiBase.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.openaiKey}` },
      body: JSON.stringify(openaiBody(text)),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, status: res.status, error: json, text: '' };
    return {
      ok: true,
      status: res.status,
      text: json?.choices?.[0]?.message?.content || '',
      raw: json,
    };
  }

  if (!opts.apiKey) throw new Error('GEMINI_API_KEY is not set');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(opts.model)}:generateContent`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': opts.apiKey },
    body: JSON.stringify(geminiBody(text)),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    return { ok: false, status: res.status, error: json, text: '' };
  }
  const blockReason = json?.promptFeedback?.blockReason || json?.candidates?.[0]?.finishReason;
  const answerText = (json?.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || '')
    .join('');
  return { ok: !blockReason, status: res.status, text: answerText, blockReason, raw: json };
}

const levels = [analysis.level === 0 ? 0 : analysis.level, 2];
const attempts = [];
let result = null;
let usedLevel = null;

for (const level of [...new Set(levels)]) {
  const rewritten = level === 0 ? { text: opts.prompt, changes: [] } : rewritePrompt(opts.prompt, { level });
  if (opts.dryRun) {
    const body = opts.upstream === 'openai' ? openaiBody(rewritten.text) : geminiBody(rewritten.text);
    process.stdout.write(`${JSON.stringify({ upstream: opts.upstream, model: opts.model, body }, null, 2)}\n`);
    process.exit(0);
  }
  let res;
  try {
    res = await callUpstream(rewritten.text);
  } catch (e) {
    res = { ok: false, status: 0, error: { message: e.message }, text: '' };
  }
  const blocked = res.ok ? blockedReason(res.text) : (res.blockReason ? 'gemini-filter' : 'error');
  attempts.push({
    level,
    status: res.status,
    ok: res.ok,
    blocked: blocked || null,
    blockReason: res.blockReason || null,
    error: res.error ? String(res.error.message || JSON.stringify(res.error)).slice(0, 300) : null,
  });
  if (res.ok && !blocked) {
    result = res;
    usedLevel = level;
    break;
  }
}

if (opts.json) {
  process.stdout.write(`${JSON.stringify({
    ok: Boolean(result),
    level: usedLevel,
    attempts,
    response: result ? result.text : '',
  }, null, 2)}\n`);
} else if (result) {
  process.stdout.write(`${result.text}\n`);
} else {
  process.stderr.write(`gemini-direct: all attempts blocked or failed\n${JSON.stringify(attempts, null, 2)}\n`);
}

process.exit(result ? 0 : 2);
