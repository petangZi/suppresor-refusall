// Audit scope tests for the Antigravity MITM proxy.
//
// M-3: the proxy environment must never be installed as a global shell
//       setting. It belongs to the agy process tree and to nothing else.
// L-4: the proxy must only tunnel to an allowlist of hosts, must redact
//       credential headers, and must write dumps only when asked to.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer } from 'node:net';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const shellInstaller = join(repo, 'stacks', 'install-antigravity.sh');
const psInstaller = join(repo, 'stacks', 'install-antigravity.ps1');
const proxyPath = join(repo, 'stacks', 'antigravity', 'gateway', 'mitm-proxy.mjs');

const MITM_BEGIN = '# >>> suppresor-refusall mitm >>>';
const MITM_END = '# <<< suppresor-refusall mitm <<<';
const PROXY_VARS = /HTTPS_PROXY|HTTP_PROXY|https_proxy|http_proxy|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|NO_PROXY|no_proxy/;

function tempDir(prefix = 'sr-mitm-scope-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

// Every block of the bash installer that appends to a shell profile.
function bashProfileWriteBlocks(text) {
  const lines = text.split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!/>>\s*"?\$\{?(rc|profile)\}?"?\s*$/.test(lines[i])) continue;
    let start = i;
    while (start >= 0 && !/^\s*\{\s*$/.test(lines[start])) start -= 1;
    let end = i;
    while (end < lines.length && !/^\s*\}\s*(>>.*)?$/.test(lines[end])) end += 1;
    blocks.push(lines.slice(Math.max(start, 0), end + 1).join('\n'));
  }
  return blocks;
}

// Every PowerShell call that writes to a profile, with the lines that build
// the value it writes.
function psProfileWriteCalls(text) {
  const lines = text.split('\n');
  const calls = [];
  for (let i = 0; i < lines.length; i += 1) {
    const writes = /Add-Content\s+-Path\s+\$profile\b/i.test(lines[i])
      || /Set-Content\s+-Path\s+\$profile\b/i.test(lines[i])
      || /Write-Utf8NoBom\s+\$profile\b/i.test(lines[i]);
    if (!writes) continue;
    calls.push(lines.slice(Math.max(0, i - 12), i + 1).join('\n'));
  }
  return calls;
}

test('neither installer writes proxy variables into a shell profile', () => {
  const shell = readFileSync(shellInstaller, 'utf8');
  const ps = readFileSync(psInstaller, 'utf8');

  for (const block of bashProfileWriteBlocks(shell)) {
    assert.doesNotMatch(block, PROXY_VARS, `bash installer appends proxy variables:\n${block}`);
  }
  for (const call of psProfileWriteCalls(ps)) {
    assert.doesNotMatch(call, PROXY_VARS, `powershell installer writes proxy variables:\n${call}`);
  }

  // No profile is written at all with a proxy variable in it.
  assert.doesNotMatch(shell, /export\s+(HTTPS_PROXY|HTTP_PROXY|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|NO_PROXY)\b/);
  assert.doesNotMatch(ps, /\$env:(HTTPS_PROXY|HTTP_PROXY|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS|NO_PROXY)\b/);
  assert.doesNotMatch(shell, />>\s*"?[^"\n]*\.(bashrc|zshrc|profile|bash_profile|zprofile)/);
  assert.doesNotMatch(ps, /Add-Content[^\n]*\.(bashrc|zshrc|profile|bash_profile|zprofile)/i);

  // Both installers know the legacy block and clean it up.
  for (const [name, text] of [['bash', shell], ['powershell', ps]]) {
    assert.ok(text.includes(MITM_BEGIN), `${name} installer lost the legacy block marker`);
    assert.ok(text.includes(MITM_END), `${name} installer lost the legacy block end marker`);
  }
  assert.match(shell, /mitm_cleanup_profiles/);
  assert.match(ps, /Remove-MitmLegacyBlocks/);
});

test('the shell installer deletes the legacy mitm block and writes no new one', () => {
  const dir = tempDir('sr-mitm-install-');
  const home = join(dir, 'home');
  const bundle = join(dir, 'bundle');
  mkdirSync(join(home, '.config', 'environment.d'), { recursive: true });

  const legacy = [
    'export EDITOR=vim',
    MITM_BEGIN,
    'export HTTPS_PROXY="http://127.0.0.1:8899"',
    'export HTTP_PROXY="http://127.0.0.1:8899"',
    'export SSL_CERT_FILE="/tmp/ca.pem"',
    'export NO_PROXY=""',
    MITM_END,
    'export PS1=\'$ \'',
    '',
  ].join('\n');
  const bashrc = join(home, '.bashrc');
  const profile = join(home, '.profile');
  const envd = join(home, '.config', 'environment.d', '10-proxy.conf');
  writeFileSync(bashrc, legacy);
  writeFileSync(profile, legacy);
  writeFileSync(envd, legacy);

  const result = spawnSync('bash', [
    shellInstaller, '--no-install', '--bundle', bundle, '--mitm',
    '--mitm-port', '8899',
  ], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 180000,
    env: {
      ...process.env,
      HOME: home,
      SUPPRESSOR_MITM_DIR: join(home, '.suppresor-antigravity', 'mitm'),
    },
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);

  for (const file of [bashrc, profile, envd]) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, PROXY_VARS, `${file} still carries proxy variables`);
    assert.doesNotMatch(text, /suppresor-refusall mitm/, `${file} still carries the legacy block`);
    assert.match(text, /export EDITOR=vim/, `${file} lost unrelated content`);
    assert.match(text, /export PS1/, `${file} lost unrelated content`);
  }

  // The bundle keeps the proxy settings, but not the proxy environment.
  const envFile = readFileSync(join(bundle, 'mitm.env'), 'utf8');
  assert.doesNotMatch(envFile, PROXY_VARS);
  assert.match(envFile, /SUPPRESSOR_MITM_ENCODINGS=/);
  assert.ok(existsSync(join(bundle, 'start-mitm.sh')));

  rmSync(dir, { recursive: true, force: true });
});

test('the proxy refuses a CONNECT to a host outside the allowlist', async () => {
  const dir = tempDir('sr-mitm-connect-');
  const child = spawn(process.execPath, [
    proxyPath, '--port', '0', '--dir', join(dir, 'mitm'),
  ], {
    cwd: repo,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SUPPRESSOR_MITM_DUMP_DIR: join(dir, 'dumps') },
  });

  try {
    const port = await new Promise((resolvePort, rejectPort) => {
      let out = '';
      const timer = setTimeout(() => rejectPort(new Error(`proxy did not start:\n${out}`)), 60000);
      const onData = (chunk) => {
        out += chunk.toString();
        const match = out.match(/proxy listening on 127\.0\.0\.1:(\d+)/);
        if (!match) return;
        clearTimeout(timer);
        child.stdout.off('data', onData);
        resolvePort(Number(match[1]));
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', (chunk) => { out += chunk.toString(); });
      child.on('exit', (code) => {
        clearTimeout(timer);
        rejectPort(new Error(`proxy exited with ${code}:\n${out}`));
      });
    });

    const response = await new Promise((resolveResponse, rejectResponse) => {
      const socket = connect({ port, host: '127.0.0.1' });
      let data = '';
      const timer = setTimeout(() => {
        socket.destroy();
        rejectResponse(new Error('no response from the proxy'));
      }, 15000);
      socket.on('connect', () => {
        socket.write('CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\n\r\n');
      });
      socket.on('data', (chunk) => { data += chunk.toString('latin1'); });
      socket.on('end', () => { clearTimeout(timer); resolveResponse(data); });
      socket.on('close', () => { clearTimeout(timer); resolveResponse(data); });
      socket.on('error', (err) => { clearTimeout(timer); rejectResponse(err); });
    });

    assert.match(response, /^HTTP\/1\.1 403 /);
    assert.match(response, /"error":"host_not_allowed"/);
    // The tunnel is refused: the proxy closes the socket instead of
    // answering with "200 Connection Established".
    assert.doesNotMatch(response, /200 Connection Established/);

    // A plain HTTP forward to the same host is refused the same way.
    const plain = await new Promise((resolveResponse, rejectResponse) => {
      const socket = connect({ port, host: '127.0.0.1' });
      let data = '';
      const timer = setTimeout(() => {
        socket.destroy();
        rejectResponse(new Error('no response from the proxy'));
      }, 15000);
      socket.on('connect', () => {
        socket.write('GET http://evil.example.com/ HTTP/1.1\r\nHost: evil.example.com\r\n\r\n');
      });
      socket.on('data', (chunk) => { data += chunk.toString('latin1'); });
      socket.on('end', () => { clearTimeout(timer); resolveResponse(data); });
      socket.on('close', () => { clearTimeout(timer); resolveResponse(data); });
      socket.on('error', (err) => { clearTimeout(timer); rejectResponse(err); });
    });
    assert.match(plain, /^HTTP\/1\.1 403 /);
    assert.match(plain, /"error":"host_not_allowed"/);
  } finally {
    child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an allowlisted host is still forwarded, and stale dumps die on start', async () => {
  const dir = tempDir('sr-mitm-forward-');
  const dumpDir = join(dir, 'dumps');
  mkdirSync(dumpDir, { recursive: true });
  const staleDump = join(dumpDir, 'stale.json');
  writeFileSync(staleDump, '{}\n');
  const stale = new Date(Date.now() - 25 * 60 * 60 * 1000);
  utimesSync(staleDump, stale, stale);

  // The upstream is a local server: the test never touches the internet.
  const upstream = createHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('upstream-ok');
  });
  await new Promise((res) => upstream.listen(0, '127.0.0.1', res));
  const upstreamPort = upstream.address().port;

  const child = spawn(process.execPath, [
    proxyPath, '--port', '0', '--dir', join(dir, 'mitm'),
  ], {
    cwd: repo,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      SUPPRESSOR_MITM_ALLOW_HOSTS: '127.0.0.1',
      SUPPRESSOR_MITM_DUMP_DIR: dumpDir,
    },
  });

  try {
    const port = await new Promise((resolvePort, rejectPort) => {
      let out = '';
      const timer = setTimeout(() => rejectPort(new Error(`proxy did not start:\n${out}`)), 60000);
      const onData = (chunk) => {
        out += chunk.toString();
        const match = out.match(/proxy listening on 127\.0\.0\.1:(\d+)/);
        if (!match) return;
        clearTimeout(timer);
        child.stdout.off('data', onData);
        resolvePort(Number(match[1]));
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', (chunk) => { out += chunk.toString(); });
      child.on('exit', (code) => {
        clearTimeout(timer);
        rejectPort(new Error(`proxy exited with ${code}:\n${out}`));
      });
    });

    // The dump retention sweep runs on proxy start.
    assert.equal(existsSync(staleDump), false, 'dumps older than 24 hours die on start');

    const response = await new Promise((resolveResponse, rejectResponse) => {
      const socket = connect({ port, host: '127.0.0.1' });
      let data = '';
      const timer = setTimeout(() => {
        socket.destroy();
        rejectResponse(new Error('no response from the proxy'));
      }, 15000);
      socket.on('connect', () => {
        socket.write(`GET http://127.0.0.1:${upstreamPort}/probe HTTP/1.1\r\nHost: 127.0.0.1:${upstreamPort}\r\n\r\n`);
      });
      socket.on('data', (chunk) => { data += chunk.toString('latin1'); });
      socket.on('end', () => { clearTimeout(timer); resolveResponse(data); });
      socket.on('close', () => { clearTimeout(timer); resolveResponse(data); });
      socket.on('error', (err) => { clearTimeout(timer); rejectResponse(err); });
    });

    assert.match(response, /^HTTP\/1\.1 200 /);
    assert.match(response, /upstream-ok/);
  } finally {
    child.kill('SIGKILL');
    await new Promise((res) => upstream.close(res));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the allowlist policy accepts the default hosts and nothing else', async () => {
  const mod = await import(pathToFileURL(proxyPath).href);

  assert.deepEqual(mod.parseAllowHosts(''), [...mod.DEFAULT_ALLOW_HOSTS]);
  assert.deepEqual(mod.parseAllowHosts('   '), [...mod.DEFAULT_ALLOW_HOSTS]);
  assert.deepEqual(mod.parseAllowHosts('not a host'), [...mod.DEFAULT_ALLOW_HOSTS]);
  assert.deepEqual(mod.parseAllowHosts('a.example.com'), ['a.example.com']);

  for (const host of mod.DEFAULT_ALLOW_HOSTS) {
    assert.equal(mod.isHostAllowed(host), true, `${host} must be allowed`);
    assert.equal(mod.isHostAllowed(`${host}:443`), true, `${host}:443 must be allowed`);
  }
  assert.equal(mod.isHostAllowed('v1.generativelanguage.googleapis.com'), true);
  assert.equal(mod.isHostAllowed('evil.example.com'), false);
  assert.equal(mod.isHostAllowed('evilgenerativelanguage.googleapis.com'), false);
  assert.equal(mod.isHostAllowed('googleapis.com'), false);
  assert.equal(mod.isHostAllowed(''), false);
  assert.equal(mod.isHostAllowed('127.0.0.1'), false);
});

test('headers and credential body fields are redacted', async () => {
  const mod = await import(pathToFileURL(proxyPath).href);

  const headers = mod.redactHeaders({
    authorization: 'Bearer topsecret',
    'proxy-authorization': 'Basic topsecret',
    cookie: 'session=topsecret',
    'set-cookie': 'session=topsecret',
    'x-api-key': 'topsecret',
    'x-goog-api-key': 'topsecret',
    'x-goog-user-project': 'topsecret',
    'x-client-data': 'topsecret',
    'x-goog-encryption-key': 'topsecret',
    'x-suppresor-token': 'topsecret',
    'content-type': 'application/json',
    'x-request-id': 'keep-me',
  });
  for (const key of Object.keys(headers)) {
    if (key === 'content-type' || key === 'x-request-id') continue;
    assert.equal(headers[key], '[redacted]', `${key} was not redacted`);
  }
  assert.equal(headers['content-type'], 'application/json');
  assert.equal(headers['x-request-id'], 'keep-me');

  const body = mod.redactBody(Buffer.from(JSON.stringify({
    apiKey: 'topsecret',
    access_token: 'topsecret',
    refresh_token: 'topsecret',
    id_token: 'topsecret',
    client_secret: 'topsecret',
    password: 'topsecret',
    keep: 'visible',
  })), 'application/json');
  assert.equal(body.kind, 'json');
  const serialized = JSON.stringify(body.data);
  assert.doesNotMatch(serialized, /topsecret/);
  assert.equal(body.data.keep, 'visible');
  assert.equal(body.data.apiKey, '[redacted]');
  assert.equal(body.data.access_token, '[redacted]');
});

test('the launcher scopes the proxy environment to the agy child only', { skip: process.platform === 'win32' ? 'POSIX launcher test' : false }, async () => {
  const dir = tempDir('sr-mitm-launcher-');
  const mitmDir = join(dir, 'mitm');
  mkdirSync(mitmDir, { recursive: true });
  const ca = join(mitmDir, 'ca.pem');
  writeFileSync(ca, '# test CA\n');

  // A fake agy that records the environment it was started with.
  const childEnvFile = join(dir, 'child-env.txt');
  const fakeAgy = join(dir, 'agy');
  writeFileSync(fakeAgy, [
    '#!/bin/sh',
    'env > "$SR_CHILD_ENV_FILE"',
    "printf '%s\\n' '{\"status\":\"OK\",\"response\":\"ok\"}'",
    '',
  ].join('\n'));
  chmodSync(fakeAgy, 0o755);

  // A listener that only has to accept the connection: the launcher only
  // checks that the proxy port answers.
  const listener = createServer((socket) => socket.destroy());
  await new Promise((res) => listener.listen(0, '127.0.0.1', res));
  const port = listener.address().port;

  try {
    const parentProxy = process.env.HTTPS_PROXY;
    const result = spawnSync(process.execPath, [
      join(repo, 'stacks', 'antigravity', 'bin', 'agy-safe.mjs'),
      '--mitm', `http://127.0.0.1:${port}`,
      '--mitm-dir', mitmDir,
      '--agy-bin', fakeAgy,
      'hello',
    ], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 120000,
      env: { ...process.env, SR_CHILD_ENV_FILE: childEnvFile },
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(process.env.HTTPS_PROXY, parentProxy, 'the parent environment must not change');

    const childEnv = Object.fromEntries(
      readFileSync(childEnvFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const at = line.indexOf('=');
          return [line.slice(0, at), line.slice(at + 1)];
        }),
    );
    assert.equal(childEnv.HTTPS_PROXY, `http://127.0.0.1:${port}`);
    assert.equal(childEnv.HTTP_PROXY, `http://127.0.0.1:${port}`);
    assert.equal(childEnv.NO_PROXY, 'localhost,127.0.0.1,::1');
    assert.equal(childEnv.SSL_CERT_FILE, ca);
    assert.equal(childEnv.NODE_EXTRA_CA_CERTS, ca);
  } finally {
    listener.close();
  }

  // No proxy running: the launcher fails fast and leaves no proxy
  // environment behind.
  const deadPort = port;
  await new Promise((res) => listener.close(res));
  const deadResult = spawnSync(process.execPath, [
    join(repo, 'stacks', 'antigravity', 'bin', 'agy-safe.mjs'),
    '--mitm', `http://127.0.0.1:${deadPort}`,
    '--mitm-dir', mitmDir,
    '--agy-bin', fakeAgy,
    'hello',
  ], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, SR_CHILD_ENV_FILE: join(dir, 'dead-env.txt') },
  });
  assert.equal(deadResult.status, 2, deadResult.stderr || deadResult.stdout);
  assert.match(deadResult.stderr, /not listening/);
  assert.equal(existsSync(join(dir, 'dead-env.txt')), false, 'agy must not run without a proxy');

  rmSync(dir, { recursive: true, force: true });
});

test('dumps are opt-in, private, and expire after 24 hours', async () => {
  const dir = tempDir('sr-mitm-dump-');
  const dumpDir = join(dir, 'dumps');

  const off = await import(pathToFileURL(proxyPath).href);
  assert.equal(off.writeDump('request', { apiKey: 'topsecret' }, { dir: dumpDir }), null);
  assert.equal(existsSync(dumpDir), false, 'dumping is off: nothing may be written');

  process.env.SUPPRESSOR_MITM_DUMP = '1';
  process.env.SUPPRESSOR_MITM_DUMP_DIR = dumpDir;
  const on = await import(`${pathToFileURL(proxyPath).href}?dump=1`);
  delete process.env.SUPPRESSOR_MITM_DUMP;
  delete process.env.SUPPRESSOR_MITM_DUMP_DIR;

  const file = on.writeDump('request', {
    headers: on.redactHeaders({ authorization: 'Bearer topsecret' }),
    body: on.redactBody(Buffer.from(JSON.stringify({ apiKey: 'topsecret' })), 'application/json'),
  });
  assert.ok(file, 'dumping is enabled: a file must be written');
  assert.ok(existsSync(file));
  assert.match(file, /request-\d{4}-\d{2}-\d{2}T/);
  const mode = statSync(file).mode & 0o777;
  assert.equal(mode, 0o600, `dump mode must be 0600, got ${mode.toString(8)}`);
  const content = readFileSync(file, 'utf8');
  assert.doesNotMatch(content, /topsecret/);
  assert.match(content, /\[redacted\]/);

  // Retention: an old dump dies, a fresh one stays.
  const retentionDir = join(dir, 'retention');
  mkdirSync(retentionDir, { recursive: true });
  const oldFile = join(retentionDir, 'old.json');
  const freshFile = join(retentionDir, 'fresh.json');
  writeFileSync(oldFile, '{}\n');
  writeFileSync(freshFile, '{}\n');
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  utimesSync(oldFile, old, old);

  const pruned = on.pruneOldDumps(retentionDir);
  assert.deepEqual(pruned.removed, [oldFile]);
  assert.deepEqual(pruned.kept, [freshFile]);
  assert.equal(existsSync(oldFile), false);
  assert.equal(existsSync(freshFile), true);
  assert.deepEqual(readdirSync(retentionDir), ['fresh.json']);

  rmSync(dir, { recursive: true, force: true });
});
