import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadAllowlist(name) {
  return new Set(
    readFileSync(join(repo, 'tests', 'fixtures', name), 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#')),
  );
}

const retiredKeys = loadAllowlist('retired-keys.txt');
const placeholderSecrets = loadAllowlist('placeholder-secrets.txt');

// Credential material. A match anywhere (tracked files or history) is a failure.
const MATERIAL_PATTERNS = [
  { name: 'GitHub token', re: /ghp_[A-Za-z0-9]{20,}/g },
  { name: 'license key', re: /TTK-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/g },
  { name: 'signed key', re: /SRK1\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g },
  { name: 'private key block', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
];

// H-1: the leaked admin passphrase, the legacy passphrase, and any credential
// literal assigned as a default instead of read from the environment.
const LEAK_PATTERNS = [
  { name: 'leaked passphrase shape', re: /[A-Z]{8,}_[A-Z]{6,}_[A-Z]{4,}[0-9]{2,}/g },
  { name: 'legacy passphrase shape', re: /TKI-\d-\d-\d-[A-Z0-9]{4,}/g },
  { name: 'hardcoded passphrase default', re: /(?:PASS(?:WORD|PHRASE)|PASSPHRASE)\s*(?:\|\||=)\s*['"]([^'"]{6,})['"]/g },
  { name: 'hardcoded secret default', re: /(?:SECRET|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY)\s*(?:\|\||=)\s*['"]([^'"]{8,})['"]/g },
];

// The passphrase leak predates the hardening release. Rewriting history is a
// separate operation, so the count is pinned: one new leak fails CI.
const KNOWN_HISTORY_LEAKS = 1;

// Placeholders in docs and examples are not credentials. The captured value is
// checked separately from the whole match so a fixture secret is recognised by
// its value, not by the assignment that carries it.
function isPlaceholder(match, value) {
  if (/-----BEGIN /.test(match)) return false; // a real key block is never a placeholder
  if (/X{4}|XXXX|EXAMPLE|PLACEHOLDER|FAKE|DUMMY|TEST|YEAR/i.test(match)) return true;
  if (/X{4}|XXXX|EXAMPLE|PLACEHOLDER|FAKE|DUMMY|TEST|YEAR/i.test(value)) return true;
  if (retiredKeys.has(match) || retiredKeys.has(value)) return true;
  return placeholderSecrets.has(match) || placeholderSecrets.has(value);
}

function scan(text, file, findings, patterns) {
  for (const { name, re } of patterns) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const value = m.length > 1 && m[1] !== undefined ? m[1] : m[0];
      if (isPlaceholder(m[0], value)) continue;
      findings.push(`${file}: ${name} -> ${m[0].slice(0, 12)}…`);
    }
  }
}

function gitHistory() {
  const log = spawnSync('git', ['log', '--all', '-p', '--no-color'], {
    cwd: repo,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(log.status, 0, log.stderr);
  return log.stdout;
}

test('tracked files contain no credential material', () => {
  const files = spawnSync('git', ['ls-files'], { cwd: repo, encoding: 'utf8' });
  assert.equal(files.status, 0, files.stderr);
  const findings = [];
  for (const file of files.stdout.split('\n').filter(Boolean)) {
    let text = '';
    try {
      text = readFileSync(join(repo, file), 'utf8');
    } catch {
      continue; // binary or unreadable
    }
    scan(text, file, findings, MATERIAL_PATTERNS);
  }
  assert.deepEqual(findings, [], `credentials found in tracked files:\n${findings.join('\n')}`);
});

test('tracked files contain no leaked passphrase or secret default', () => {
  const files = spawnSync('git', ['ls-files'], { cwd: repo, encoding: 'utf8' });
  assert.equal(files.status, 0, files.stderr);
  const findings = [];
  for (const file of files.stdout.split('\n').filter(Boolean)) {
    let text = '';
    try {
      text = readFileSync(join(repo, file), 'utf8');
    } catch {
      continue; // binary or unreadable
    }
    scan(text, file, findings, LEAK_PATTERNS);
  }
  assert.deepEqual(findings, [], `leaked credentials found in tracked files:\n${findings.join('\n')}`);
});

test('git history contains no credential material', () => {
  const findings = [];
  for (const line of gitHistory().split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    scan(line.slice(1), 'history', findings, MATERIAL_PATTERNS);
  }
  assert.deepEqual(findings, [], `credentials found in git history:\n${findings.join('\n')}`);
});

test('the passphrase leak in git history stays frozen', () => {
  const findings = [];
  for (const line of gitHistory().split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    scan(line.slice(1), 'history', findings, LEAK_PATTERNS);
  }
  assert.ok(
    findings.length <= KNOWN_HISTORY_LEAKS,
    `new passphrase leaks in git history:\n${findings.join('\n')}`,
  );
});

test('the key state file lives outside the repository', () => {
  const entries = readdirSync(repo);
  assert.equal(entries.includes('.suppresor-key'), false);
  assert.equal(entries.includes('.suppresor-key-required'), false);
});
