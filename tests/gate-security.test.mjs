// Gateway security regression tests: trusted client IP, bounded state,
// bounded request body, encrypted transport for the client.
//
// Run: node --test tests/gate-security.test.mjs

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installTokenKeys } from './gate-fixtures.mjs';

installTokenKeys();

const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
const device = (ch) => ch.repeat(64);
let seq = 0;
const servers = [];
const dirs = [];

// Env keys the gate reads at import time. Every boot clears them so one test
// cannot leak a limit into the next one.
const SCOPED_ENV = [
  'SUPPRESSOR_GATE_MAX_RATE_ENTRIES', 'SUPPRESOR_GATE_MAX_RATE_ENTRIES',
  'SUPPRESSOR_GATE_DEVICE_TTL', 'SUPPRESOR_GATE_DEVICE_TTL',
  'SUPPRESSOR_GATE_TRUST_PROXY', 'SUPPRESOR_GATE_TRUST_PROXY',
  'SUPPRESOR_GATE_MAX_BODY', 'SUPPRESOR_GATE_IP_RATE',
];

async function bootGate(env = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), 'suppresor-gate-sec-'));
  dirs.push(stateDir);
  for (const key of SCOPED_ENV) {
    if (!(key in env)) delete process.env[key];
  }
  Object.assign(process.env, {
    SUPPRESOR_GATE_NOPERSIST: '1',
    SUPPRESOR_GATE_SECRET: 'test-secret',
    SUPPRESOR_GATE_FIRESTORE: '0',
    SUPPRESOR_FREE_LIMIT: '50',
    SUPPRESOR_GATE_IP_RATE: '2',
    SUPPRESOR_GATE_STATE: join(stateDir, 'state.json'),
    ...env,
  });
  seq += 1;
  const mod = await import(`${pathToFileURL(join(pluginDir, 'server', 'gate.mjs')).href}?s=${seq}`);
  const srv = mod.createGateServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  servers.push(srv);
  return { mod, url: `http://127.0.0.1:${srv.address().port}`, stateDir };
}

async function post(url, path, body, headers = {}) {
  const res = await fetch(`${url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  return { status: res.status, data };
}

function edgeRequest(path, body, headers = {}) {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

test('spoofed x-gate-ip without the internal marker shares one rate bucket', async () => {
  const { mod } = await bootGate({ SUPPRESOR_GATE_IP_RATE: '1' });
  const spoof = (ip) => edgeRequest('/v1/session', { deviceId: device('a') }, { 'x-gate-ip': ip });

  // The header is client input on the edge path: it must not be believed.
  assert.equal(mod.clientIp(spoof('1.1.1.1')), 'local');
  assert.equal(mod.clientIp(spoof('2.2.2.2')), 'local');

  const first = await mod.handleRequest(spoof('1.1.1.1'));
  const second = await mod.handleRequest(spoof('2.2.2.2'));
  assert.equal(first.status, 200);
  // Second spoofed address is throttled together with the first one: one bucket.
  assert.equal(second.status, 429);
  assert.equal((await second.json()).error, 'ip_rate_limit');
});

test('the internal marker unlocks the forwarded socket address', async () => {
  const { mod } = await bootGate();
  const marked = edgeRequest('/v1/session', { deviceId: device('b') }, {
    'x-gate-ip': '203.0.113.9',
    'x-gate-internal': mod.INTERNAL_MARK,
  });
  assert.equal(mod.clientIp(marked), '203.0.113.9');

  const wrongMark = edgeRequest('/v1/session', { deviceId: device('b') }, {
    'x-gate-ip': '203.0.113.9',
    'x-gate-internal': 'x'.repeat(mod.INTERNAL_MARK.length),
  });
  assert.equal(mod.clientIp(wrongMark), 'local');
});

test('node adapter rate limits per socket address and drops a spoofed x-gate-ip', async () => {
  const { mod, url } = await bootGate({ SUPPRESOR_GATE_IP_RATE: '2' });
  const one = await post(url, '/v1/session', { deviceId: device('c') }, { 'x-gate-ip': '6.6.6.6' });
  const two = await post(url, '/v1/session', { deviceId: device('d') }, { 'x-gate-ip': '7.7.7.7' });
  const three = await post(url, '/v1/session', { deviceId: device('e') }, { 'x-gate-ip': '8.8.8.8' });

  assert.equal(one.status, 200);
  assert.equal(two.status, 200);
  // Same socket address, same bucket: the spoofed headers created no new ones.
  assert.equal(three.status, 429);
  assert.equal(three.data.error, 'ip_rate_limit');

  const buckets = Object.keys(mod.inspectState().ipRate);
  assert.equal(buckets.length, 1);
  assert.ok(buckets[0].includes('127.0.0.1'), buckets[0]);
  assert.equal(buckets.includes('6.6.6.6'), false);
});

test('a trusted proxy uses the rightmost x-forwarded-for entry', async () => {
  const { mod } = await bootGate({ SUPPRESSOR_GATE_TRUST_PROXY: '1' });
  const req = edgeRequest('/v1/session', { deviceId: device('f') }, {
    'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3',
  });
  assert.equal(mod.clientIp(req), '3.3.3.3');
  const fallback = edgeRequest('/v1/session', { deviceId: device('f') }, { 'cf-connecting-ip': '4.4.4.4' });
  assert.equal(mod.clientIp(fallback), '4.4.4.4');
});

test('sweepState drops expired rate, ip, session and device entries', async () => {
  const { mod } = await bootGate();
  const state = mod.inspectState();
  const now = Date.now();
  state.rate.stale = { minute: now - 120000, count: 9 };
  state.ipRate.stale = { hour: now - 7200000, count: 9 };
  state.sessions.stale = { sub: 'x', iat: Math.floor(now / 1000) - 3600, exp: Math.floor(now / 1000) - 60 };
  state.devices.stale = { uses: 1, firstSeen: now - 48 * 3600 * 1000, lastSeen: now - 48 * 3600 * 1000 };
  state.rate.fresh = { minute: now, count: 1 };

  mod.sweepState({ force: true });

  assert.equal('stale' in state.rate, false);
  assert.equal('stale' in state.ipRate, false);
  assert.equal('stale' in state.sessions, false);
  assert.equal('stale' in state.devices, false);
  assert.equal('fresh' in state.rate, true);
});

test('sweepState caps the rate maps and drops the oldest entries first', async () => {
  const { mod } = await bootGate({ SUPPRESSOR_GATE_MAX_RATE_ENTRIES: '3' });
  const state = mod.inspectState();
  const base = Date.now() - 10000;
  for (let i = 0; i < 6; i += 1) state.rate[`k${i}`] = { minute: base + i * 1000, count: 1 };
  for (let i = 0; i < 6; i += 1) state.ipRate[`k${i}`] = { hour: base + i * 1000, count: 1 };

  mod.sweepState({ force: true });

  assert.deepEqual(Object.keys(state.rate).sort(), ['k3', 'k4', 'k5']);
  assert.deepEqual(Object.keys(state.ipRate).sort(), ['k3', 'k4', 'k5']);
});

test('node adapter answers 413 without reading the rest of an oversized body', async () => {
  const { url } = await bootGate({ SUPPRESOR_GATE_MAX_BODY: '1024' });
  const body = new ReadableStream({
    async start(controller) {
      controller.enqueue(new Uint8Array(4096));
      await new Promise((r) => setTimeout(r, 100));
      controller.enqueue(new Uint8Array(4096));
      controller.close();
    },
  });
  const res = await fetch(`${url}/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    duplex: 'half',
  });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error, 'payload_too_large');
});

test('handleRequest refuses an oversized body when content-length is missing', async () => {
  const { mod } = await bootGate({ SUPPRESOR_GATE_MAX_BODY: '1024' });
  const req = edgeRequest('/v1/session', { deviceId: device('g'), blob: 'x'.repeat(4096) });
  req.headers.delete('content-length');
  assert.equal(req.headers.get('content-length'), null);

  const res = await mod.handleRequest(req);
  assert.equal(res.status, 413);
  assert.equal((await res.json()).error, 'payload_too_large');
});

test('handleRequest keeps the declared content-length guard', async () => {
  const { mod } = await bootGate({ SUPPRESOR_GATE_MAX_BODY: '1024' });
  const req = edgeRequest('/v1/session', { deviceId: device('h') });
  req.headers.set('content-length', '4096');
  const res = await mod.handleRequest(req);
  assert.equal(res.status, 413);
});

test('gateUrl refuses plaintext transport for non-loopback hosts', async () => {
  const client = await import(`${pathToFileURL(join(pluginDir, 'gate-client.mjs')).href}?c=${++seq}`);
  const keys = ['SUPPRESSOR_GATE_URL', 'SUPPRESOR_GATE_URL', 'SUPPRESSOR_OFFLINE', 'SUPPRESOR_OFFLINE'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  try {
    for (const key of keys) delete process.env[key];

    process.env.SUPPRESSOR_GATE_URL = 'http://example.com';
    assert.throws(
      () => client.gateUrl(),
      /SUPPRESSOR_GATE_URL must use https:\/\/ for non-loopback hosts/,
    );

    process.env.SUPPRESSOR_GATE_URL = 'http://10.0.0.5:8787';
    assert.throws(
      () => client.gateUrl(),
      /SUPPRESSOR_GATE_URL must use https:\/\/ for non-loopback hosts/,
    );

    process.env.SUPPRESSOR_GATE_URL = 'https://example.com';
    assert.equal(client.gateUrl(), 'https://example.com');

    process.env.SUPPRESSOR_GATE_URL = 'https://example.com/';
    assert.equal(client.gateUrl(), 'https://example.com');

    process.env.SUPPRESSOR_GATE_URL = 'http://127.0.0.1:8787';
    assert.equal(client.gateUrl(), 'http://127.0.0.1:8787');

    process.env.SUPPRESSOR_GATE_URL = 'http://localhost:8787';
    assert.equal(client.gateUrl(), 'http://localhost:8787');

    process.env.SUPPRESSOR_GATE_URL = 'http://[::1]:8787';
    assert.equal(client.gateUrl(), 'http://[::1]:8787');

    // The single-S spelling used by the shipped code is honoured as well.
    delete process.env.SUPPRESSOR_GATE_URL;
    process.env.SUPPRESOR_GATE_URL = 'http://example.com';
    assert.throws(
      () => client.gateUrl(),
      /SUPPRESSOR_GATE_URL must use https:\/\/ for non-loopback hosts/,
    );
    process.env.SUPPRESOR_GATE_URL = 'https://example.com';
    assert.equal(client.gateUrl(), 'https://example.com');

    process.env.SUPPRESOR_GATE_URL = 'off';
    assert.equal(client.gateUrl(), null);
    process.env.SUPPRESOR_GATE_URL = '';
    assert.equal(client.gateUrl(), null);

    process.env.SUPPRESOR_OFFLINE = '1';
    process.env.SUPPRESSOR_GATE_URL = 'https://example.com';
    assert.equal(client.gateUrl(), null);
    delete process.env.SUPPRESSOR_OFFLINE;
    process.env.SUPPRESSOR_OFFLINE = '1';
    assert.equal(client.gateUrl(), null);
  } finally {
    restore();
  }
});

after(() => {
  for (const srv of servers) srv.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
