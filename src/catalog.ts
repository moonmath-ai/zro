import type { ToolId } from "./engine/types.js";

export interface ToolDescriptor {
  id: ToolId;
  name: string;
  hint: string;
  aliases: readonly string[];
  executable: string;
  package?: string;
  installer?: {
    url: string;
    args?: readonly string[];
    binDir: string;
  };
}

export const TOOLS: readonly ToolDescriptor[] = [
  { id: "claude", name: "Claude Code", hint: "Anthropic's coding agent", aliases: ["c", "cc"], executable: "claude", package: "@anthropic-ai/claude-code@latest" },
  { id: "codex", name: "Codex CLI", hint: "OpenAI's terminal agent", aliases: ["cx"], executable: "codex", package: "@openai/codex@latest" },
  { id: "codex-app", name: "Codex App", hint: "OpenAI's desktop app", aliases: ["app"], executable: "codex", package: "@openai/codex@latest" },
  { id: "dsh", name: "DeepSeek Harness", hint: "DeepSeek's plugin-based agent harness", aliases: ["deepseek", "deepseek-harness"], executable: "dsh", package: "@deepseek-ai/dsh@latest" },
  { id: "kilo", name: "Kilo Code", hint: "Kilo's terminal coding agent", aliases: ["kc", "kilocode"], executable: "kilo", package: "@kilocode/cli@latest" },
  { id: "nanocode", name: "Nanocode", hint: "Rust coding agent built on the Codex and Claude harnesses", aliases: ["nc", "nanocodex"], executable: "nanocode", installer: { url: "https://nanocode.xyz/install", binDir: ".nanocode/bin" } },
  { id: "omp", name: "Oh My Pi", hint: "Power-user terminal coding agent", aliases: ["oh-my-pi", "ohmypi"], executable: "omp", installer: { url: "https://omp.sh/install", args: ["--binary"], binDir: ".local/bin" } },
  { id: "opencode", name: "OpenCode", hint: "Open source coding agent", aliases: ["oc"], executable: "opencode", package: "opencode-ai@latest" },
  { id: "opencode2", name: "OpenCode 2", hint: "OpenCode 2.0 client/server agent", aliases: ["oc2", "opencode-v2"], executable: "opencode2", installer: { url: "https://opencode.ai/v2/install", binDir: ".opencode/bin" } },
  { id: "grok", name: "Grok Build", hint: "xAI's coding agent", aliases: ["gr"], executable: "grok", installer: { url: "https://x.ai/cli/install.sh", binDir: ".local/bin" } },
  { id: "hermes", name: "Hermes", hint: "Nous Research's agent", aliases: ["h"], executable: "hermes", installer: { url: "https://hermes-agent.nousresearch.com/install.sh", args: ["--skip-setup"], binDir: ".local/bin" } },
  { id: "openclaw", name: "OpenClaw", hint: "Personal AI assistant", aliases: ["claw"], executable: "openclaw", package: "openclaw@latest" },
  { id: "pi", name: "Pi", hint: "Minimal coding agent", aliases: [], executable: "pi", package: "@earendil-works/pi-coding-agent@latest" },
  { id: "prime", name: "Prime Agent", hint: "Prime Intellect's self-improving RLM agent", aliases: ["pa", "prime-agent"], executable: "prime-agent", installer: { url: "https://app.primeintellect.ai/prime-agent/install.sh", binDir: ".local/bin" } }
] as const;

const TOOL_LOOKUP = new Map<string, ToolId>();
for (const tool of TOOLS) {
  TOOL_LOOKUP.set(tool.id, tool.id);
  for (const alias of tool.aliases) TOOL_LOOKUP.set(alias, tool.id);
}

export function resolveTool(value: string): ToolId | undefined {
  return TOOL_LOOKUP.get(value.toLowerCase());
}

export function describeTool(id: ToolId): ToolDescriptor {
  return TOOLS.find((tool) => tool.id === id)!;
}
