#!/usr/bin/env node
// Suppresor Refusall — signed release manifest helpers.
//
// A release publishes its file list in release/SHA256SUMS and an Ed25519
// signature of the exact manifest bytes in release/SHA256SUMS.sig. The
// updater and the installer verify the signature first, then verify every
// artifact against the manifest before the artifact is written or executed.
//
// Zero dependencies, Node 18+.

import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The release public key. The matching private key never lives in the repo.
export const RELEASE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAj5QUtllaeUn9f7CInqzP3EZwfHCiRDBgBR5OIFNWtXI=
-----END PUBLIC KEY-----
`;

export const MANIFEST_PATH = "release/SHA256SUMS";
export const SIGNATURE_PATH = "release/SHA256SUMS.sig";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");

// The immutable ref that carries the release artifacts.
export function releaseTag(version) {
  const cleaned = String(version ?? "").trim().replace(/^v/, "");
  if (!cleaned) throw new Error("release version is required");
  return `v${cleaned}`;
}

export function sha256(body) {
  return createHash("sha256").update(body).digest("hex");
}

// Parses standard sha256sum output into path -> hex digest.
// Blank lines and # comments are ignored. Anything that points outside the
// repository is rejected instead of being normalized away.
export function parseManifest(text) {
  const manifest = new Map();
  const lines = String(text ?? "").split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].replace(/\r$/, "");
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;

    const match = /^([0-9a-fA-F]{64})[ \t]+(.+)$/.exec(line);
    if (!match) throw new Error(`invalid manifest line ${index + 1}: ${raw}`);

    const digest = match[1].toLowerCase();
    const path = match[2].trim();
    if (!path) throw new Error(`invalid manifest line ${index + 1}: empty path`);

    const normalized = path.replace(/\\/g, "/");
    const absolute = normalized.startsWith("/")
      || normalized.startsWith("~/")
      || /^[A-Za-z]:\//.test(normalized);
    const segments = normalized.split("/");
    const escapes = segments.some((segment) => segment === ".." || segment === "");
    if (absolute || escapes) {
      throw new Error(`manifest path escapes the repository: ${path}`);
    }
    if (manifest.has(normalized)) {
      throw new Error(`duplicate manifest path: ${path}`);
    }
    manifest.set(normalized, digest);
  }
  return manifest;
}

// The signature is base64 of a raw Ed25519 signature over the exact manifest
// bytes. Anything else is a failed verification, never a soft warning.
export function verifyManifestSignature(manifestText, signatureText, publicKeyPem = RELEASE_PUBLIC_KEY_PEM) {
  try {
    const key = createPublicKey(String(publicKeyPem));
    const signature = Buffer.from(String(signatureText ?? "").trim(), "base64");
    if (signature.length !== 64) return false;
    const manifest = Buffer.isBuffer(manifestText)
      ? manifestText
      : Buffer.from(String(manifestText ?? ""), "utf8");
    return verifySignature(null, manifest, key, signature);
  } catch {
    return false;
  }
}

// Test-only key override. Ignored unless SUPPRESSOR_TESTING is exactly "1",
// so a production run always uses the embedded release key.
export function activePublicKey() {
  if (process.env.SUPPRESSOR_TESTING === "1") {
    const override = process.env.SUPPRESSOR_RELEASE_PUBLIC_KEY;
    if (override && override.trim()) return override;
  }
  return RELEASE_PUBLIC_KEY_PEM;
}

export function assertFileHash(manifest, relative, body) {
  const path = String(relative ?? "");
  const normalized = path.replace(/\\/g, "/");
  const expected = manifest instanceof Map ? manifest.get(normalized) : undefined;
  if (!expected) throw new Error(`file not in release manifest: ${path}`);
  const actual = sha256(body);
  if (actual !== String(expected).toLowerCase()) {
    throw new Error(`checksum mismatch: ${path}`);
  }
  return actual;
}

// The canonical release file list is derived from the code that ships files:
// the installer payload, the Antigravity payload, and the per-stack prompt
// files, plus the platform bootstrap scripts.
const EXTRA_RELEASE_FILES = [
  "stacks/hermes/SOUL.md",
  "stacks/codex/AGENTS.md",
  "stacks/claude/CLAUDE.md",
  "stacks/opencode/AGENTS.md",
  "install.sh",
  "install.ps1",
  "install.cmd",
  "package.json",
];

function extractStringArray(source, name, file) {
  const pattern = new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*;`);
  const match = pattern.exec(source);
  if (!match) throw new Error(`cannot read ${name} from ${file}`);
  const items = [];
  const itemPattern = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g;
  let item = itemPattern.exec(match[1]);
  while (item !== null) {
    const raw = item[1] !== undefined ? item[1] : item[2];
    items.push(raw.replace(/\\(.)/g, "$1"));
    item = itemPattern.exec(match[1]);
  }
  return items;
}

function buildReleaseFiles() {
  const installSource = readFileSync(join(REPO_ROOT, "install.mjs"), "utf8");
  const updateSource = readFileSync(join(REPO_ROOT, "scripts", "update.mjs"), "utf8");
  const files = new Set([
    ...extractStringArray(installSource, "FILES", "install.mjs"),
    ...extractStringArray(updateSource, "ANTIGRAVITY_ROOT_FILES", "scripts/update.mjs"),
    ...extractStringArray(updateSource, "ANTIGRAVITY_STACK_FILES", "scripts/update.mjs"),
    ...EXTRA_RELEASE_FILES,
  ]);
  // The manifest and its signature are never part of the manifest.
  files.delete(MANIFEST_PATH);
  files.delete(SIGNATURE_PATH);
  return [...files].sort();
}

export const RELEASE_FILES = buildReleaseFiles();
