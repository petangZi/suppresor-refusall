import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rules = readFileSync(resolve(repo, 'firestore.rules'), 'utf8');

const ADMIN_EMAIL = 'aketayaza@gmail\\.com';

// Firestore rules are text, not JS: strip line comments before matching clauses.
function stripComments(text) {
  return text.replace(/\/\/[^\n]*/g, '');
}

// Extract one match/function block by brace matching. Path variables
// ({uid}, {document=**}) are not block braces, so they are masked with spaces
// of the same width to keep the offsets aligned with the original source.
function extractBlock(source, header) {
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `missing rules block: ${header}`);
  const masked = source
    .slice(start)
    .replace(/\/\{[^}]*\}/g, (m) => '/' + ' '.repeat(m.length - 1));
  let depth = 0;
  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] === '{') depth += 1;
    else if (masked[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, start + i + 1);
    }
  }
  throw new Error(`unterminated rules block: ${header}`);
}

// Return the single `allow <operation>: if ...` clause of a block.
function allowClause(block, operation) {
  const clauses = [];
  const clausePattern = /\ballow\b[^:;]*:\s*if\b[^;]*/g;
  const body = stripComments(block);
  let match = clausePattern.exec(body);
  while (match) {
    clauses.push(match[0].trim());
    match = clausePattern.exec(body);
  }
  const selected = clauses.filter((clause) =>
    new RegExp(`^allow\\b[^:]*\\b${operation}\\b`).test(clause),
  );
  assert.equal(
    selected.length,
    1,
    `expected exactly one allow clause for "${operation}", got ${selected.length}:\n${selected.join('\n')}`,
  );
  return selected[0];
}

test('isAdmin is claim-based only: no document read, no email binding', () => {
  const fn = extractBlock(rules, 'function isAdmin()');
  assert.doesNotMatch(fn, new RegExp(ADMIN_EMAIL));
  assert.equal(fn.includes('get('), false, 'isAdmin must not read a Firestore document');
  assert.equal(fn.includes('exists('), false, 'isAdmin must not probe a Firestore document');
  assert.match(fn, /request\.auth\.token\.admin\s*==\s*true/);
  assert.match(fn, /request\.auth\.token\.role\s*==\s*'ADMIN'/);
  assert.match(fn, /request\.auth\.token\.role\s*==\s*'SUPER_ADMIN'/);
  assert.match(fn, /request\.auth\.token\.role\s*==\s*'OWNER'/);
  assert.match(fn, /'email_verified'\s+in\s+request\.auth\.token/);
  assert.match(fn, /request\.auth\.token\.email_verified\s*==\s*true/);
  assert.match(rules, /setCustomUserClaims\(/);
});

test('users create is owner-only license ledger, never an admin self-provision path', () => {
  const users = extractBlock(rules, 'match /users/{uid}');
  const create = allowClause(users, 'create');
  assert.doesNotMatch(create, /\brole\b/i);
  assert.doesNotMatch(create, /isAdmin\(\)/);
  assert.doesNotMatch(create, /permissions/i);
  assert.doesNotMatch(create, /status/i);
  assert.doesNotMatch(create, /activeKeyId/i);
  assert.doesNotMatch(create, /email/i);
  assert.match(create, /isOwner\(uid\)/);
  assert.match(create, /hasOnly\(\s*\[\s*'deviceId'\s*,\s*'keyRef'\s*,\s*'uses'\s*,\s*'lastUseAt'\s*\]\s*\)/);
  assert.match(create, /request\.resource\.data\.deviceId\s+is\s+string/);
  assert.match(create, /request\.resource\.data\.uses\s+is\s+int/);
  assert.match(create, /request\.resource\.data\.uses\s*==\s*0/);
});

test('users update is ledger-only for the owner and never lowers the counter', () => {
  const users = extractBlock(rules, 'match /users/{uid}');
  const update = allowClause(users, 'update');
  assert.match(update, /isOwner\(uid\)/);
  assert.match(update, /hasOnly\(\s*\[\s*'uses'\s*,\s*'lastUseAt'\s*,\s*'keyRef'\s*\]\s*\)/);
  assert.match(update, /request\.resource\.data\.uses\s*>=\s*resource\.data\.uses/);
  assert.match(update, /isAdmin\(\)/);
  assert.doesNotMatch(update, /\brole\b/i);
  assert.doesNotMatch(update, /permissions/i);
  assert.doesNotMatch(update, /status/i);
  assert.doesNotMatch(update, /activeKeyId/i);
  assert.doesNotMatch(update, /email/i);
});

test('users delete is admin-only', () => {
  const users = extractBlock(rules, 'match /users/{uid}');
  const del = allowClause(users, 'delete');
  assert.match(del, /isAdmin\(\)/);
  assert.doesNotMatch(del, /isOwner/);
});

test('prompts are publicly readable and admin writable only', () => {
  const prompts = extractBlock(rules, 'match /prompts/{promptId}');
  assert.match(allowClause(prompts, 'read'), /if\s+true\s*$/);
  assert.match(allowClause(prompts, 'write'), /if\s+isAdmin\(\)\s*$/);
});

test('auditLogs and systemLogs are admin-readable and closed to client writes', () => {
  for (const header of ['match /auditLogs/{logId}', 'match /systemLogs/{logId}']) {
    const block = extractBlock(rules, header);
    assert.match(allowClause(block, 'read'), /isAdmin\(\)/);
    assert.match(allowClause(block, 'create'), /if\s+false\s*$/);
    assert.match(allowClause(block, 'update'), /if\s+false\s*$/);
    assert.match(allowClause(block, 'delete'), /if\s+false\s*$/);
  }
});

test('accessKeys expose authenticated single-document reads only', () => {
  const keys = extractBlock(rules, 'match /accessKeys/{keyId}');
  assert.match(allowClause(keys, 'get'), /if\s+request\.auth\s*!=\s*null\s*$/);
  assert.match(allowClause(keys, 'list'), /if\s+false\s*$/);
  assert.match(allowClause(keys, 'create'), /if\s+false\s*$/);
  assert.match(allowClause(keys, 'update'), /if\s+false\s*$/);
  assert.match(allowClause(keys, 'delete'), /if\s+false\s*$/);
});

test('polls update lets a voter add only their own uid to votedUserIds', () => {
  const polls = extractBlock(rules, 'match /polls/{pollId}');
  assert.match(allowClause(polls, 'read'), /if\s+true\s*$/);
  assert.match(allowClause(polls, 'create'), /isAdmin\(\)/);
  assert.match(allowClause(polls, 'delete'), /isAdmin\(\)/);
  const update = allowClause(polls, 'update');
  assert.match(update, /isAdmin\(\)/);
  assert.match(update, /isAuthenticated\(\)/);
  assert.match(update, /hasOnly\(\s*\[\s*'votedUserIds'\s*\]\s*\)/);
  assert.doesNotMatch(update, /options/);
  assert.doesNotMatch(update, /totalVotes/);
});

test('no admin email, no public write path, and deny-by-default catch-all remain', () => {
  assert.doesNotMatch(rules, new RegExp(ADMIN_EMAIL));
  assert.doesNotMatch(
    stripComments(rules),
    /^allow\b[^:]*\b(create|update|delete|write)\b[^:]*:\s*if\s+true\b/m,
  );
  assert.match(
    rules,
    /match\s+\/\{document=\*\*\}\s*\{\s*allow\s+read,\s*write:\s*if\s+false;\s*\}/,
  );
});
