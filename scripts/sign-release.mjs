#!/usr/bin/env node
// Suppresor Refusall — release signer.
//
//   node scripts/sign-release.mjs [--key <private.pem>] [--out <dir>] [--check]
//
// Builds release/SHA256SUMS over the canonical release file list, signs the
// exact manifest bytes with the release Ed25519 key, and writes the manifest
// plus its base64 signature.
//
// The private key stays outside the repository. This tool only reads it.

import { createPrivateKey, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_FILES, sha256 } from "./release-manifest.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const DEFAULT_KEY_PATH = "/root/.suppresor/release-signing-key.pem";

function usage() {
  console.log(`Suppresor Refusall release signer

Usage:
  node scripts/sign-release.mjs [--key <private.pem>] [--out <dir>] [--check]

Options:
  --key <path>   Ed25519 private key (default: $SUPPRESSOR_RELEASE_SIGNING_KEY
                 or ${DEFAULT_KEY_PATH})
  --out <dir>    directory that receives SHA256SUMS and SHA256SUMS.sig
                 (default: ${join(REPO_ROOT, "release")})
  --check        compare the recomputed manifest with the committed
                 release/SHA256SUMS; writes nothing
  -h, --help     show this help
`);
}

function parseArgs(argv) {
  const out = { key: "", outDir: join(REPO_ROOT, "release"), check: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      i += 1;
      return value;
    };
    if (arg.startsWith("--key=")) { out.key = arg.slice("--key=".length); continue; }
    if (arg.startsWith("--out=")) { out.outDir = arg.slice("--out=".length); continue; }
    switch (arg) {
      case "--key": out.key = next(); break;
      case "--out": out.outDir = next(); break;
      case "--check": out.check = true; break;
      case "--help": case "-h": out.help = true; break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return out;
}

function buildManifestText(root) {
  const missing = [];
  const lines = [];
  for (const relative of [...RELEASE_FILES].sort()) {
    const full = join(root, relative);
    if (!existsSync(full)) {
      missing.push(relative);
      continue;
    }
    lines.push(`${sha256(readFileSync(full))}  ${relative}`);
  }
  if (missing.length) {
    throw new Error(`missing release files: ${missing.join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

function readPrivateKey(keyPath) {
  const resolved = resolve(keyPath);
  if (resolved === REPO_ROOT || resolved.startsWith(`${REPO_ROOT}/`)) {
    throw new Error(`refusing to use a signing key stored inside the repository: ${resolved}`);
  }
  if (!existsSync(resolved)) {
    throw new Error(`signing key not found: ${resolved}`);
  }
  let key;
  try {
    key = createPrivateKey(readFileSync(resolved));
  } catch (error) {
    throw new Error(`cannot read the signing key ${resolved}: ${error.message}`);
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error(`signing key must be Ed25519, got ${key.asymmetricKeyType}`);
  }
  return key;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return 0;
  }

  const manifestText = buildManifestText(REPO_ROOT);

  if (args.check) {
    const committedPath = join(REPO_ROOT, "release", "SHA256SUMS");
    if (!existsSync(committedPath)) {
      console.error(`[✗] committed manifest not found: ${committedPath}`);
      return 1;
    }
    const committed = readFileSync(committedPath, "utf8");
    if (committed !== manifestText) {
      console.error("[✗] release manifest is out of date: release/SHA256SUMS differs from the recomputed manifest");
      return 1;
    }
    console.log(`[✓] release manifest matches: ${RELEASE_FILES.length} files`);
    return 0;
  }

  const keyPath = args.key || process.env.SUPPRESSOR_RELEASE_SIGNING_KEY || DEFAULT_KEY_PATH;
  const privateKey = readPrivateKey(keyPath);
  const signature = sign(null, Buffer.from(manifestText, "utf8"), privateKey).toString("base64");

  const outDir = resolve(args.outDir);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "SHA256SUMS"), manifestText, { mode: 0o644 });
  writeFileSync(join(outDir, "SHA256SUMS.sig"), `${signature}\n`, { mode: 0o644 });
  console.log(`[✓] signed ${RELEASE_FILES.length} files -> ${outDir}`);
  return 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`[✗] ${error?.message || error}`);
  process.exitCode = 1;
}
