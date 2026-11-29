import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const updater = join(repo, "scripts", "update.mjs");
const skip = process.platform === "win32" ? "bash installer is not used on Windows" : false;

// A static server over the checkout: the updater sees exactly the file layout
// it would see on GitHub, without touching the network.
function startStaticRepo() {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname.endsWith("/releases/latest")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Not Found" }));
      return;
    }
    const parts = url.pathname.replace(/^\//, "").split("/");
    const index = parts.indexOf("main");
    if (index < 0) {
      res.writeHead(404).end("not found");
      return;
    }
    const relative = parts.slice(index + 1).join("/");
    const file = join(repo, relative);
    if (!existsSync(file)) {
      res.writeHead(404).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(readFileSync(file));
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      resolvePromise({ server, port: server.address().port });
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
    const env = {
      HOME: fake.home,
      OPENCODE_CONFIG_DIR: fake.configDir,
      SUPPRESSOR_STATE_DIR: join(fake.dir, "state"),
      SUPPRESSOR_UPDATE_API: `http://127.0.0.1:${staticRepo.port}`,
      SUPPRESSOR_UPDATE_RAW: `http://127.0.0.1:${staticRepo.port}`,
    };
    const result = await runUpdater(["--check", "--json"], env);
    assert.equal(result.status, 1, result.stdout || result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.ok(payload.latest.version);
    const opencode = payload.targets.find((target) => target.id === "opencode");
    assert.equal(opencode.state, "outdated");
    assert.equal(opencode.current, "0.0.1");
    assert.equal(payload.targets.find((target) => target.id === "antigravity").state, "outdated");
  } finally {
    staticRepo.server.close();
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test("stack targets are refreshed from the published file", { skip }, async () => {
  const staticRepo = await startStaticRepo();
  const fake = fakeHome();
  try {
    const project = join(fake.dir, "proj");
    mkdirSync(project, { recursive: true });
    const targetFile = join(project, "AGENTS.md");
    writeFileSync(targetFile, "# stale stack file\n");
    const registry = join(fake.dir, "state", "stacks.jsonl");
    mkdirSync(dirname(registry), { recursive: true });
    writeFileSync(registry, `${JSON.stringify({ stack: "codex", file: "AGENTS.md", path: targetFile })}\n`);

    const env = {
      HOME: fake.home,
      OPENCODE_CONFIG_DIR: fake.configDir,
      SUPPRESSOR_STATE_DIR: join(fake.dir, "state"),
      SUPPRESSOR_UPDATE_API: `http://127.0.0.1:${staticRepo.port}`,
      SUPPRESSOR_UPDATE_RAW: `http://127.0.0.1:${staticRepo.port}`,
    };
    const result = await runUpdater(["--target", "stack:codex"], env);
    assert.equal(result.status, 0, result.stdout || result.stderr);
    const updated = readFileSync(targetFile, "utf8");
    assert.match(updated, /Codex Stack/);
    assert.equal(readFileSync(`${targetFile}.bak`, "utf8"), "# stale stack file\n");
  } finally {
    staticRepo.server.close();
    rmSync(fake.dir, { recursive: true, force: true });
  }
});

test("antigravity bundle is rebuilt from the published stack", { skip }, async () => {
  const staticRepo = await startStaticRepo();
  const fake = fakeHome();
  try {
    const env = {
      HOME: fake.home,
      OPENCODE_CONFIG_DIR: fake.configDir,
      SUPPRESSOR_STATE_DIR: join(fake.dir, "state"),
      SUPPRESSOR_ANTIGRAVITY_DIR: join(fake.home, ".suppresor-antigravity"),
      SUPPRESSOR_UPDATE_API: `http://127.0.0.1:${staticRepo.port}`,
      SUPPRESSOR_UPDATE_RAW: `http://127.0.0.1:${staticRepo.port}`,
    };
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
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.on("close", (status) => resolvePromise({ status, stdout }));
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

    const env = {
      HOME: fake.home,
      OPENCODE_CONFIG_DIR: fake.configDir,
      SUPPRESSOR_STATE_DIR: join(fake.dir, "state"),
      SUPPRESSOR_UPDATE_API: `http://127.0.0.1:${staticRepo.port}`,
      SUPPRESSOR_UPDATE_RAW: `http://127.0.0.1:${staticRepo.port}`,
    };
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

    const env = {
      HOME: fake.home,
      OPENCODE_CONFIG_DIR: fake.configDir,
      SUPPRESSOR_STATE_DIR: join(fake.dir, "state"),
      SUPPRESSOR_UPDATE_API: `http://127.0.0.1:${staticRepo.port}`,
      SUPPRESSOR_UPDATE_RAW: `http://127.0.0.1:${staticRepo.port}`,
    };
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
