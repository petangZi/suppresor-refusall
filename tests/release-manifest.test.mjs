import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const moduleUrl = pathToFileURL(join(root, "scripts", "release-manifest.mjs")).href;

const {
  RELEASE_PUBLIC_KEY_PEM,
  MANIFEST_PATH,
  SIGNATURE_PATH,
  releaseTag,
  sha256,
  parseManifest,
  verifyManifestSignature,
  activePublicKey,
  assertFileHash,
  RELEASE_FILES,
} = await import(moduleUrl);

function ephemeralKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    privateKey,
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function signManifest(manifestText, privateKey) {
  return sign(null, Buffer.from(manifestText, "utf8"), privateKey).toString("base64");
}

function extractEmbeddedPem(text) {
  const match = /-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=]+\n-----END PUBLIC KEY-----/.exec(text);
  assert.ok(match, "embedded release public key not found");
  return match[0];
}

test("a valid Ed25519 signature over the manifest verifies", () => {
  const { privateKey, publicPem } = ephemeralKeypair();
  const manifestText = `${sha256("alpha")}  a.txt\n${sha256("beta")}  b.txt\n`;
  const signature = signManifest(manifestText, privateKey);

  assert.equal(verifyManifestSignature(manifestText, signature, publicPem), true);
  assert.equal(verifyManifestSignature(manifestText, `${signature}\n`, publicPem), true);
});

test("a tampered manifest fails verification", () => {
  const { privateKey, publicPem } = ephemeralKeypair();
  const manifestText = `${sha256("alpha")}  a.txt\n`;
  const signature = signManifest(manifestText, privateKey);

  assert.equal(verifyManifestSignature(`${manifestText}# injected\n`, signature, publicPem), false);
  assert.equal(verifyManifestSignature(manifestText.replace("a.txt", "b.txt"), signature, publicPem), false);
});

test("a tampered signature fails verification", () => {
  const { privateKey, publicPem } = ephemeralKeypair();
  const manifestText = `${sha256("alpha")}  a.txt\n`;
  const signature = signManifest(manifestText, privateKey);
  const flipped = `${signature.slice(0, 10)}${signature[10] === "A" ? "B" : "A"}${signature.slice(11)}`;

  assert.equal(verifyManifestSignature(manifestText, flipped, publicPem), false);
  assert.equal(verifyManifestSignature(manifestText, "not-base64!!", publicPem), false);
  assert.equal(verifyManifestSignature(manifestText, "", publicPem), false);
});

test("parseManifest maps paths to digests and ignores comments", () => {
  const first = sha256("alpha");
  const second = sha256("beta");
  const manifest = parseManifest(`# release manifest\n\n${first}  dir/a.txt\n${second}  b.txt\n`);

  assert.equal(manifest instanceof Map, true);
  assert.equal(manifest.get("dir/a.txt"), first);
  assert.equal(manifest.get("b.txt"), second);
  assert.equal(manifest.size, 2);
});

test("parseManifest rejects paths that escape the repository", () => {
  const digest = sha256("alpha");
  assert.throws(() => parseManifest(`${digest}  ../escape.txt\n`), /escapes the repository/);
  assert.throws(() => parseManifest(`${digest}  a/../../escape.txt\n`), /escapes the repository/);
  assert.throws(() => parseManifest(`${digest}  /etc/passwd\n`), /escapes the repository/);
  assert.throws(() => parseManifest(`${digest}  C:/windows/system32\n`), /escapes the repository/);
  assert.throws(() => parseManifest(`${digest}  ~/secrets.txt\n`), /escapes the repository/);
});

test("assertFileHash rejects a mismatch and a missing entry", () => {
  const digest = sha256("alpha");
  const manifest = parseManifest(`${digest}  a.txt\n`);

  assert.equal(assertFileHash(manifest, "a.txt", "alpha"), digest);
  assert.throws(() => assertFileHash(manifest, "a.txt", "tampered"), /checksum mismatch: a\.txt/);
  assert.throws(() => assertFileHash(manifest, "missing.txt", "alpha"), /file not in release manifest: missing\.txt/);
});

test("the embedded release public key is identical in the module, the installer, and the shell bootstrap", () => {
  const fromModule = extractEmbeddedPem(readFileSync(join(root, "scripts", "release-manifest.mjs"), "utf8"));
  const fromInstaller = extractEmbeddedPem(readFileSync(join(root, "install.mjs"), "utf8"));
  const fromShell = extractEmbeddedPem(readFileSync(join(root, "install.sh"), "utf8"));

  assert.equal(fromModule, fromInstaller);
  assert.equal(fromInstaller, fromShell);
  assert.equal(fromModule, RELEASE_PUBLIC_KEY_PEM.trim());
  // The embedded key must be a usable Ed25519 public key.
  assert.equal(createPublicKey(RELEASE_PUBLIC_KEY_PEM).asymmetricKeyType, "ed25519");
});

test("the test key override applies only under SUPPRESSOR_TESTING=1", () => {
  const previousTesting = process.env.SUPPRESSOR_TESTING;
  const previousKey = process.env.SUPPRESSOR_RELEASE_PUBLIC_KEY;
  try {
    delete process.env.SUPPRESSOR_TESTING;
    process.env.SUPPRESSOR_RELEASE_PUBLIC_KEY = "OVERRIDE-PEM";
    assert.equal(activePublicKey(), RELEASE_PUBLIC_KEY_PEM);

    process.env.SUPPRESSOR_TESTING = "0";
    assert.equal(activePublicKey(), RELEASE_PUBLIC_KEY_PEM);

    process.env.SUPPRESSOR_TESTING = "1";
    assert.equal(activePublicKey(), "OVERRIDE-PEM");

    delete process.env.SUPPRESSOR_RELEASE_PUBLIC_KEY;
    assert.equal(activePublicKey(), RELEASE_PUBLIC_KEY_PEM);
  } finally {
    if (previousTesting === undefined) delete process.env.SUPPRESSOR_TESTING;
    else process.env.SUPPRESSOR_TESTING = previousTesting;
    if (previousKey === undefined) delete process.env.SUPPRESSOR_RELEASE_PUBLIC_KEY;
    else process.env.SUPPRESSOR_RELEASE_PUBLIC_KEY = previousKey;
  }
});

test("release tags are immutable and the release file list covers the shipped payload", () => {
  assert.equal(releaseTag("2.16.5"), "v2.16.5");
  assert.equal(releaseTag("v2.16.5"), "v2.16.5");
  assert.equal(releaseTag(" 2.16.5 "), "v2.16.5");
  assert.throws(() => releaseTag(""), /release version is required/);

  for (const file of [
    "install.mjs",
    "install.sh",
    "install.ps1",
    "install.cmd",
    "package.json",
    "plugin.js",
    "scripts/update.mjs",
    "scripts/release-manifest.mjs",
    "stacks/hermes/SOUL.md",
    "stacks/codex/AGENTS.md",
    "stacks/claude/CLAUDE.md",
    "stacks/opencode/AGENTS.md",
    "stacks/antigravity/hooks.json",
  ]) {
    assert.ok(RELEASE_FILES.includes(file), `${file} missing from RELEASE_FILES`);
  }
  assert.equal(RELEASE_FILES.includes(MANIFEST_PATH), false);
  assert.equal(RELEASE_FILES.includes(SIGNATURE_PATH), false);
  assert.equal(MANIFEST_PATH, "release/SHA256SUMS");
  assert.equal(SIGNATURE_PATH, "release/SHA256SUMS.sig");
});
