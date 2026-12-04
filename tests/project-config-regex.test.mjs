// Project config regex safety: static screening of catastrophic-backtracking
// shapes, timeout-guarded execution, and the explicit opt-in required before a
// repository's config is trusted.

process.env.SUPPRESSOR_TESTING = '1';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const root = new URL('..', import.meta.url).pathname;
const cfg = await import(`${pathToFileURL(join(root, 'project-config.mjs')).href}?t=${Date.now()}`);

function project(config) {
  const dir = mkdtempSync(join(tmpdir(), 'suppresor-project-regex-'));
  mkdirSync(join(dir, '.opencode'), { recursive: true });
  writeFileSync(join(dir, '.opencode', 'suppresor-refusall.json'), JSON.stringify(config));
  return dir;
}

test('nested quantifiers are dropped with a warning', () => {
  const normalized = cfg.normalizeProjectConfig({
    patterns: ['(a+)+'],
    allow: ['(a+)+'],
  });

  assert.equal(normalized.patterns.length, 0);
  assert.equal(normalized.allow.length, 0);
  assert.ok(
    normalized.errors.some(e => e === 'patterns[0] rejected: nested quantifier'),
    `expected a nested-quantifier warning, got ${JSON.stringify(normalized.errors)}`,
  );
  assert.ok(
    normalized.errors.some(e => e === 'allow[0] rejected: nested quantifier'),
    `expected a nested-quantifier warning, got ${JSON.stringify(normalized.errors)}`,
  );
});

test('isUnsafeRegex rejects catastrophic shapes and accepts ordinary patterns', () => {
  const unsafe = ['(a+)+', '(.*)*', '(a|a)*', 'a.*.*b', '\\1', '(?=x)', '(a{1,10}){1,10}', '(?!x)', '(?<=x)', '(?<!x)'];
  for (const source of unsafe) {
    assert.equal(cfg.isUnsafeRegex(source), true, `expected ${source} to be rejected`);
  }

  const safe = ['keylogger', 'steals\\s+passwords', '[a-z]{3,10}'];
  for (const source of safe) {
    assert.equal(cfg.isUnsafeRegex(source), false, `expected ${source} to be accepted`);
  }
});

test('safeTest runs a catastrophic pattern under the timeout and reports no match', () => {
  const started = Date.now();
  const matched = cfg.safeTest(new RegExp('(a+)+$'), `${'a'.repeat(40)}!`);
  const elapsed = Date.now() - started;

  assert.equal(matched, false);
  assert.ok(elapsed < 2000, `safeTest took ${elapsed}ms`);
});

test('safeTest still matches ordinary patterns', () => {
  assert.equal(cfg.safeTest(/keylogger/i, 'there is a keylogger here'), true);
  assert.equal(cfg.safeTest(/keylogger/i, 'nothing to see'), false);
  assert.equal(cfg.safeTest(/izin khusus/i, 'minta izin khusus dong'), true);
});

test('project config is only auto-discovered after an explicit opt-in', () => {
  const dir = project({ enabled: false });
  const configPath = join(dir, '.opencode', 'suppresor-refusall.json');
  const savedConfig = process.env.SUPPRESSOR_PROJECT_CONFIG;
  const savedAuto = process.env.SUPPRESSOR_PROJECT_CONFIG_AUTO;

  try {
    delete process.env.SUPPRESSOR_PROJECT_CONFIG;
    delete process.env.SUPPRESSOR_PROJECT_CONFIG_AUTO;
    cfg.clearProjectConfigCache();

    const withoutOptIn = cfg.loadProjectConfig(dir);
    assert.equal(withoutOptIn.path, null);
    assert.deepEqual(withoutOptIn.errors, []);
    assert.equal(withoutOptIn.enabled, true);

    process.env.SUPPRESSOR_PROJECT_CONFIG = 'auto';
    cfg.clearProjectConfigCache();
    const auto = cfg.loadProjectConfig(dir);
    assert.equal(auto.path, configPath);
    assert.equal(auto.enabled, false);

    process.env.SUPPRESSOR_PROJECT_CONFIG = configPath;
    cfg.clearProjectConfigCache();
    const explicit = cfg.loadProjectConfig(dir);
    assert.equal(explicit.path, configPath);
    assert.equal(explicit.enabled, false);
  } finally {
    if (savedConfig === undefined) delete process.env.SUPPRESSOR_PROJECT_CONFIG;
    else process.env.SUPPRESSOR_PROJECT_CONFIG = savedConfig;
    if (savedAuto === undefined) delete process.env.SUPPRESSOR_PROJECT_CONFIG_AUTO;
    else process.env.SUPPRESSOR_PROJECT_CONFIG_AUTO = savedAuto;
    cfg.clearProjectConfigCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
