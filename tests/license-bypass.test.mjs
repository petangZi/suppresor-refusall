// The entitlement gate has no bypass switch.
//
// The old escape hatches (SUPPRESOR_NO_LICENSE=1 and the
// .suppresor-nolicense marker file) granted an unlimited "pro" tier without
// touching the counters. Both are gone: an unlicensed install runs on the
// free tier with its counter, and a license that cannot be verified blocks.
//
// The env names in this repo use the single-S spelling (SUPPRESOR_*). The
// double-S spelling is set too, so the guard holds for both spellings.

process.env.SUPPRESOR_TESTING = '1';
process.env.SUPPRESOR_STATE_DIR = `${process.env.TMPDIR || '/tmp'}/suppresor-bypass-${process.pid}`;
process.env.SUPPRESOR_OFFLINE = '1';
// Keep the real key files of the machine out of reach.
process.env.HOME = process.env.SUPPRESOR_STATE_DIR;
delete process.env.SUPPRESOR_LICENSE_KEY;
delete process.env.SUPPRESOR_KEY_REQUIRED;

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

mkdirSync(process.env.SUPPRESOR_STATE_DIR, { recursive: true });
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

async function load(tag) {
  return import(`${pathToFileURL(join(root, 'license.mjs')).href}?${tag}=${Date.now()}`);
}

test('the bypass env var grants nothing', async () => {
  process.env.SUPPRESOR_NO_LICENSE = '1';
  process.env.SUPPRESSOR_NO_LICENSE = '1';
  const lic = await load('bypass-env');
  const state = await lic.spendUse();
  assert.notEqual(state.origin, 'bypass');
  assert.notEqual(state.tier, 'pro');
  assert.equal(lic.allowedNow(), true, 'the free tier stays available without a key');
  delete process.env.SUPPRESOR_NO_LICENSE;
  delete process.env.SUPPRESSOR_NO_LICENSE;
});

test('the bypass marker file grants nothing', async () => {
  const dir = `${process.env.SUPPRESOR_STATE_DIR}/marker`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.suppresor-nolicense'), '');
  process.env.SUPPRESOR_STATE_DIR = dir;
  const lic = await load('bypass-file');
  const state = await lic.spendUse();
  assert.notEqual(state.origin, 'bypass');
  assert.notEqual(state.tier, 'pro');
  assert.equal(lic.allowedNow(), true, 'the free tier stays available without a key');
});

test('activation without a key does not return a pro tier', async () => {
  const lic = await load('bypass-activate');
  const res = await lic.activateDevice('TTK-ANY-KEY');
  assert.notEqual(res.ok, true);
  assert.notEqual(res.tier, 'pro');
});

test('a license that cannot be verified blocks instead of running unverified', async () => {
  const dir = `${process.env.SUPPRESOR_STATE_DIR}/unverified`;
  mkdirSync(dir, { recursive: true });
  process.env.SUPPRESOR_STATE_DIR = dir;
  writeFileSync(join(dir, '.suppresor-key'), 'TTK-UNVERIFIED-0001');
  writeFileSync(join(dir, '.suppresor-key-required'), '');
  const lic = await load('unverified');
  const state = lic.gateState();
  assert.equal(state.allowed, false);
  assert.equal(state.blocked, true);
  assert.equal(state.tier, 'none');
  assert.match(state.message, /verifikasi/i);
  assert.equal(lic.allowedNow(), false);
  assert.equal(existsSync(join(dir, '.suppresor-license')), false);
});
