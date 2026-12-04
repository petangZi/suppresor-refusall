// Firestore client write budget: metering, exhaustion, reset, counter cache.
// No network: global fetch is stubbed for the write-path tests.

process.env.SUPPRESOR_TESTING = '1';
process.env.SUPPRESSOR_NO_TOKEN_CACHE = '1';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = new URL('..', import.meta.url).pathname;
const fc = await import(`${pathToFileURL(join(root, 'firestore-client.js')).href}?t=${Date.now()}`);

const realFetch = globalThis.fetch;
const calls = [];

function jsonResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}

function installFetchStub() {
  calls.length = 0;
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    const method = init.method || 'GET';
    calls.push({ href, method });
    if (href.includes('identitytoolkit.googleapis.com')) {
      return jsonResponse({
        idToken: 'stub-id-token',
        refreshToken: 'stub-refresh-token',
        expiresIn: 3600,
        localId: 'stub-uid',
      });
    }
    if (href.includes(':commit')) return jsonResponse({});
    if (method === 'GET') return jsonResponse({ fields: { uses: { integerValue: '7' } } });
    return jsonResponse({});
  };
}

function restoreFetch() {
  globalThis.fetch = realFetch;
}

function gets() {
  return calls.filter(c => c.method === 'GET');
}

function commits() {
  return calls.filter(c => c.href.includes(':commit'));
}

test('the write budget counter increments on write calls and throws once exhausted', () => {
  process.env.SUPPRESSOR_FIRESTORE_WRITE_BUDGET = '2';
  fc.resetWriteBudget();

  assert.equal(fc.writeBudgetState().count, 0);
  assert.equal(fc.recordWrite(), 1);
  assert.equal(fc.recordWrite(), 2);
  assert.equal(fc.writeBudgetState().count, 2);

  assert.throws(() => fc.recordWrite(), /firestore write budget exhausted/);
  assert.equal(fc.writeBudgetState().count, 2, 'a rejected write must not be charged');
});

test('resetWriteBudget restores the budget', () => {
  process.env.SUPPRESSOR_FIRESTORE_WRITE_BUDGET = '1';
  fc.resetWriteBudget();
  fc.recordWrite();
  assert.throws(() => fc.recordWrite(), /firestore write budget exhausted/);

  fc.resetWriteBudget();
  assert.equal(fc.writeBudgetState().count, 0);
  assert.equal(fc.recordWrite(), 1);
});

test('the default budget is 500 writes per hour', () => {
  delete process.env.SUPPRESSOR_FIRESTORE_WRITE_BUDGET;
  fc.resetWriteBudget();
  const state = fc.writeBudgetState();
  assert.equal(state.limit, 500);
  assert.equal(state.windowMs, 60 * 60 * 1000);
});

test('an exhausted budget rejects writes before any request leaves the process', async () => {
  process.env.SUPPRESSOR_FIRESTORE_WRITE_BUDGET = '0';
  fc.resetWriteBudget();
  installFetchStub();
  try {
    await assert.rejects(
      () => fc.setDocument('users', 'u-budget', { uses: 1 }),
      /firestore write budget exhausted/,
    );
    await assert.rejects(
      () => fc.createDocument('users', { uses: 1 }, 'u-budget'),
      /firestore write budget exhausted/,
    );
    await assert.rejects(
      () => fc.incrementField('users', 'u-budget', 'uses', 1),
      /firestore write budget exhausted/,
    );
  } finally {
    restoreFetch();
  }

  assert.equal(calls.length, 0, 'no request may reach the network');
  assert.equal(fc.writeBudgetState().count, 0);
});

test('incrementField charges the increment and its commit, and still reads by default', async () => {
  process.env.SUPPRESSOR_FIRESTORE_WRITE_BUDGET = '10';
  fc.resetWriteBudget();
  installFetchStub();
  try {
    const doc = await fc.incrementField('users', 'u-inc', 'uses', 1);
    assert.equal(doc.uses, 7);
    assert.equal(fc.writeBudgetState().count, 2, 'increment + commit are two write operations');
    assert.equal(commits().length, 1);
    assert.equal(gets().length, 1);
  } finally {
    restoreFetch();
  }
});

test('skipRead skips the follow-up read and reports the cached counter', async () => {
  process.env.SUPPRESSOR_FIRESTORE_WRITE_BUDGET = '20';
  fc.resetWriteBudget();
  installFetchStub();
  try {
    const first = await fc.incrementField('users', 'u-skip', 'uses', 1, {}, { skipRead: true });
    assert.equal(first, null, 'no counter was cached yet');
    assert.equal(gets().length, 0, 'skipRead must not issue the follow-up read');

    const doc = await fc.incrementField('users', 'u-skip', 'uses', 1);
    assert.equal(doc.uses, 7);
    assert.equal(gets().length, 1);

    const second = await fc.incrementField('users', 'u-skip', 'uses', 2, {}, { skipRead: true });
    assert.equal(second, 9, 'the cached counter is advanced locally');
    assert.deepEqual(fc.counterCache(), { 'users/u-skip/uses': 9 });
  } finally {
    restoreFetch();
  }
});

test('the counter cache helper returns and clears cached counters', () => {
  fc.resetWriteBudget();
  fc.counterCache('users/u1/uses', 4);
  fc.counterCache('users/u2/uses', 9);

  assert.deepEqual(fc.counterCache(), { 'users/u1/uses': 4, 'users/u2/uses': 9 });
  assert.deepEqual(fc.counterCache(), {}, 'the cache is cleared when it is read');

  fc.counterCache('users/u3/uses', 1);
  fc.resetWriteBudget();
  assert.deepEqual(fc.counterCache(), {}, 'resetWriteBudget clears cached counters');
});
