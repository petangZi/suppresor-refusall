import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const ALLOWLIST_FILE = join(repo, 'tests', 'fixtures', 'retired-keys.txt');
const allowlist = new Set(
  readFileSync(ALLOWLIST_FILE, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#')),
);

const PATTERNS = [
  { name: 'GitHub token', re: /ghp_[A-Za-z0-9]{20,}/g },
  { name: 'license key', re: /TTK-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/g },
  { name: 'signed key', re: /SRK1\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g },
  { name: 'private key block', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
];

// Placeholders in docs and examples are not credentials.
function isPlaceholder(match) {
  if (/X{4}|XXXX|YEAR|PRIVATE/i.test(match)) return true;
  return allowlist.has(match);
}

function scan(text, file, findings) {
  for (const { name, re } of PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      if (isPlaceholder(m[0])) continue;
      findings.push(`${file}: ${name} -> ${m[0].slice(0, 12)}…`);
    }
  }
}

test('tracked files contain no credentials', () => {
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
    scan(text, file, findings);
  }
  assert.deepEqual(findings, [], `credentials found in tracked files:\n${findings.join('\n')}`);
});

test('git history contains no credentials', () => {
  // One pass over the full diff history: every added line of every commit.
  const log = spawnSync('git', ['log', '--all', '-p', '--no-color'], {
    cwd: repo,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(log.status, 0, log.stderr);
  const findings = [];
  for (const line of log.stdout.split('\n')) {
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    scan(line.slice(1), 'history', findings);
  }
  assert.deepEqual(findings, [], `credentials found in git history:\n${findings.join('\n')}`);
});

test('the key state file lives outside the repository', () => {
  const entries = readdirSync(repo);
  assert.equal(entries.includes('.suppresor-key'), false);
  assert.equal(entries.includes('.suppresor-key-required'), false);
});
