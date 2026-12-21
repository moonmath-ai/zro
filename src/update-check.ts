import fs from "node:fs/promises";
import path from "node:path";
import { preferenceFilePath } from "./preferences.js";
import { applySelfUpdate, compareVersions, fetchReleaseManifest } from "./selfupdate.js";
import type { CliRequest, RunIo } from "./types.js";
import { chooseUpdate, isTty, type Theme } from "./ui.js";

declare const __ZRO_VERSION__: string | undefined;
declare const __ZRO_PLATFORM__: string | undefined;

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface ReleaseBuild {
  version: string;
  platform?: string;
}

export interface UpdateState {
  lastCheckedAt?: string;
  latestVersion?: string;
  skippedVersion?: string;
  snoozedUntil?: string;
}

// The single-executable build inlines these globals; the npm build leaves them undefined.
export function releaseBuild(): ReleaseBuild | undefined {
  if (typeof __ZRO_VERSION__ !== "string") return undefined;
  return {
    version: __ZRO_VERSION__,
    platform: typeof __ZRO_PLATFORM__ === "string" ? __ZRO_PLATFORM__ : undefined,
  };
}

interface StateOptions {
  homeDir: string;
  env?: NodeJS.ProcessEnv;
}

export function updateStatePath(options: StateOptions): string {
  return path.join(path.dirname(preferenceFilePath(options)), "update.json");
}

export async function readUpdateState(options: StateOptions): Promise<UpdateState> {
  try {
    const parsed = JSON.parse(await fs.readFile(updateStatePath(options), "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as UpdateState : {};
  } catch {
    return {};
  }
}

export async function writeUpdateState(options: StateOptions, state: UpdateState): Promise<void> {
  const filePath = updateStatePath(options);
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await fs.writeFile(filePath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

// The background check and the prompt both write update.json while the prompt waits on the
// user, so every write re-reads the file and changes only its own fields.
async function changeUpdateState(
  options: StateOptions,
  change: (state: UpdateState) => UpdateState,
): Promise<void> {
  await writeUpdateState(options, change(await readUpdateState(options)));
}

export function updateCheckEnabled(
  request: CliRequest,
  io: RunIo,
  env: NodeJS.ProcessEnv,
): boolean {
  const build = releaseBuild();
  if (!build?.platform) return false;
  if (request.command !== "home" && request.command !== "launch" && request.command !== "again") {
    return false;
  }
  if (request.output !== "human") return false;
  if (request.command !== "home" && request.dryRun) return false;
  if (env.ZRO_NO_UPDATE_CHECK === "1" || env.CI) return false;
  return isTty(io.stdin) && isTty(io.stdout);
}

export function shouldOffer(state: UpdateState, currentVersion: string, now: Date): string | undefined {
  const latest = state.latestVersion;
  if (!latest || compareVersions(latest, currentVersion) <= 0) return undefined;
  if (state.skippedVersion === latest) return undefined;
  if (state.snoozedUntil && Date.parse(state.snoozedUntil) > now.getTime()) return undefined;
  return latest;
}

// Drops a skip the user has caught up with and a snooze that has run out, so neither
// lingers in update.json after an update.
export function pruneUpdateState(state: UpdateState, currentVersion: string, now: Date): UpdateState {
  const { skippedVersion, snoozedUntil, ...rest } = state;
  return {
    ...rest,
    ...(skippedVersion && compareVersions(skippedVersion, currentVersion) > 0 ? { skippedVersion } : {}),
    ...(snoozedUntil && Date.parse(snoozedUntil) > now.getTime() ? { snoozedUntil } : {}),
  };
}

function checkIsDue(state: UpdateState, now: Date): boolean {
  if (!state.lastCheckedAt) return true;
  const last = Date.parse(state.lastCheckedAt);
  return Number.isNaN(last) || now.getTime() - last >= UPDATE_CHECK_INTERVAL_MS;
}

// Resolves once the cache is refreshed; callers do not await it, so a slow or failed
// check never delays the launch.
export async function refreshUpdateState(io: RunIo, env: NodeJS.ProcessEnv, now: Date): Promise<void> {
  const options = { homeDir: io.homeDir, env };
  try {
    if (!checkIsDue(await readUpdateState(options), now)) return;
    const manifest = await fetchReleaseManifest({ ...io, env }, 5_000);
    await changeUpdateState(options, (state) => ({
      ...state,
      lastCheckedAt: now.toISOString(),
      latestVersion: manifest.version,
    }));
  } catch {
    // Background check: offline, rate-limited, or unwritable config all just mean no prompt.
  }
}

export type UpdateOutcome = "continue" | "updated";

export async function offerUpdate(
  io: RunIo,
  env: NodeJS.ProcessEnv,
  colors: Theme,
  now: Date,
): Promise<UpdateOutcome> {
  const build = releaseBuild();
  if (!build?.platform) return "continue";
  const options = { homeDir: io.homeDir, env };
  const stored = await readUpdateState(options);
  const state = pruneUpdateState(stored, build.version, now);
  if (state.skippedVersion !== stored.skippedVersion || state.snoozedUntil !== stored.snoozedUntil) {
    await changeUpdateState(options, (fresh) => pruneUpdateState(fresh, build.version, now)).catch(() => {});
  }
  const latest = shouldOffer(state, build.version, now);
  if (!latest) return "continue";

  let choice: "update" | "later" | "skip";
  try {
    choice = await chooseUpdate(build.version, latest, io.stdin, io.stdout, colors);
  } catch {
    choice = "later";
  }

  if (choice === "update") {
    const result = await applySelfUpdate(
      { currentVersion: build.version, platform: build.platform, execPath: io.execPath ?? process.execPath },
      { ...io, env },
    );
    if (result.updatedTo) return "updated";
    io.stderr.write(`Continuing with zro ${build.version}.\n`);
    return "continue";
  }

  const choiceFields: UpdateState = choice === "skip"
    ? { skippedVersion: latest }
    : { snoozedUntil: new Date(now.getTime() + UPDATE_CHECK_INTERVAL_MS).toISOString() };
  try {
    await changeUpdateState(options, (fresh) => ({ ...fresh, ...choiceFields }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr.write(`Could not remember the update choice: ${message}\n`);
  }
  return "continue";
}
