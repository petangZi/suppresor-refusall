#!/usr/bin/env node
// Bundle import check.
//
// Every relative import in the bundle must resolve inside the bundle. A file
// left out of the copy list would only fail at runtime, on the user's
// machine, long after the install looked clean.
//
// Usage: node check-bundle-imports.mjs <bundle-dir>

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve, dirname, relative } from 'node:path';

const root = process.argv[2];
if (!root) {
  process.stderr.write('usage: check-bundle-imports.mjs <bundle-dir>\n');
  process.exit(2);
}

const skip = new Set(['node_modules', '.git']);
const missing = [];

function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    if (!entry.name.endsWith('.mjs')) continue;
    const source = readFileSync(full, 'utf8');
    const re = /(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = re.exec(source)) !== null) {
      const target = resolve(dirname(full), m[1]);
      if (!existsSync(target)) missing.push(`${relative(root, full)} -> ${m[1]}`);
    }
  }
}

if (!existsSync(root) || !statSync(root).isDirectory()) {
  process.stderr.write(`bundle directory not found: ${root}\n`);
  process.exit(2);
}

walk(root);

if (missing.length) {
  process.stderr.write(`bundle has unresolved imports:\n  ${missing.join('\n  ')}\n`);
  process.exit(1);
}

process.stdout.write('bundle imports resolve\n');
