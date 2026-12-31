import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { commandExists } from "./install.js";
import type { PipedSpawn } from "./types.js";

const PLATFORM_PATTERN = /^[a-z0-9]+-[a-z0-9-]+$/;
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** Becomes a directory name or a command argument: never "." or "..", never an option. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EXACT_PACKAGE = /^[A-Za-z0-9][A-Za-z0-9._-]*==[A-Za-z0-9][A-Za-z0-9._+!-]*$/;
const RUNTIME_DIR = "runtime";
const REQUEST_TIMEOUT_MS = 30 * 60 * 1000;
const RUNTIME_LOCK_STALE_MS = 60 * 60 * 1000;

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class ClassifierSetupError extends Error {
  constructor(readonly code: string, message = code) {
    super(message);
    this.name = "ClassifierSetupError";
  }
}

export interface ClassifierFile {
  path: string;
  size: number;
  sha256: string;
}

export interface ClassifierRuntime {
  id: string;
  python: string;
  packages: string[];
  extraIndexUrl?: string;
  uv: {
    urls: Record<string, { url: string; sha256: string }>;
  };
}

export interface ClassifierGrant {
  version: string;
  platform: string;
  runtime: ClassifierRuntime;
  files: ClassifierFile[];
}

export interface PlatformInfo {
  platform: NodeJS.Platform;
  arch?: string;
  systemVersion?: string;
  env: NodeJS.ProcessEnv;
}

export interface PrepareLocalAutoOptions {
  root: string;
  apiKey: string;
  platformInfo: PlatformInfo;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  fetch?: Fetcher;
  spawnPiped?: PipedSpawn;
  onProgress?: (line: string) => void;
}

export interface PreparedLocalAuto {
  directory: string;
  python?: string;
}

export async function resolveClassifierPlatform(info: PlatformInfo): Promise<string | null> {
  const arch = info.arch ?? process.arch;
  if (info.platform === "darwin" && arch === "arm64") {
    if (info.systemVersion) {
      return compareVersions(info.systemVersion, "15.0") >= 0 ? "darwin-arm64" : null;
    }
    const darwinMajor = Number.parseInt(os.release().split(".")[0] ?? "0", 10);
    return darwinMajor >= 24 ? "darwin-arm64" : null;
  }
  if ((info.platform === "linux" || info.platform === "win32") && arch === "x64") {
    if (await commandExists("nvidia-smi", info.env, info.platform)) {
      return `${info.platform}-x64-cuda`;
    }
  }
  return null;
}

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const b = right.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeRelativePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && SAFE_PATH.test(value) &&
    !value.startsWith("/") && !value.split("/").includes("..");
}

function parseGrant(value: unknown, platform: string): ClassifierGrant {
  if (!isRecord(value) || typeof value.version !== "string" ||
      !SAFE_NAME.test(value.version) || value.version.toLowerCase() === RUNTIME_DIR ||
      value.platform !== platform ||
      !isRecord(value.runtime) || !Array.isArray(value.files)) {
    throw new ClassifierSetupError("invalid_grant", "The local auto mode manifest is invalid.");
  }
  const runtime = value.runtime;
  const uv = runtime.uv;
  if (typeof runtime.id !== "string" || !SAFE_NAME.test(runtime.id) ||
      typeof runtime.python !== "string" || !SAFE_NAME.test(runtime.python) ||
      !Array.isArray(runtime.packages) ||
      !runtime.packages.every((item) => typeof item === "string" && EXACT_PACKAGE.test(item)) ||
      (runtime.extraIndexUrl !== undefined &&
        (typeof runtime.extraIndexUrl !== "string" || !/^https:\/\//.test(runtime.extraIndexUrl))) ||
      !isRecord(uv) || !isRecord(uv.urls)) {
    throw new ClassifierSetupError("invalid_grant", "The local auto mode runtime manifest is invalid.");
  }
  const urls: Record<string, { url: string; sha256: string }> = {};
  for (const [key, entry] of Object.entries(uv.urls)) {
    if (!isRecord(entry) || typeof entry.url !== "string" || !/^https:\/\//.test(entry.url) ||
        typeof entry.sha256 !== "string" || !SHA256.test(entry.sha256)) {
      throw new ClassifierSetupError("invalid_grant", "The local auto mode runtime download is invalid.");
    }
    urls[key] = { url: entry.url, sha256: entry.sha256 };
  }
  const files: ClassifierFile[] = [];
  for (const item of value.files) {
    if (!isRecord(item) || !safeRelativePath(item.path) ||
        typeof item.size !== "number" || !Number.isInteger(item.size) || item.size < 0 ||
        typeof item.sha256 !== "string" || !SHA256.test(item.sha256)) {
      throw new ClassifierSetupError("invalid_grant", "The local auto mode file list is invalid.");
    }
    files.push({ path: item.path, size: item.size, sha256: item.sha256 });
  }
  if (!files.some((file) => file.path === "manifest.json")) {
    throw new ClassifierSetupError("invalid_grant", "The local auto mode manifest is missing its model manifest.");
  }
  return {
    version: value.version,
    platform,
    runtime: {
      id: runtime.id,
      python: runtime.python,
      packages: runtime.packages as string[],
      ...(typeof runtime.extraIndexUrl === "string" ? { extraIndexUrl: runtime.extraIndexUrl } : {}),
      uv: { urls },
    },
    files,
  };
}

export async function fetchClassifierGrant(options: {
  root: string;
  apiKey: string;
  platform: string;
  fetch: Fetcher;
}): Promise<ClassifierGrant> {
  const root = options.root.replace(/\/+$/, "");
  const response = await options.fetch(
    `${root}/api/cli/classifier?platform=${encodeURIComponent(options.platform)}`,
    {
      headers: { Authorization: `Bearer ${options.apiKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    throw new ClassifierSetupError("login_required", "Your Zro login is no longer valid.");
  }
  if (response.status === 403) {
    let code = "access_denied";
    try {
      const payload = await response.json() as Record<string, unknown>;
      if (typeof payload.code === "string") code = payload.code;
    } catch {
      // Use the default access error.
    }
    if (code === "paid_plan_required") {
      throw new ClassifierSetupError("paid_plan_required", "Local auto mode is available on paid plans.");
    }
    throw new ClassifierSetupError(code, "Local auto mode is not available for this account.");
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => undefined);
    throw new ClassifierSetupError("unsupported_platform", "No local auto mode model is available for this platform.");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ClassifierSetupError("unavailable", `Local auto mode manifest request failed (HTTP ${response.status}).`);
  }
  return parseGrant(await response.json(), options.platform);
}

function classifierBaseDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  const cacheRoot = env.XDG_CACHE_HOME || path.join(homeDir, ".cache");
  return path.join(cacheRoot, "zro", "classifier");
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function writeAll(handle: fs.FileHandle, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    offset += bytesWritten;
  }
}

/** Node 26's fetch uses HTTP/2 and receives large files about five times slower than over HTTP/1.1. */
function fetchOverHttp1(url: string, init: { headers?: Record<string, string>; signal: AbortSignal }): Promise<Response> {
  return new Promise((resolve, reject) => {
    const { get } = url.startsWith("https:") ? https : http;
    get(url, init, (response) => {
      const status = response.statusCode ?? 502;
      if (status === 200) {
        resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>));
        return;
      }
      response.resume();
      // fetch follows redirects without passing the API key on to another site.
      resolve(status >= 300 && status < 400 ? fetch(url, init) : new Response(null, { status }));
    }).on("error", reject);
  });
}

async function downloadToFile(options: {
  url: string;
  dest: string;
  headers?: Record<string, string>;
  expectedSize?: number;
  expectedSha256: string;
  fetch: Fetcher | typeof fetchOverHttp1;
  onBytes?: (bytes: number) => void;
  accessMapped?: boolean;
}): Promise<number> {
  const response = await options.fetch(options.url, {
    headers: options.headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (options.accessMapped && (response.status === 401 || response.status === 403)) {
    await response.body?.cancel().catch(() => undefined);
    throw new ClassifierSetupError(
      response.status === 401 ? "login_required" : "access_denied",
      "Local auto mode download was denied.",
    );
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new ClassifierSetupError("unavailable", `Local auto mode download failed (HTTP ${response.status}).`);
  }
  await fs.mkdir(path.dirname(options.dest), { recursive: true });
  const handle = await fs.open(options.dest, "w");
  const hash = createHash("sha256");
  let total = 0;
  try {
    const reader = response.body.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const buffer = Buffer.from(value);
      hash.update(buffer);
      total += buffer.length;
      await writeAll(handle, buffer);
      options.onBytes?.(buffer.length);
    }
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  await handle.close();
  if ((options.expectedSize !== undefined && total !== options.expectedSize) ||
      hash.digest("hex") !== options.expectedSha256) {
    throw new ClassifierSetupError("checksum_mismatch", "The downloaded local auto mode file failed verification.");
  }
  return total;
}

async function isComplete(directory: string): Promise<boolean> {
  try {
    await fs.access(path.join(directory, ".complete"));
    return true;
  } catch {
    return false;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Ctrl+C during a first download skips cleanup and can strand gigabytes. */
async function removeAbandonedDownloads(baseDir: string): Promise<void> {
  for (const name of await fs.readdir(baseDir).catch(() => [])) {
    const pid = /^\.download-.+-(\d+)-\d+$/.exec(name)?.[1];
    if (pid && !processIsAlive(Number(pid))) {
      await fs.rm(path.join(baseDir, name), { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** Runs once the current version is in place, so a failed download never costs a working model. */
async function removeOldVersions(baseDir: string, current: string): Promise<void> {
  for (const name of await fs.readdir(baseDir).catch(() => [])) {
    // Compared in lower case: on macOS and Windows "V7" and "v7" are the same directory.
    const isVersion = SAFE_NAME.test(name) && name.toLowerCase() !== RUNTIME_DIR;
    if (!isVersion || name.toLowerCase() === current.toLowerCase()) continue;
    // Windows refuses while another session has it open; the next launch tries again.
    await fs.rm(path.join(baseDir, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

async function createLock(lockPath: string): Promise<boolean> {
  try {
    await fs.writeFile(lockPath, String(process.pid), { flag: "wx" });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

async function lockState(lockPath: string): Promise<"missing" | "held" | "dead"> {
  const lock = await fs.stat(lockPath).catch(() => null);
  if (!lock) return "missing";
  const owner = Number(await fs.readFile(lockPath, "utf8").catch(() => ""));
  const age = Date.now() - lock.mtimeMs;
  // No pid yet means the owner is between creating and writing the file. The age limit covers a
  // dead owner whose pid was reused.
  return (owner ? processIsAlive(owner) && age < RUNTIME_LOCK_STALE_MS : age < 5_000) ? "held" : "dead";
}

/** A venv cannot be built elsewhere and renamed into place, so only one process may install it. */
async function acquireRuntimeLock(lockPath: string): Promise<void> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  const recovery = `${lockPath}.recovery`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (await createLock(lockPath)) return;
    const state = await lockState(lockPath);
    if (state === "held") break;
    if (state === "missing") continue;
    // Another zro may be replacing the same dead lock. Take turns and look again, so that nobody
    // removes the new lock the other has just created.
    if (await lockState(recovery) === "dead") await fs.rm(recovery, { force: true });
    if (!await createLock(recovery)) break;
    try {
      if (await lockState(lockPath) === "dead") await fs.rm(lockPath, { force: true });
    } finally {
      await fs.rm(recovery, { force: true });
    }
  }
  throw new ClassifierSetupError("setup_in_progress", "Another zro is still installing the local auto mode runtime.");
}

async function ensureArtifact(
  grant: ClassifierGrant,
  baseDir: string,
  options: {
    root: string;
    apiKey: string;
    fetch: Fetcher | typeof fetchOverHttp1;
    onProgress: (line: string) => void;
  },
): Promise<string> {
  const versionDir = path.join(baseDir, grant.version);
  if (await isComplete(versionDir)) return versionDir;
  await removeAbandonedDownloads(baseDir);

  const root = options.root.replace(/\/+$/, "");
  const totalSize = grant.files.reduce((total, file) => total + file.size, 0);
  const tempDir = path.join(baseDir, `.download-${grant.version}-${process.pid}-${Date.now()}`);
  options.onProgress(`Local auto mode: downloading model ${grant.version} (${formatBytes(totalSize)})...`);
  let downloaded = 0;
  let lastPercent = -1;
  let lastReport = 0;
  const report = (bytes: number): void => {
    downloaded += bytes;
    if (totalSize <= 0) return;
    const percent = Math.floor((downloaded / totalSize) * 100);
    const now = Date.now();
    if (percent === lastPercent && now - lastReport < 1000) return;
    if (percent < lastPercent + 5 && now - lastReport < 1000 && percent < 100) return;
    lastPercent = percent;
    lastReport = now;
    options.onProgress(`  ${formatBytes(downloaded)} / ${formatBytes(totalSize)} (${percent}%)`);
  };

  try {
    await fs.mkdir(tempDir, { recursive: true });
    for (const file of grant.files) {
      const destination = path.resolve(tempDir, file.path);
      if (!destination.startsWith(`${path.resolve(tempDir)}${path.sep}`)) {
        throw new ClassifierSetupError("invalid_grant", "The local auto mode file path is invalid.");
      }
      const url = `${root}/api/cli/classifier/file?platform=${encodeURIComponent(grant.platform)}` +
        `&path=${encodeURIComponent(file.path)}`;
      await downloadToFile({
        url,
        dest: destination,
        headers: { Authorization: `Bearer ${options.apiKey}` },
        expectedSize: file.size,
        expectedSha256: file.sha256,
        fetch: options.fetch,
        onBytes: report,
        accessMapped: true,
      });
    }
    await fs.writeFile(path.join(tempDir, ".complete"), JSON.stringify({ version: grant.version }));
    try {
      await fs.rename(tempDir, versionDir);
    } catch (error) {
      if (await isComplete(versionDir)) {
        await fs.rm(tempDir, { recursive: true, force: true });
        return versionDir;
      }
      await fs.rm(versionDir, { recursive: true, force: true });
      await fs.rename(tempDir, versionDir).catch(() => {
        throw error;
      });
    }
    return versionDir;
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function findExecutable(root: string, names: Set<string>, depth = 4): Promise<string | null> {
  if (depth < 0) return null;
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.isFile() && names.has(entry.name)) return path.join(root, entry.name);
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = await findExecutable(path.join(root, entry.name), names, depth - 1);
      if (found) return found;
    }
  }
  return null;
}

function runCommand(
  spawnPiped: PipedSpawn | undefined,
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string },
): Promise<{ code: number; stderr: string }> {
  const spawn = spawnPiped ?? (nodeSpawn as unknown as PipedSpawn);
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(command, args, options);
    } catch (error) {
      reject(error);
      return;
    }
    let tail = "";
    child.stderr?.setEncoding?.("utf8");
    child.stderr?.on("data", (chunk: string) => {
      tail = `${tail}${String(chunk)}`.slice(-1500);
    });
    child.stdout?.resume?.();
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      resolve({ code: code ?? (signal ? 1 : 0), stderr: tail });
    });
  });
}

async function ensureRuntime(options: {
  runtime: ClassifierRuntime;
  platform: string;
  baseDir: string;
  env: NodeJS.ProcessEnv;
  fetch: Fetcher;
  spawnPiped?: PipedSpawn;
  onProgress: (line: string) => void;
}): Promise<string> {
  const archive = options.runtime.uv.urls[options.platform];
  if (!archive) {
    throw new ClassifierSetupError("unsupported_platform", "No local auto mode runtime is available for this platform.");
  }
  const runtimeDir = path.join(options.baseDir, RUNTIME_DIR, `${options.runtime.id}-${options.platform}`);
  const venvDir = path.join(runtimeDir, "venv");
  const pythonPath = options.platform.startsWith("win32")
    ? path.join(venvDir, "Scripts", "python.exe")
    : path.join(venvDir, "bin", "python");
  const isInstalled = async (): Promise<boolean> =>
    await isComplete(runtimeDir) && await fs.access(pythonPath).then(() => true, () => false);
  if (await isInstalled()) return pythonPath;

  const lockPath = `${runtimeDir}.lock`;
  await acquireRuntimeLock(lockPath);
  try {
    if (!await isInstalled()) await installRuntime({ ...options, archive, runtimeDir, venvDir, pythonPath });
    return pythonPath;
  } finally {
    await fs.rm(lockPath, { force: true }).catch(() => undefined);
  }
}

async function installRuntime(options: {
  runtime: ClassifierRuntime;
  platform: string;
  env: NodeJS.ProcessEnv;
  fetch: Fetcher;
  spawnPiped?: PipedSpawn;
  onProgress: (line: string) => void;
  archive: { url: string; sha256: string };
  runtimeDir: string;
  venvDir: string;
  pythonPath: string;
}): Promise<void> {
  const { archive, runtimeDir, venvDir, pythonPath } = options;
  options.onProgress("Local auto mode: installing runtime (first run only; this can take a few minutes)...");
  await fs.rm(runtimeDir, { recursive: true, force: true });
  await fs.mkdir(runtimeDir, { recursive: true });
  const started = Date.now();
  const timer = setInterval(() => {
    options.onProgress(`  still installing runtime (${Math.round((Date.now() - started) / 1000)}s)...`);
  }, 10_000);
  timer.unref?.();
  try {
    const downloadDir = path.join(runtimeDir, "download");
    const archiveName = path.basename(new URL(archive.url).pathname) || "uv-archive.tar.gz";
    const archivePath = path.join(downloadDir, archiveName);
    await downloadToFile({
      url: archive.url,
      dest: archivePath,
      expectedSha256: archive.sha256,
      fetch: options.fetch,
    });

    const extractDir = path.join(runtimeDir, "extract");
    await fs.mkdir(extractDir, { recursive: true });
    const isZip = archiveName.toLowerCase().endsWith(".zip");
    // Git Bash puts GNU tar first, which cannot read zip files or "C:" paths; Windows' own tar can.
    const tarCommand = options.platform.startsWith("win32")
      ? path.win32.join(options.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
      : "tar";
    const tar = await runCommand(
      options.spawnPiped,
      tarCommand,
      [isZip ? "-xf" : "-xzf", archivePath, "-C", extractDir],
      { cwd: runtimeDir },
    );
    if (tar.code !== 0) {
      throw new ClassifierSetupError("runtime_install_failed", `Could not unpack the local auto mode runtime: ${tar.stderr.trim()}`);
    }
    const executableNames = new Set(options.platform.startsWith("win32") ? ["uv.exe"] : ["uv"]);
    const found = await findExecutable(extractDir, executableNames);
    if (!found) {
      throw new ClassifierSetupError("runtime_install_failed", "The local auto mode runtime archive did not contain uv.");
    }
    const uvDir = path.join(runtimeDir, "bin");
    await fs.mkdir(uvDir, { recursive: true });
    const uvPath = path.join(uvDir, options.platform.startsWith("win32") ? "uv.exe" : "uv");
    await fs.copyFile(found, uvPath);
    await fs.chmod(uvPath, 0o755).catch(() => undefined);

    const uvEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.env,
      UV_CACHE_DIR: path.join(runtimeDir, "cache"),
      UV_PYTHON_INSTALL_DIR: path.join(runtimeDir, "python"),
      UV_NO_PROGRESS: "1",
    };
    const venv = await runCommand(
      options.spawnPiped,
      uvPath,
      ["venv", "--python", options.runtime.python, "--python-preference", "only-managed", venvDir],
      { cwd: runtimeDir, env: uvEnv },
    );
    if (venv.code !== 0) {
      throw new ClassifierSetupError("runtime_install_failed", `Could not create the local auto mode runtime: ${venv.stderr.trim()}`);
    }
    const install = await runCommand(
      options.spawnPiped,
      uvPath,
      [
        "pip",
        "install",
        "--python",
        pythonPath,
        "--no-deps",
        "--only-binary",
        ":all:",
        ...(options.runtime.extraIndexUrl ? ["--extra-index-url", options.runtime.extraIndexUrl] : []),
        ...options.runtime.packages,
      ],
      { cwd: runtimeDir, env: uvEnv },
    );
    if (install.code !== 0) {
      throw new ClassifierSetupError("runtime_install_failed", `Could not install the local auto mode dependencies: ${install.stderr.trim()}`);
    }
    // --no-deps installs only what the index lists, so make sure the list is complete.
    const check = await runCommand(
      options.spawnPiped,
      uvPath,
      ["pip", "check", "--python", pythonPath],
      { cwd: runtimeDir, env: uvEnv },
    );
    if (check.code !== 0) {
      throw new ClassifierSetupError("runtime_install_failed", `The local auto mode package list is incomplete: ${check.stderr.trim()}`);
    }
    await fs.access(pythonPath).catch(() => {
      throw new ClassifierSetupError("runtime_install_failed", "The local auto mode runtime is missing its Python.");
    });
    await fs.writeFile(path.join(runtimeDir, ".complete"), JSON.stringify({
      runtime: options.runtime.id,
      python: options.runtime.python,
      packages: options.runtime.packages,
    }));
    await Promise.all([
      fs.rm(downloadDir, { recursive: true, force: true }),
      fs.rm(extractDir, { recursive: true, force: true }),
      fs.rm(path.join(runtimeDir, "cache"), { recursive: true, force: true }),
    ]).catch(() => undefined);
  } catch (error) {
    await fs.rm(runtimeDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    clearInterval(timer);
  }
}

export async function prepareLocalAuto(options: PrepareLocalAutoOptions): Promise<PreparedLocalAuto> {
  const platform = await resolveClassifierPlatform(options.platformInfo);
  if (!platform) {
    throw new ClassifierSetupError("unsupported_platform", "No supported local GPU was found.");
  }
  const fetcher = options.fetch ?? (globalThis.fetch as Fetcher);
  const grant = await fetchClassifierGrant({
    root: options.root,
    apiKey: options.apiKey,
    platform,
    fetch: fetcher,
  });
  const baseDir = classifierBaseDir(options.homeDir, options.env);
  const directory = await ensureArtifact(grant, baseDir, {
    root: options.root,
    apiKey: options.apiKey,
    fetch: options.fetch ?? fetchOverHttp1,
    onProgress: options.onProgress ?? (() => undefined),
  });
  await removeOldVersions(baseDir, grant.version);
  let python: string | undefined;
  if (!options.env.ZRO_CLASSIFIER_PYTHON) {
    python = await ensureRuntime({
      runtime: grant.runtime,
      platform,
      baseDir,
      env: options.env,
      fetch: fetcher,
      spawnPiped: options.spawnPiped,
      onProgress: options.onProgress ?? (() => undefined),
    });
  }
  return { directory, ...(python ? { python } : {}) };
}
