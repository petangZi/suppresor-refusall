import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const updater = join(repo, "scripts", "update.mjs");
const skip = process.platform === "win32" ? "bash installer is not used on Windows" : false;

const { RELEASE_FILES, sha256 } = await import(
  pathToFileURL(join(repo, "scripts", "release-manifest.mjs")).href
);

// A static server over the checkout: the updater sees exactly the file layout
// it would see on GitHub, without touching the network. It serves any ref
// segment (main, v2.16.4, ...) and publishes a release manifest signed with
// an ephemeral Ed25519 key, exactly like a real release.
function startStaticRepo(options = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const overrides = new Map(
    Object.entries(options.overrides || {}).map(([key, value]) => [
      key,
      Buffer.isBuffer(value) ? value : Buffer.from(String(value)),
    ]),
  );

  const bytesFor = (relative) => {
    if (overrides.has(relative)) return overrides.get(relative);
    const file = join(repo, relative);
    if (!existsSync(file)) return null;
    return readFileSync(file);
  };

  const manifestLines = RELEASE_FILES.map((relative) => {
    const bytes = bytesFor(relative);
    if (!bytes) throw new Error(`mock repo is missing ${relative}`);
    return `${sha256(bytes)}  ${relative}`;
  });
  const manifestText = `${manifestLines.join("\n")}\n`;
  const signatureText = `${sign(null, Buffer.from(manifestText, "utf8"), privateKey).toString("base64")}\n`;

  // A tampered manifest keeps its signature: verification must fail.
  let servedManifest = manifestText;
  if (options.tamperManifest) {
    const lines = manifestText.split("\n");
    const [hash, rest] = lines[0].split("  ");
    lines[0] = `${hash[0] === "a" ? "b" : "a"}${hash.slice(1)}  ${rest}`;
    servedManifest = lines.join("\n");
  }

  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname.endsWith("/releases/latest")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Not Found" }));
      return;
    }
    const parts = url.pathname.replace(/^\//, "").split("/");
    // owner/name/<ref>/<relative path>
    if (parts.length < 4) {
      res.writeHead(404).end("not found");
      return;
    }
    const ref = parts[2];
    const relative = parts.slice(3).join("/");
    requests.push({ ref, relative });

    if (relative === "release/SHA256SUMS") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(servedManifest);
      return;
    }
    if (relative === "release/SHA256SUMS.sig") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(signatureText);
      return;
    }
    const bytes = bytesFor(relative);
    if (!bytes) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(bytes);
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      resolvePromise({ server, port: server.address().port, publicPem, requests });
    });
  });
}

function fakeHome() {
  const dir = mkdtempSync(join(tmpdir(), "sr-update-"));
  const home = join(dir, "home");
  const configDir = join(home, ".config", "opencode");
  mkdirSync(join(configDir, "plugins", "suppresor-refusall"), { recursive: true });
  writeFileSync(
    join(configDir, "plugins", "suppresor-refusall", "package.json"),
    JSON.stringify({ name: "suppresor-refusall", version: "0.0.1" }, null, 2),
  );
  const agyDir = join(home, ".gemini", "config", "plugins", "suppresor-refusall");
  mkdirSync(agyDir, { recursive: true });
  writeFileSync(join(agyDir, "plugin.json"), JSON.stringify({ name: "suppresor-refusall", version: "0.0.1" }, null, 2));
  return { dir, home, configDir, agyDir };
}

function envFor(staticRepo, fake, extra = {}) {
  return {
    HOME: fake.home,
    OPENCODE_CONFIG_DIR: fake.configDir,
    SUPPRESSOR_STATE_DIR: join(fake.dir, "state"),
    SUPPRESSOR_UPDATE_API: `http://127.0.0.1:${staticRepo.port}`,
    SUPPRESSOR_UPDATE_RAW: `http://127.0.0.1:${staticRepo.port}`,
    SUPPRESSOR_TESTING: "1",
    SUPPRESSOR_RELEASE_PUBLIC_KEY: staticRepo.publicPem,
    ...extra,
  };
}

// The child process talks to the static server above, so the run has to be
// asynchronous: spawnSync would block the event loop that serves it.
function runUpdater(args, env) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [updater, ...args], {
      cwd: repo,
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
}

function stackTarget(fake) {
  const project = join(fake.dir, "proj");
  mkdirSync(project, { recursive: true });
  const targetFile = join(project, "AGENTS.md");
  writeFileSync(targetFile, "# stale stack file\n");
  const registry = join(fake.dir, "state", "stacks.jsonl");
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, `${JSON.stringify({ stack: "codex", file: "AGENTS.md", path: targetFile })}\n`);
  return { targetFile, registry };
}

test("version comparison orders releases", async () => {
  const { compareVersions, parseVersion } = await import(updater);
  assert.equal(compareVersions("2.15.9", "2.15.9"), 0);
  assert.equal(compareVersions("2.16.0", "2.15.9"), 1);
  assert.equal(compareVersions("2.15.8", "2.15.9"), -1);
  assert.equal(compareVersions("v2.16.0", "2.15.9"), 1);
  assert.deepEqual(parseVersion("v2.16.0"), { major: 2, minor: 16, patch: 0 });
  assert.equal(parseVersion("nonsense"), null);
});

test("detects the installed stack and harness", async () => {
  const { detectTargets } = await import(updater);
  const fake = fakeHome();
  const registry = join(fake.dir, "stacks.jsonl");
  writeFileSync(registry, `${JSON.stringify({ stack: "codex", file: "AGENTS.md", path: join(fake.dir, "proj", "AGENTS.md") })}\n`);

  const targets = detectTargets({
    configDir: fake.configDir,
    registryPath: registry,
  });
  const ids = targets.map((target) => target.id);
  assert.ok(ids.includes("opencode"), "opencode target missing");
  assert.ok(ids.includes("antigravity"), "antigravity target missing");
  assert.ok(ids.some((id) => id.startsWith("stack:codex:")), "stack target missing");

  const opencode = targets.find((target) => target.id === "opencode");
  assert.equal(opencode.harness, "OpenCode");
  assert.equal(opencode.version, "0.0.1");
  rmSync(fake.dir, { recursive: true, force: true });
});

test("check mode reports outdated targets and exits non-zero", { skip }, async () => {
  const staticRepo = await startStaticRepo();
  const fake = fakeHome();
  try {
    const env = envFor(staticRepo, fake);
    const result = await runUpdater(["--check", "--json"], env);
    assert.equal(result.status, 1, result.stdout || result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.ok(payload.latest.version);
    const opencode = payload.targets.find((target) => target.id === "opencode");
    assert.equal(opencode.state, "outdated");
    assert.equal(opencode.current, "0.0.1");
    assert.equal(payload.targets.find((target) => target.id === "antigravity").state, "outdated");
    assert.match(payload.tag, /^v\d+\.\d+\.\d+$/);
  } finally {
    staticRepo.server.close();
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test("stack targets are refreshed from the published file", { skip }, async () => {
  const staticRepo = await startStaticRepo();
  const fake = fakeHome();
  try {
    const { targetFile } = stackTarget(fake);

    const env = envFor(staticRepo, fake);
    const result = await runUpdater(["--target", "stack:codex"], env);
    assert.equal(result.status, 0, result.stdout || result.stderr);
    const updated = readFileSync(targetFile, "utf8");
    assert.match(updated, /Codex Stack/);
    assert.equal(readFileSync(`${targetFile}.bak`, "utf8"), "# stale stack file\n");

    // Only the branch may be used for version discovery. Every artifact
    // request must carry an immutable v<version> ref.
    const artifactRefs = staticRepo.requests
      .filter((request) => request.relative !== "package.json")
      .map((request) => request.ref);
    assert.ok(artifactRefs.length > 0, "no artifact request recorded");
    for (const ref of artifactRefs) {
      assert.match(ref, /^v\d+\.\d+\.\d+$/, `artifact fetched from a moving ref: ${ref}`);
    }
  } finally {
    staticRepo.server.close();
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test("antigravity bundle is rebuilt from the published stack", { skip }, async () => {
  const staticRepo = await startStaticRepo();
  const fake = fakeHome();
  try {
    const env = envFor(staticRepo, fake, {
      SUPPRESSOR_ANTIGRAVITY_DIR: join(fake.home, ".suppresor-antigravity"),
    });
    const result = await runUpdater(["--target", "antigravity", "--no-install"], env);
    assert.equal(result.status, 0, result.stdout || result.stderr);

    const bundle = join(fake.home, ".suppresor-antigravity");
    assert.ok(existsSync(join(bundle, "plugin.json")));
    assert.ok(existsSync(join(bundle, "hooks.json")));
    assert.ok(existsSync(join(bundle, "gateway", "agy-gateway.mjs")));
    assert.ok(existsSync(join(bundle, "lib", "rewrite.mjs")));
    const manifest = JSON.parse(readFileSync(join(bundle, "plugin.json"), "utf8"));
    const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    assert.equal(manifest.version, pkg.version);
  } finally {
    staticRepo.server.close();
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test("installer forwards --update to the updater", { skip }, async () => {
  const result = await new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [join(repo, "install.mjs"), "--update", "--help"], { cwd: repo });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Suppresor Refusall updater/);
  assert.match(result.stdout, /--watch/);
});

test("installer version follows package.json", { skip }, async () => {
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const result = await new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [join(repo, "install.mjs"), "--help"], { cwd: repo });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, new RegExp(`installer ${pkg.version.replace(/\./g, "\\.")}`));
});

test("content drift is detected even when the version matches", { skip }, async () => {
  const staticRepo = await startStaticRepo();
  const fake = fakeHome();
  try {
    const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    const pluginDir = join(fake.configDir, "plugins", "suppresor-refusall");
    // Same version as published, but the updater file on disk is an old copy.
    writeFileSync(join(pluginDir, "package.json"), readFileSync(join(repo, "package.json")));
    writeFileSync(join(pluginDir, "install.mjs"), "// stale installer\n");
    mkdirSync(join(pluginDir, "scripts"), { recursive: true });
    writeFileSync(join(pluginDir, "scripts", "update.mjs"), "// stale updater\n");
    assert.equal(pkg.version, JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8")).version);

    const env = envFor(staticRepo, fake);
    const result = await runUpdater(["--check", "--json", "--target", "opencode"], env);
    assert.equal(result.status, 1, result.stdout || result.stderr);
    const payload = JSON.parse(result.stdout);
    const opencode = payload.targets.find((target) => target.id === "opencode");
    assert.equal(opencode.state, "drifted");
    assert.ok(opencode.drift.includes("scripts/update.mjs"), opencode.drift.join(","));
  } finally {
    staticRepo.server.close();
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test("a matching copy is reported as current", { skip }, async () => {
  const staticRepo = await startStaticRepo();
  const fake = fakeHome();
  try {
    const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    const pluginDir = join(fake.configDir, "plugins", "suppresor-refusall");
    writeFileSync(join(pluginDir, "package.json"), readFileSync(join(repo, "package.json")));
    assert.equal(pkg.version, JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8")).version);
    for (const relative of ["install.mjs", "plugin.js", "license.mjs"]) {
      writeFileSync(join(pluginDir, relative), readFileSync(join(repo, relative)));
    }
    mkdirSync(join(pluginDir, "scripts"), { recursive: true });
    writeFileSync(join(pluginDir, "scripts", "update.mjs"), readFileSync(join(repo, "scripts", "update.mjs")));

    const env = envFor(staticRepo, fake);
    const result = await runUpdater(["--check", "--json", "--target", "opencode"], env);
    const payload = JSON.parse(result.stdout);
    const opencode = payload.targets.find((target) => target.id === "opencode");
    assert.equal(opencode.state, "current", result.stdout || result.stderr);
    assert.equal(result.status, 0, result.stdout || result.stderr);
  } finally {
    staticRepo.server.close();
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test("a tampered release manifest aborts the update without writing files", { skip }, async () => {
  const staticRepo = await startStaticRepo({ tamperManifest: true });
  const fake = fakeHome();
  try {
    const { targetFile } = stackTarget(fake);

    const env = envFor(staticRepo, fake);
    const result = await runUpdater(["--target", "stack:codex"], env);
    assert.notEqual(result.status, 0, result.stdout || result.stderr);
    assert.match(`${result.stdout}${result.stderr}`, /signature verification failed/);
    assert.equal(readFileSync(targetFile, "utf8"), "# stale stack file\n");
    assert.equal(existsSync(`${targetFile}.bak`), false);
  } finally {
    staticRepo.server.close();
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test("a release older than the local version is refused", { skip }, async () => {
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const [major, minor, patch] = pkg.version.split(".").map(Number);
  const older = patch > 0
    ? `${major}.${minor}.${patch - 1}`
    : minor > 0
      ? `${major}.${minor - 1}.0`
      : `${major - 1}.0.0`;
  const olderPkg = JSON.stringify({ ...pkg, version: older }, null, 2);

  const staticRepo = await startStaticRepo({ overrides: { "package.json": olderPkg } });
  const fake = fakeHome();
  try {
    const { targetFile } = stackTarget(fake);

    const env = envFor(staticRepo, fake);
    const result = await runUpdater(["--target", "stack:codex"], env);
    assert.notEqual(result.status, 0, result.stdout || result.stderr);
    assert.match(`${result.stdout}${result.stderr}`, /refusing to downgrade/);
    assert.equal(readFileSync(targetFile, "utf8"), "# stale stack file\n");
  } finally {
    staticRepo.server.close();
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test("an explicit --allow-downgrade installs the older release", { skip }, async () => {
  const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
  const [major, minor, patch] = pkg.version.split(".").map(Number);
  const older = patch > 0
    ? `${major}.${minor}.${patch - 1}`
    : minor > 0
      ? `${major}.${minor - 1}.0`
      : `${major - 1}.0.0`;
  const olderPkg = JSON.stringify({ ...pkg, version: older }, null, 2);

  const staticRepo = await startStaticRepo({ overrides: { "package.json": olderPkg } });
  const fake = fakeHome();
  try {
    const { targetFile } = stackTarget(fake);

    const env = envFor(staticRepo, fake);
    const result = await runUpdater(["--target", "stack:codex", "--allow-downgrade"], env);
    assert.equal(result.status, 0, result.stdout || result.stderr);
    assert.match(readFileSync(targetFile, "utf8"), /Codex Stack/);
  } finally {
    staticRepo.server.close();
    rmSync(fake.dir, { recursive: true, force: true });
  }
});
