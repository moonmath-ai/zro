import type { Readable, Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { SUPPORTED_TOOLS } from "./constants.js";
import type { ZroModel } from "./constants.js";

export type ToolId = (typeof SUPPORTED_TOOLS)[number];
export type ApiKeySource = "flag" | "env" | "stored";

export interface LaunchContext {
  apiKey: string;
  apiKeySource: ApiKeySource;
  inferenceRoot: string;
  inferenceBaseUrl: string;
  /** null when the launch opted out of Zro's web tools (`--no-web-search`). */
  mcpUrl: string | null;
  /** Inference goes through this launch's local E2EE proxy. */
  e2ee?: boolean;
  localJudge?: boolean;
  env: NodeJS.ProcessEnv;
  model: string;
  models: readonly ZroModel[];
  extraArgs: string[];
  modelAliases?: Record<string, string>;
  homeDir: string;
  cwd: string;
  tempDir: string;
  platform: NodeJS.Platform;
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
}

export interface LaunchFile {
  path: string;
  contents: string | Uint8Array;
  persistent?: boolean;
}

export interface LaunchPlan {
  tool: ToolId;
  label: string;
  model: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  files?: LaunchFile[];
  message?: string;
}

export interface ToolModule {
  id: ToolId;
  label: string;
  launch(ctx: LaunchContext): Promise<LaunchPlan>;
}

export interface SpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: "inherit";
  windowsVerbatimArguments?: boolean;
}

export type SpawnProcess = (
  command: string,
  args: string[],
  options: SpawnOptions
) => ChildProcess;
