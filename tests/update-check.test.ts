import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  pruneUpdateState,
  readUpdateState,
  refreshUpdateState,
  releaseBuild,
  shouldOffer,
  updateCheckEnabled,
  updateStatePath,
  writeUpdateState,
} from "../src/update-check.js";
import type { CliRequest, RunIo } from "../src/types.js";

const NOW = new Date("2026-12-11T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

async function makeIo(fetch?: RunIo["fetch"], tty = false): Promise<RunIo> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "zro-update-check-"));
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean };
  const stdout = new PassThrough() as PassThrough & { isTTY?: boolean };
  if (tty) {
    stdin.isTTY = true;
    stdout.isTTY = true;
  }
  return { stdin, stdout, stderr: new PassThrough(), homeDir: home, cwd: home, env: {}, fetch };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("shouldOffer", () => {
  it.each([
    ["a newer release", { latestVersion: "0.6.0" }, "0.6.0"],
    ["the same release", { latestVersion: "0.5.0" }, undefined],
    ["an older release", { latestVersion: "0.4.0" }, undefined],
    ["no cached release", {}, undefined],
    ["a skipped release", { latestVersion: "0.6.0", skippedVersion: "0.6.0" }, undefined],
    ["a release newer than the skipped one", { latestVersion: "0.7.0", skippedVersion: "0.6.0" }, "0.7.0"],
    ["an active snooze", { latestVersion: "0.6.0", snoozedUntil: new Date(NOW.getTime() + HOUR).toISOString() }, undefined],
    ["an expired snooze", { latestVersion: "0.6.0", snoozedUntil: new Date(NOW.getTime() - HOUR).toISOString() }, "0.6.0"],
    ["a stable release over a prerelease", { latestVersion: "0.5.0" }, "0.5.0", "0.5.0-beta.3"],
  ])("handles %s", (_name, state, expected, current = "0.5.0") => {
    expect(shouldOffer(state, current, NOW)).toBe(expected);
  });
});

describe("pruneUpdateState", () => {
  const future = new Date(NOW.getTime() + HOUR).toISOString();
  const past = new Date(NOW.getTime() - HOUR).toISOString();

  it("drops a skip once the running version has caught up", () => {
    expect(pruneUpdateState({ latestVersion: "0.5.1", skippedVersion: "0.5.0" }, "0.5.1", NOW))
      .toEqual({ latestVersion: "0.5.1" });
    expect(pruneUpdateState({ skippedVersion: "0.5.1" }, "0.5.1", NOW)).toEqual({});
  });

  it("keeps a skip for a version newer than the running one", () => {
    expect(pruneUpdateState({ skippedVersion: "0.6.0" }, "0.5.1", NOW)).toEqual({ skippedVersion: "0.6.0" });
  });

  it("drops an expired snooze and keeps an active one", () => {
    expect(pruneUpdateState({ snoozedUntil: past }, "0.5.1", NOW)).toEqual({});
    expect(pruneUpdateState({ snoozedUntil: future }, "0.5.1", NOW)).toEqual({ snoozedUntil: future });
  });
});

describe("refreshUpdateState", () => {
  it("caches the latest release version", async () => {
    const io = await makeIo(async (input) => {
      expect(String(input)).toBe("https://updates.example/manifest.json");
      return Response.json({ version: "0.6.0", platforms: {} });
    });
    const env = { ZRO_UPDATE_BASE: "https://updates.example" };
    await writeUpdateState({ homeDir: io.homeDir, env }, { skippedVersion: "0.5.9" });

    await refreshUpdateState(io, env, NOW);

    expect(await readUpdateState({ homeDir: io.homeDir, env })).toEqual({
      skippedVersion: "0.5.9",
      lastCheckedAt: NOW.toISOString(),
      latestVersion: "0.6.0",
    });
  });

  it("checks at most once a day", async () => {
    let fetches = 0;
    const io = await makeIo(async () => {
      fetches += 1;
      return Response.json({ version: "0.6.0", platforms: {} });
    });
    const recent = new Date(NOW.getTime() - 23 * HOUR).toISOString();
    await writeUpdateState({ homeDir: io.homeDir }, { lastCheckedAt: recent, latestVersion: "0.5.1" });

    await refreshUpdateState(io, {}, NOW);
    expect(fetches).toBe(0);

    await refreshUpdateState(io, {}, new Date(NOW.getTime() + 2 * HOUR));
    expect(fetches).toBe(1);
  });

  it.each([
    ["a network error", async () => { throw new Error("offline"); }],
    ["an HTTP error", async () => new Response("nope", { status: 503 })],
    ["a malformed manifest", async () => Response.json({ nope: true })],
  ])("leaves the cache untouched on %s", async (_name, fetch) => {
    const io = await makeIo(fetch);
    await writeUpdateState({ homeDir: io.homeDir }, { latestVersion: "0.5.1" });

    await refreshUpdateState(io, {}, NOW);

    expect(await readUpdateState({ homeDir: io.homeDir })).toEqual({ latestVersion: "0.5.1" });
  });
});

describe("update state file", () => {
  it("sits next to preferences and tolerates corruption", async () => {
    const io = await makeIo();
    const filePath = updateStatePath({ homeDir: io.homeDir, env: {} });
    expect(filePath).toBe(path.join(io.homeDir, ".config", "zro", "update.json"));

    expect(await readUpdateState({ homeDir: io.homeDir })).toEqual({});
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, "{not json");
    expect(await readUpdateState({ homeDir: io.homeDir })).toEqual({});
  });
});

describe("updateCheckEnabled", () => {
  const launch: CliRequest = { command: "launch", tool: "claude", dryRun: false, output: "human", extraArgs: [] };

  it("is off for the npm build", async () => {
    expect(releaseBuild()).toBeUndefined();
    expect(updateCheckEnabled(launch, await makeIo(undefined, true), {})).toBe(false);
  });

  it("is on only for interactive launches of the release binary", async () => {
    vi.stubGlobal("__ZRO_VERSION__", "0.5.0");
    vi.stubGlobal("__ZRO_PLATFORM__", "linux-x64");
    const tty = await makeIo(undefined, true);

    expect(updateCheckEnabled(launch, tty, {})).toBe(true);
    expect(updateCheckEnabled({ command: "home", output: "human" }, tty, {})).toBe(true);
    expect(updateCheckEnabled({ command: "again", dryRun: false, output: "human" }, tty, {})).toBe(true);

    expect(updateCheckEnabled(launch, await makeIo(undefined, false), {})).toBe(false);
    expect(updateCheckEnabled({ ...launch, dryRun: true }, tty, {})).toBe(false);
    expect(updateCheckEnabled({ ...launch, output: "json" }, tty, {})).toBe(false);
    expect(updateCheckEnabled(launch, tty, { ZRO_NO_UPDATE_CHECK: "1" })).toBe(false);
    expect(updateCheckEnabled(launch, tty, { CI: "true" })).toBe(false);
    expect(updateCheckEnabled({ command: "status", output: "human" }, tty, {})).toBe(false);
    expect(updateCheckEnabled({ command: "install", upgrade: true }, tty, {})).toBe(false);
  });
});
