import type { ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { SpawnProcess, ToolId } from "./engine/types.js";

export type PipedSpawn = (
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string },
) => ChildProcess;

export type { SpawnOptions, SpawnProcess } from "./engine/types.js";

export type OutputMode = "human" | "json";

export type CliRequest =
  | { command: "home"; output: OutputMode }
  | { command: "help"; output: OutputMode }
  | { command: "version"; output: OutputMode }
  | {
      command: "login";
      apiKey?: string;
      method: "choose" | "browser" | "manual";
      openBrowser: boolean;
      output: OutputMode;
    }
  | { command: "logout"; output: OutputMode }
  | { command: "status"; output: OutputMode; inferenceUrl?: string }
  | { command: "models"; output: OutputMode; inferenceUrl?: string }
  | { command: "install"; tool?: string; upgrade: boolean; version?: string }
  | {
      command: "again";
      dryRun: boolean;
      output: OutputMode;
      aliases?: Record<string, string>;
      inferenceUrl?: string;
      e2ee?: boolean;
      e2eeRootPubkey?: string;
      localAuto?: boolean;
      noWebSearch?: boolean;
    }
  | {
      command: "proxy";
      host: string;
      port: number;
      output: OutputMode;
      inferenceUrl?: string;
      e2eeRootPubkey?: string;
    }
  | {
      command: "feedback";
      message?: string;
      output: OutputMode;
      inferenceUrl?: string;
    }
  | {
      command: "launch";
      tool: ToolId;
      model?: string;
      apiKey?: string;
      dryRun: boolean;
      install?: boolean;
      output: OutputMode;
      extraArgs: string[];
      aliases?: Record<string, string>;
      inferenceUrl?: string;
      e2ee?: boolean;
      e2eeRootPubkey?: string;
      localAuto?: boolean;
      noWebSearch?: boolean;
    };

export interface Preferences {
  lastTool?: ToolId;
  lastModel?: string;
  updatedAt?: string;
}

export interface RunIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  homeDir: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  spawn?: SpawnProcess;
  spawnPiped?: PipedSpawn;
  platform?: NodeJS.Platform;
  arch?: string;
  systemVersion?: string;
  version?: string;
  execPath?: string;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  openBrowser?: (url: string) => Promise<boolean>;
  sleep?: (milliseconds: number) => Promise<void>;
}
