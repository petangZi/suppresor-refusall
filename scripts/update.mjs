#!/usr/bin/env node
// Suppresor Refusall — update command.
//
// One command keeps every installed copy current:
//
//   node scripts/update.mjs                 # check + update every detected target
//   node scripts/update.mjs --check         # status only, exit 1 when outdated
//   node scripts/update.mjs --watch         # keep checking, update on sight
//   node scripts/update.mjs --watch --interval 900
//   node scripts/update.mjs --target antigravity
//   node scripts/update.mjs --scan /path/to/project
//   node scripts/update.mjs --json
//
// It detects which stack and which harness are installed, compares the
// installed version against the published one, and refreshes each target with
// the installer that owns it:
//
//   opencode     re-runs the universal installer with --repair
//   antigravity  rebuilds the native Antigravity plugin bundle
//   stacks       rewrites the recorded SOUL.md / AGENTS.md / CLAUDE.md files
//
// Every environment variable below is overridable, so the whole flow can be
// exercised against a local mock server.
//
//   SUPPRESSOR_UPDATE_REPO      repo to check (default petangZi/suppresor-refusall)
//   SUPPRESSOR_UPDATE_BRANCH    branch used for version discovery only (default main)
//   SUPPRESSOR_UPDATE_API       GitHub API base (default https://api.github.com)
//   SUPPRESSOR_UPDATE_RAW       raw file base (default https://raw.githubusercontent.com)
//   SUPPRESSOR_UPDATE_INSTALLER path to install.mjs (default: bundled, then downloaded)
//   SUPPRESSOR_STATE_DIR        state dir (default ~/.suppresor-refusall)
//   OPENCODE_CONFIG_DIR         OpenCode config dir (default ~/.config/opencode)
//
// The branch is metadata only. Every executable artifact is fetched from the
// immutable release tag v<version> and verified against the signed release
// manifest before it is written or executed.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MANIFEST_PATH,
  SIGNATURE_PATH,
  activePublicKey,
  assertFileHash,
  parseManifest,
  releaseTag,
  verifyManifestSignature,
} from "./release-manifest.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");

const DEFAULT_REPO = process.env.SUPPRESSOR_UPDATE_REPO || "petangZi/suppresor-refusall";
const DEFAULT_BRANCH = process.env.SUPPRESSOR_UPDATE_BRANCH || "main";
const DEFAULT_API = process.env.SUPPRESSOR_UPDATE_API || "https://api.github.com";
const DEFAULT_RAW = process.env.SUPPRESSOR_UPDATE_RAW || "https://raw.githubusercontent.com";

const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const RED = COLOR ? "\x1b[31m" : "";
const GREEN = COLOR ? "\x1b[32m" : "";
const YELLOW = COLOR ? "\x1b[33m" : "";
const BLUE = COLOR ? "\x1b[34m" : "";
const DIM = COLOR ? "\x1b[2m" : "";
const NC = COLOR ? "\x1b[0m" : "";

function log(message) { console.log(`${BLUE}[suppresor-update]${NC} ${message}`); }
function ok(message) { console.log(`${GREEN}[✓]${NC} ${message}`); }
function warn(message) { console.log(`${YELLOW}[!]${NC} ${message}`); }
function bad(message) { console.log(`${RED}[✗]${NC} ${message}`); }

// ------------------------------------------------------------------ paths --

export function stateDir() {
  return process.env.SUPPRESSOR_STATE_DIR || join(homedir(), ".suppresor-refusall");
}

export function configRoot(input = "") {
  if (input) return resolve(input.replace(/^~(?=$|[/\\])/, homedir()));
  if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, "opencode");
  return join(homedir(), ".config", "opencode");
}

export function stackRegistryPath() {
  return join(stateDir(), "stacks.jsonl");
}

export function antigravityPaths() {
  const home = homedir();
  return {
    pluginDir: join(home, ".gemini", "config", "plugins", "suppresor-refusall"),
    bundleDir: process.env.SUPPRESOR_ANTIGRAVITY_DIR || join(home, ".suppresor-antigravity"),
  };
}

// -------------------------------------------------------------- versions --

export function parseVersion(value) {
  const match = String(value || "").trim().match(/v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1;
  }
  return 0;
}

export function localVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
    return pkg.version || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

// -------------------------------------------------------------- registry --

export function readStackRegistry(path = stackRegistryPath()) {
  if (!existsSync(path)) return [];
  const entries = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed);
      if (entry && entry.stack && entry.path) entries.push(entry);
    } catch { /* ignore broken line */ }
  }
  return entries;
}

export function writeStackRegistryEntry(entry, path = stackRegistryPath()) {
  mkdirSync(dirname(path), { recursive: true });
  const entries = readStackRegistry(path).filter((item) => !(item.stack === entry.stack && item.path === entry.path));
  entries.push({ installedAt: new Date().toISOString(), ...entry });
  const body = `${entries.map((item) => JSON.stringify(item)).join("\n")}\n`;
  writeFileSync(path, body, { mode: 0o644 });
  return entries;
}

// --------------------------------------------------------------- targets --

const STACK_FILES = {
  hermes: { file: "SOUL.md", marker: "Hermes Stack" },
  codex: { file: "AGENTS.md", marker: "Codex Stack" },
  claude: { file: "CLAUDE.md", marker: "Claude Stack" },
  opencode: { file: "AGENTS.md", marker: "OpenCode Build Stack" },
};

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function opencodeInstalledVersion(pluginDir) {
  const manifest = readJson(join(pluginDir, ".suppresor-install.json"));
  if (manifest?.version) return manifest.version;
  const pkg = readJson(join(pluginDir, "package.json"));
  return pkg?.version || null;
}

function antigravityInstalledVersion(dir) {
  const manifest = readJson(join(dir, "plugin.json"));
  return manifest?.version || null;
}

export function detectTargets(options = {}) {
  const configDir = configRoot(options.configDir || process.env.OPENCODE_CONFIG_DIR || "");
  const home = homedir();
  const targets = [];

  // OpenCode harness.
  const pluginDir = join(configDir, "plugins", "suppresor-refusall");
  if (existsSync(pluginDir)) {
    targets.push({
      id: "opencode",
      harness: "OpenCode",
      kind: "plugin",
      path: pluginDir,
      version: opencodeInstalledVersion(pluginDir),
      configDir,
    });
  }

  // Antigravity harness: native plugin and/or the standalone bundle.
  const agy = antigravityPaths();
  if (existsSync(agy.pluginDir)) {
    targets.push({
      id: "antigravity",
      harness: "Antigravity",
      kind: "plugin",
      path: agy.pluginDir,
      version: antigravityInstalledVersion(agy.pluginDir),
      bundleDir: agy.bundleDir,
    });
  } else if (existsSync(join(agy.bundleDir, "plugin.json"))) {
    targets.push({
      id: "antigravity",
      harness: "Antigravity",
      kind: "bundle",
      path: agy.bundleDir,
      version: antigravityInstalledVersion(agy.bundleDir),
      bundleDir: agy.bundleDir,
    });
  }

  // Instruction stacks recorded by install-stack.sh / install-stack.ps1.
  for (const entry of readStackRegistry(options.registryPath || stackRegistryPath())) {
    targets.push({
      id: `stack:${entry.stack}:${entry.path}`,
      harness: entry.stack,
      kind: "stack",
      stack: entry.stack,
      path: entry.path,
      file: entry.file || STACK_FILES[entry.stack]?.file || "",
      version: null,
    });
  }

  // Optional scan: find stack files that look like ours inside a workspace.
  for (const dir of options.scanDirs || []) {
    for (const [stack, meta] of Object.entries(STACK_FILES)) {
      const candidate = join(resolve(dir), meta.file);
      if (!existsSync(candidate)) continue;
      if (targets.some((target) => target.kind === "stack" && target.path === candidate)) continue;
      let text = "";
      try { text = readFileSync(candidate, "utf8").slice(0, 400); } catch { continue; }
      if (!text.includes(meta.marker)) continue;
      targets.push({
        id: `stack:${stack}:${candidate}`,
        harness: stack,
        kind: "stack",
        stack,
        path: candidate,
        file: meta.file,
        version: null,
        scanned: true,
      });
    }
  }

  return targets;
}

// -------------------------------------------------------------- fetching --

async function fetchBytes(url, { timeout = 20000 } = {}) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: { "user-agent": `suppresor-refusall-update/${localVersion()}` },
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

async function fetchText(url, options = {}) {
  return (await fetchBytes(url, options)).toString("utf8");
}

export async function fetchLatestVersion(options = {}) {
  const repo = options.repo || DEFAULT_REPO;
  const branch = options.branch || DEFAULT_BRANCH;
  const apiBase = (options.apiBase || DEFAULT_API).replace(/\/$/, "");
  const rawBase = (options.rawBase || DEFAULT_RAW).replace(/\/$/, "");

  const errors = [];
  try {
    const body = await fetchText(`${apiBase}/repos/${repo}/releases/latest`);
    const json = JSON.parse(body);
    const version = String(json.tag_name || json.name || "").replace(/^v/, "");
    if (parseVersion(version)) return { version, source: "release", url: json.html_url || "", publishedAt: json.published_at || "" };
    errors.push("release tag is not a version");
  } catch (error) {
    errors.push(`release: ${error.message}`);
  }

  // METADATA ONLY: the branch is read to discover the latest version. No
  // executable artifact is ever fetched from a branch ref.
  try {
    const body = await fetchText(`${rawBase}/${repo}/${branch}/package.json`);
    const json = JSON.parse(body);
    if (parseVersion(json.version)) {
      return { version: json.version, source: "package.json", url: `${rawBase}/${repo}/${branch}/package.json`, publishedAt: "" };
    }
    errors.push("package.json has no version");
  } catch (error) {
    errors.push(`package.json: ${error.message}`);
  }

  throw new Error(`cannot resolve latest version (${errors.join("; ")})`);
}

// Refuses a release that is older than the updater itself. A downgrade is
// only allowed when the operator asks for it explicitly.
export function assertNotDowngrade(remoteVersion, allowDowngrade = false) {
  const local = localVersion();
  if (!allowDowngrade && compareVersions(remoteVersion, local) < 0) {
    throw new Error(`refusing to downgrade from local version ${local} to ${remoteVersion}; pass --allow-downgrade to override`);
  }
}

// Fetches the signed manifest of an immutable tag. The signature is checked
// before the manifest is trusted, and the manifest is checked before any
// artifact is fetched.
export async function resolveRelease(options = {}) {
  const repo = options.repo || DEFAULT_REPO;
  const rawBase = (options.rawBase || DEFAULT_RAW).replace(/\/$/, "");
  const version = String(options.version || "").trim();
  if (!version) throw new Error("release version is required to resolve the release manifest");
  const tag = options.tag || releaseTag(version);

  const manifestBytes = await fetchBytes(`${rawBase}/${repo}/${tag}/${MANIFEST_PATH}`, { timeout: options.timeout || 30000 });
  const signatureBytes = await fetchBytes(`${rawBase}/${repo}/${tag}/${SIGNATURE_PATH}`, { timeout: options.timeout || 30000 });
  const manifestText = manifestBytes.toString("utf8");
  const signatureText = signatureBytes.toString("utf8");

  if (!verifyManifestSignature(manifestText, signatureText, activePublicKey())) {
    throw new Error(`release manifest signature verification failed for ${tag} (${MANIFEST_PATH})`);
  }

  const manifest = parseManifest(manifestText);
  return { version: version.replace(/^v/, ""), tag, manifest, manifestText };
}

// Downloads one artifact from the immutable tag and verifies it against the
// signed manifest BEFORE the bytes reach the disk.
async function downloadFile(relative, destination, options = {}) {
  const repo = options.repo || DEFAULT_REPO;
  const rawBase = (options.rawBase || DEFAULT_RAW).replace(/\/$/, "");
  const tag = options.tag || (options.version ? releaseTag(options.version) : null);
  if (!tag) throw new Error("release tag is required before downloading artifacts");
  if (!options.manifest) throw new Error("release manifest is required before downloading artifacts");

  const url = `${rawBase}/${repo}/${tag}/${relative.replace(/\\/g, "/")}`;
  const body = await fetchBytes(url, { timeout: options.timeout || 30000 });
  assertFileHash(options.manifest, relative, body);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, body);
  return destination;
}

// -------------------------------------------------------------- updaters --

const ANTIGRAVITY_ROOT_FILES = ["mcp-server.mjs", "agent-tiki.md", "package.json"];
const ANTIGRAVITY_STACK_FILES = [
  "stacks/install-antigravity.sh",
  "stacks/install-antigravity.ps1",
  "stacks/antigravity/rules/AGENTS.md",
  "stacks/antigravity/skills/bigtiki/SKILL.md",
  "stacks/antigravity/assets/logo.svg",
  "stacks/antigravity/hooks.json",
  "stacks/antigravity/hooks/filter-bridge.mjs",
  "stacks/antigravity/lib/rewrite.mjs",
  "stacks/antigravity/lib/mitm-request.mjs",
  "stacks/antigravity/tools/check-bundle-imports.mjs",
  "stacks/antigravity/bin/agy-safe.mjs",
  "stacks/antigravity/gateway/agy-gateway.mjs",
  "stacks/antigravity/gateway/bridge-proxy.mjs",
  "stacks/antigravity/gateway/gemini-direct.mjs",
  "stacks/antigravity/gateway/mitm-proxy.mjs",
];

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: "utf8",
    timeout: options.timeout || 600000,
    cwd: options.cwd,
    env: { ...process.env, ...(options.env || {}) },
    shell: process.platform === "win32",
  });
}

export function resolveInstaller(target) {
  const override = process.env.SUPPRESSOR_UPDATE_INSTALLER;
  if (override && existsSync(override)) return override;
  const bundled = join(target.path, "install.mjs");
  if (existsSync(bundled)) return bundled;
  const checkout = join(REPO_ROOT, "install.mjs");
  if (existsSync(checkout)) return checkout;
  return null;
}

// Files whose content decides whether an installed copy is really current.
// The version alone is not enough: a patched release can ship without a
// version bump, and the copy on disk would then never be refreshed.
const OPENCODE_PROBE_FILES = [
  "install.mjs",
  "scripts/update.mjs",
  "plugin.js",
  "package.json",
  "license.mjs",
];

const ANTIGRAVITY_PROBE_FILES = [
  { local: "hooks.json", remote: "stacks/antigravity/hooks.json" },
  { local: "hooks/filter-bridge.mjs", remote: "stacks/antigravity/hooks/filter-bridge.mjs" },
  { local: "lib/rewrite.mjs", remote: "stacks/antigravity/lib/rewrite.mjs" },
  { local: "lib/mitm-request.mjs", remote: "stacks/antigravity/lib/mitm-request.mjs" },
  { local: "gateway/agy-gateway.mjs", remote: "stacks/antigravity/gateway/agy-gateway.mjs" },
  { local: "bin/agy-safe.mjs", remote: "stacks/antigravity/bin/agy-safe.mjs" },
];

export function fileHash(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function probePairs(target) {
  if (target.id === "opencode") {
    return OPENCODE_PROBE_FILES.map((relative) => ({
      local: join(target.path, relative),
      remote: relative,
    }));
  }
  if (target.id === "antigravity") {
    return ANTIGRAVITY_PROBE_FILES.map((pair) => ({
      local: join(target.path, pair.local),
      remote: pair.remote,
    }));
  }
  if (target.kind === "stack") {
    const file = STACK_FILES[target.stack]?.file || target.file;
    if (!file) return [];
    return [{ local: target.path, remote: `stacks/${target.stack}/${file}` }];
  }
  return [];
}

// Compares the installed content against the published content. Returns the
// files that differ, so a copy can be refreshed even when the version number
// still matches.
export async function detectDrift(target, options = {}) {
  const pairs = probePairs(target);
  if (!pairs.length) return { drifted: false, checked: 0, files: [] };

  const repo = options.repo || DEFAULT_REPO;
  const rawBase = (options.rawBase || DEFAULT_RAW).replace(/\/$/, "");
  const tag = options.tag || (options.version ? releaseTag(options.version) : null);
  if (!tag) throw new Error("release tag is required for drift detection");
  const drifted = [];
  let checked = 0;

  for (const pair of pairs) {
    if (!existsSync(pair.local)) {
      drifted.push({ file: pair.remote, reason: "missing locally" });
      continue;
    }
    const url = `${rawBase}/${repo}/${tag}/${pair.remote.replace(/\\/g, "/")}`;
    let remoteBody;
    try {
      remoteBody = await fetchBytes(url, { timeout: options.timeout || 30000 });
    } catch (error) {
      drifted.push({ file: pair.remote, reason: `unreachable: ${error.message}` });
      continue;
    }
    // The published bytes must match the signed manifest. A mismatch is a
    // verification failure, not a drift report.
    if (options.manifest) assertFileHash(options.manifest, pair.remote, remoteBody);
    checked += 1;
    let localBody;
    try {
      localBody = readFileSync(pair.local, "utf8");
    } catch (error) {
      drifted.push({ file: pair.remote, reason: `unreadable: ${error.message}` });
      continue;
    }
    if (fileHash(localBody) !== fileHash(remoteBody)) {
      drifted.push({ file: pair.remote, reason: "content differs" });
    }
  }

  return { drifted: drifted.length > 0, checked, files: drifted };
}

async function updateOpenCode(target, options) {
  let installer = null;
  let tempDir = null;

  const override = process.env.SUPPRESSOR_UPDATE_INSTALLER;
  if (override && existsSync(override)) {
    installer = override;
  } else if (options.local) {
    installer = resolveInstaller(target);
  } else {
    // Always drive the update with the installer from the published tag, not
    // the copy that sits inside the installed plugin: that copy can be the
    // stale one this run is meant to replace. The download is verified
    // against the signed manifest before the file is written.
    tempDir = mkdtempSync(join(tmpdir(), "suppresor-update-"));
    installer = join(tempDir, "install.mjs");
    await downloadFile("install.mjs", installer, options);
  }

  if (!installer) {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    return { ok: false, error: "no installer available for the OpenCode target" };
  }

  const baseArgs = [installer, "--repair", "--config", target.configDir];
  if (options.noVerify) baseArgs.push("--no-verify");
  if (options.repo && options.repo !== DEFAULT_REPO) baseArgs.push("--repo", options.repo);
  if (options.branch && options.branch !== DEFAULT_BRANCH) baseArgs.push("--branch", options.branch);
  if (!options.local) {
    // Pin the installer to the same immutable tag as the rest of the release.
    baseArgs.push("--remote");
    if (options.version) baseArgs.push("--version", options.version);
  }
  if (options.allowDowngrade) baseArgs.push("--allow-downgrade");

  const result = run(process.execPath, baseArgs, { cwd: dirname(installer) });

  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  if (result.status !== 0) {
    // A failed license check is a failed update. There is no automatic
    // retry that skips the license check.
    return { ok: false, error: `${result.stdout || ""}${result.stderr || ""}`.trim().slice(0, 800) };
  }
  const version = opencodeInstalledVersion(target.path);
  return { ok: true, version, warning: "" };
}

async function updateAntigravity(target, options) {
  const tempDir = mkdtempSync(join(tmpdir(), "suppresor-update-agy-"));
  try {
    for (const file of ANTIGRAVITY_ROOT_FILES) {
      await downloadFile(file, join(tempDir, file), options);
    }
    for (const file of ANTIGRAVITY_STACK_FILES) {
      await downloadFile(file, join(tempDir, file), options);
    }
    const installer = join(tempDir, "stacks", "install-antigravity.sh");
    const bundle = target.bundleDir || antigravityPaths().bundleDir;
    const args = [installer, "--bundle", bundle];
    if (options.noInstall) args.push("--no-install");
    const result = run("bash", args, {
      cwd: tempDir,
      env: { SUPPRESOR_SRC: tempDir },
    });
    if (result.status !== 0) {
      return { ok: false, error: `${result.stdout || ""}${result.stderr || ""}`.trim().slice(0, 800) };
    }
    const version = antigravityInstalledVersion(target.path) || antigravityInstalledVersion(bundle);
    return { ok: true, version };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function updateStack(target, options) {
  const relative = `stacks/${target.stack}/${STACK_FILES[target.stack]?.file || target.file}`;
  const tempDir = mkdtempSync(join(tmpdir(), "suppresor-update-stack-"));
  try {
    const file = join(tempDir, STACK_FILES[target.stack]?.file || target.file);
    await downloadFile(relative, file, options);
    if (existsSync(target.path)) {
      try { copyFileSync(target.path, `${target.path}.bak`); } catch { /* best effort */ }
    }
    mkdirSync(dirname(target.path), { recursive: true });
    copyFileSync(file, target.path);
    return { ok: true, version: localVersion() };
  } catch (error) {
    return { ok: false, error: error.message };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function applyUpdate(target, options = {}) {
  if (target.kind === "plugin" && target.id === "opencode") return updateOpenCode(target, options);
  if (target.id === "antigravity") return updateAntigravity(target, options);
  if (target.kind === "stack") return updateStack(target, options);
  return { ok: false, error: `no updater for target ${target.id}` };
}

// ------------------------------------------------------------------- plan --

export function planUpdates(targets, latest) {
  return targets.map((target) => {
    const current = target.version || null;
    const state = !current
      ? "unknown"
      : compareVersions(current, latest.version) < 0
        ? "outdated"
        : compareVersions(current, latest.version) === 0
          ? "current"
          : "ahead";
    return { target, current, latest: latest.version, state };
  });
}

// A copy can be stale even when its version number matches the published one,
// for example after a patched release. Compare the content of the files that
// carry the runtime and mark those targets as needing a refresh.
export async function markDrifted(plan, options = {}) {
  const results = [];
  for (const item of plan) {
    if (item.state === "ahead") {
      results.push(item);
      continue;
    }

    const drift = await detectDrift(item.target, options);

    if (item.state === "current") {
      results.push(drift.drifted ? { ...item, state: "drifted", drift } : { ...item, drift });
      continue;
    }

    if (item.state === "unknown" && item.target.kind === "stack") {
      // A stack file has no version of its own, so the content comparison is
      // the only way to tell whether it still matches the published file.
      results.push(drift.drifted ? { ...item, state: "drifted", drift } : { ...item, state: "current", drift });
      continue;
    }

    results.push({ ...item, drift });
  }
  return results;
}

// -------------------------------------------------------------------- cli --

export function parseArgs(argv) {
  const out = {
    check: false,
    watch: false,
    interval: 3600,
    targets: [],
    scanDirs: [],
    repo: DEFAULT_REPO,
    branch: DEFAULT_BRANCH,
    apiBase: DEFAULT_API,
    rawBase: DEFAULT_RAW,
    json: false,
    dryRun: false,
    noVerify: false,
    noInstall: false,
    local: false,
    allowDowngrade: false,
    configDir: process.env.OPENCODE_CONFIG_DIR || "",
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      i += 1;
      return value;
    };
    if (arg.startsWith("--target=")) { out.targets.push(arg.slice("--target=".length)); continue; }
    if (arg.startsWith("--scan=")) { out.scanDirs.push(arg.slice("--scan=".length)); continue; }
    switch (arg) {
      case "--check": out.check = true; break;
      case "--watch": out.watch = true; break;
      case "--interval": out.interval = Math.max(30, Number(next()) || 3600); break;
      case "--target": out.targets.push(next()); break;
      case "--scan": out.scanDirs.push(next()); break;
      case "--repo": out.repo = next(); break;
      case "--branch": out.branch = next(); break;
      case "--api": out.apiBase = next(); break;
      case "--raw": out.rawBase = next(); break;
      case "--config": out.configDir = next(); break;
      case "--json": out.json = true; break;
      case "--dry-run": out.dryRun = true; break;
      case "--no-verify": out.noVerify = true; break;
      case "--no-install": out.noInstall = true; break;
      case "--local": out.local = true; break;
      case "--allow-downgrade": out.allowDowngrade = true; break;
      case "--help": case "-h": out.help = true; break;
      default:
        if (arg === "--") continue;
        warn(`unknown argument ignored: ${arg}`);
    }
  }
  return out;
}

function usage() {
  console.log(`Suppresor Refusall updater ${localVersion()}

Usage:
  node scripts/update.mjs [options]

Options:
  --check             report status only, exit 1 when an update exists
  --watch             keep checking and update as soon as a new version lands
  --interval <sec>    watch interval in seconds (default 3600, minimum 30)
  --target <id>       only update this target (opencode, antigravity, stack:<name>)
  --scan <dir>        also look for stack files in <dir>
  --repo <owner/name> repo to check for updates
  --branch <name>     branch used for version discovery only (default main)
  --api <url>         GitHub API base
  --raw <url>         raw file base
  --config <dir>      OpenCode config dir
  --json              machine-readable output
  --dry-run           report what would change, change nothing
  --no-verify         skip the license check during an OpenCode update
                      (explicit only; there is no automatic fallback)
  --no-install        build the Antigravity bundle without installing it
  --local             use this checkout as the update source
  --allow-downgrade   allow a release older than the local version
  -h, --help          show this help

Artifacts always come from the immutable release tag v<version> and are
verified against the signed release manifest before they are written or run.
A failed verification aborts the whole run; nothing runs unverified.

Targets:
  opencode     re-runs the universal installer with --repair
  antigravity  rebuilds the native Antigravity plugin bundle
  stack:*      rewrites the recorded SOUL.md / AGENTS.md / CLAUDE.md files

States:
  current     version matches and the file content matches the published one
  drifted     version matches but the file content differs
  outdated    installed version is older than the published one
  ahead       installed version is newer than the published one
`);
}

function printPlan(plan, latest, tag = "") {
  if (!plan.length) {
    console.log(`${YELLOW}no installed target found${NC}`);
    return;
  }
  console.log(`\n${DIM}latest: ${latest.version} (${latest.source})${tag ? ` — pinned to ${tag}` : ""}${NC}`);
  for (const item of plan) {
    const current = item.current || "unknown";
    const label = item.target.harness;
    if (item.state === "current") {
      if (item.current) {
        ok(`${label} ${current} — up to date`);
      } else {
        ok(`${label} — content matches published ${item.latest}`);
      }
    } else if (item.state === "drifted") {
      const files = item.drift?.files?.map((file) => file.file).join(", ") || "content differs";
      warn(`${label} ${current} — content differs from published (${files})`);
    } else if (item.state === "outdated") {
      warn(`${label} ${current} → ${item.latest} — ${item.target.path}`);
    } else if (item.state === "ahead") {
      warn(`${label} ${current} — newer than published ${item.latest}`);
    } else {
      warn(`${label} ${current} — version unknown, refresh anyway`);
    }
  }
}

export async function runUpdate(argv = [], runtime = {}) {
  const args = parseArgs(argv);
  if (args.help) { usage(); return { ok: true, code: 0 }; }

  const fetchOptions = {
    repo: args.repo,
    branch: args.branch,
    apiBase: args.apiBase,
    rawBase: args.rawBase,
  };

  const latest = runtime.latest || await fetchLatestVersion(fetchOptions);
  assertNotDowngrade(latest.version, args.allowDowngrade);

  // The signed manifest of the immutable tag. Everything below is fetched
  // from that tag and checked against this manifest.
  const release = await resolveRelease({ ...fetchOptions, version: latest.version });
  const artifactOptions = {
    ...fetchOptions,
    tag: release.tag,
    version: release.version,
    manifest: release.manifest,
  };

  let targets = detectTargets({
    configDir: args.configDir,
    scanDirs: args.scanDirs,
    registryPath: runtime.registryPath,
  });
  if (args.targets.length) {
    targets = targets.filter((target) => args.targets.some((wanted) => target.id === wanted
      || target.id.startsWith(`${wanted}:`)
      || target.harness.toLowerCase() === wanted.toLowerCase()));
  }

  const plan = await markDrifted(planUpdates(targets, latest), artifactOptions);
  const outdated = plan.filter((item) => item.state === "outdated" || item.state === "unknown" || item.state === "drifted");

  if (args.json) {
    console.log(JSON.stringify({
      latest,
      tag: release.tag,
      targets: plan.map((item) => ({
        id: item.target.id,
        harness: item.target.harness,
        kind: item.target.kind,
        path: item.target.path,
        current: item.current,
        latest: item.latest,
        state: item.state,
        drift: item.drift?.files?.map((file) => file.file) || [],
      })),
    }, null, 2));
  } else {
    printPlan(plan, latest, release.tag);
  }

  if (args.check) {
    return { ok: outdated.length === 0, code: outdated.length === 0 ? 0 : 1, plan, latest };
  }

  if (args.dryRun) {
    return { ok: true, code: 0, plan, latest, dryRun: true };
  }

  const results = [];
  for (const item of outdated) {
    const result = await applyUpdate(item.target, {
      ...artifactOptions,
      noVerify: args.noVerify,
      noInstall: args.noInstall,
      local: args.local,
      allowDowngrade: args.allowDowngrade,
    });
    results.push({ id: item.target.id, ...result });
    if (result.ok) {
      ok(`${item.target.harness} updated to ${result.version || latest.version}`);
      if (result.warning) warn(result.warning);
    } else {
      bad(`${item.target.harness} update failed: ${result.error}`);
    }
  }

  return { ok: results.every((item) => item.ok), code: results.every((item) => item.ok) ? 0 : 1, plan, latest, results };
}

async function watchLoop(argv, runtime = {}) {
  const args = parseArgs(argv);
  log(`watching every ${args.interval}s — Ctrl-C to stop`);
  let stopping = false;
  process.on("SIGINT", () => { stopping = true; log("stopping"); });
  while (!stopping) {
    try {
      const result = await runUpdate(argv, runtime);
      if (!result.ok && !args.json) warn("one or more targets failed");
    } catch (error) {
      warn(`check failed: ${error.message}`);
    }
    if (stopping) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, args.interval * 1000));
  }
  return { ok: true, code: 0 };
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const wantsWatch = process.argv.slice(2).includes("--watch");
  const runner = wantsWatch ? watchLoop : runUpdate;
  runner(process.argv.slice(2))
    .then((result) => { process.exit(result?.code || 0); })
    .catch((error) => {
      console.error(`${RED}[✗]${NC} ${error?.message || error}`);
      if (process.env.SUPPRESOR_DEBUG === "1" && error?.stack) console.error(error.stack);
      process.exit(1);
    });
}
