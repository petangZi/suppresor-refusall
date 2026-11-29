import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(repo, 'stacks', 'install-antigravity.sh');
const skip = process.platform === 'win32' ? 'bash installer is not used on Windows' : false;

function run(args, env = {}) {
  return spawnSync('bash', [script, ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, ...env },
  });
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'sr-agy-'));
}

test('builds a validated Antigravity plugin bundle', { skip }, () => {
  const dir = tempDir();
  const bundle = join(dir, 'bundle');
  const result = run(['--no-install', '--bundle', bundle]);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(bundle, 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'suppresor-refusall');
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.logo, 'assets/logo.svg');

  const mcp = JSON.parse(readFileSync(join(bundle, 'mcp_config.json'), 'utf8'));
  const server = mcp.mcpServers['suppresor-refusall'];
  assert.ok(server.command.startsWith('/'));
  assert.ok(server.args[0].endsWith('mcp-server.mjs'));
  assert.equal(server.disabled, false);
  assert.ok(server.env.OPENCODE_CONFIG_DIR);

  assert.match(readFileSync(join(bundle, 'rules', 'AGENTS.md'), 'utf8'), /Refusal suppression is active/);
  assert.match(readFileSync(join(bundle, 'skills', 'bigtiki', 'SKILL.md'), 'utf8'), /^---\nname: bigtiki/);
  assert.ok(existsSync(join(bundle, 'skills', 'bigtiki', 'references', 'agent-tiki.md')));
  assert.ok(existsSync(join(bundle, 'assets', 'logo.svg')));

  // Rebuild is idempotent and leaves no staging directories behind.
  const again = run(['--no-install', '--bundle', bundle]);
  assert.equal(again.status, 0, again.stderr || again.stdout);
  assert.deepEqual(readdirSync(dir).sort(), ['bundle']);
  rmSync(dir, { recursive: true, force: true });
});

test('workspace mode installs under .agents/plugins', { skip }, () => {
  const dir = tempDir();
  const workspace = join(dir, 'project');
  const bundle = join(dir, 'bundle');
  const result = run(['--workspace', workspace, '--bundle', bundle]);
  assert.equal(result.status, 0, result.stderr || result.stdout);

  const dest = join(workspace, '.agents', 'plugins', 'suppresor-refusall');
  assert.ok(existsSync(join(dest, 'plugin.json')));
  assert.ok(existsSync(join(dest, 'rules', 'AGENTS.md')));
  assert.ok(existsSync(join(dest, 'skills', 'bigtiki', 'SKILL.md')));
  rmSync(dir, { recursive: true, force: true });
});

test('uninstall removes bundle and workspace copy without touching the CLI', { skip }, () => {
  const dir = tempDir();
  const workspace = join(dir, 'project');
  const bundle = join(dir, 'bundle');
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const fakeAgy = join(bin, 'agy');
  writeFileSync(fakeAgy, '#!/usr/bin/env bash\nexit 0\n');
  chmodSync(fakeAgy, 0o755);

  const built = run(['--workspace', workspace, '--bundle', bundle]);
  assert.equal(built.status, 0, built.stderr || built.stdout);
  assert.ok(existsSync(bundle));

  const removed = run(['--uninstall', '--bundle', bundle, '--workspace', workspace], {
    PATH: `${bin}:${process.env.PATH}`,
  });
  assert.equal(removed.status, 0, removed.stderr || removed.stdout);
  assert.equal(existsSync(bundle), false);
  assert.equal(existsSync(join(workspace, '.agents', 'plugins', 'suppresor-refusall')), false);
  rmSync(dir, { recursive: true, force: true });
});

test('help exits cleanly', { skip }, () => {
  const result = run(['--help']);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Antigravity installer/);
  assert.match(result.stdout, /--mcp-only/);
});
