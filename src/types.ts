import type { Readable, Writable } from "node:stream";
import type { SpawnProcess, ToolId } from "./engine/types.js";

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
  | { command: "status"; output: OutputMode; inferenceUrl?: string; noAuth?: boolean }
  | { command: "models"; output: OutputMode; inferenceUrl?: string; noAuth?: boolean }
  | { command: "install"; tool?: string; upgrade: boolean; version?: string }
  | {
      command: "again";
      dryRun: boolean;
      output: OutputMode;
      queue?: string;
      aliases?: Record<string, string>;
      inferenceUrl?: string;
      noAuth?: boolean;
      e2ee?: boolean;
      e2eeRootPubkey?: string;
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
      noAuth?: boolean;
    }
  | {
      command: "launch";
      tool: ToolId;
      model?: string;
      queue?: string;
      apiKey?: string;
      dryRun: boolean;
      install?: boolean;
      output: OutputMode;
      extraArgs: string[];
      aliases?: Record<string, string>;
      inferenceUrl?: string;
      noAuth?: boolean;
      e2ee?: boolean;
      e2eeRootPubkey?: string;
    };

export interface Preferences {
  lastTool?: ToolId;
  lastModel?: string;
  lastQueue?: string;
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
  platform?: NodeJS.Platform;
  version?: string;
  execPath?: string;
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  openBrowser?: (url: string) => Promise<boolean>;
  sleep?: (milliseconds: number) => Promise<void>;
}
