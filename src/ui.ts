import { clearScreenDown, createInterface, emitKeypressEvents, moveCursor } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { ZroModel } from "./engine/constants.js";
import { TOOLS } from "./catalog.js";
import type { ToolId } from "./engine/types.js";

export interface Theme {
  accent(value: string): string;
  strong(value: string): string;
  muted(value: string): string;
  good(value: string): string;
}

export function theme(stdout: Writable, env: NodeJS.ProcessEnv): Theme {
  const enabled = isTty(stdout) && !("NO_COLOR" in env);
  const paint = (code: string, value: string) => enabled ? `\u001b[${code}m${value}\u001b[0m` : value;
  return {
    accent: (value) => paint("1", value),
    strong: (value) => paint("1", value),
    muted: (value) => paint("2", value),
    good: (value) => paint("38;5;78", value)
  };
}

export function banner(colors: Theme): string {
  return `${colors.strong("zro")}  ${colors.muted("your agent, your model, one command")}`;
}

export function helpText(colors: Theme): string {
  return `${banner(colors)}

${colors.strong("Open an agent")}
  zro claude                 Open Claude Code on the default model
  zro codex -m <model>       Pick a model for this session
  zro claude --alias haiku=glm-5.3-flash
                             Remap a Claude model alias (opus/sonnet/fable/haiku)
  zro oc -- --help           Use an alias and pass native arguments
  zro again                  Reopen the last tool and model

${colors.strong("Make it yours")}
  zro login                  Choose website or API key login
  zro login --manual         Enter an API key directly
  zro logout                 Remove the stored login
  zro status                 See connection, tools, and last session
  zro models                 Browse the model catalog
  zro install claude         Install a supported agent
  zro claude --install       Install if missing, then open
  zro update                 Upgrade zro itself
  zro install --upgrade      Same as zro update
  zro feedback               Send feedback to the Zro team
  zro claude --dry-run       Preview without launching

${colors.strong("Inference endpoint")}
  zro claude --inference-url https://gateway.example
                             Route inference, models, and MCP to a dedicated gateway
  zro status --inference-url https://gateway.example
                             Check auth and reachability against that gateway
  zro claude --e2ee          Encrypt prompts & completions end-to-end via local proxy
  zro proxy --port 8787      Run standalone localhost E2EE proxy for any OpenAI/Anthropic client
  ZRO_INFERENCE_URL          Default inference gateway root (flag wins)
  ZRO_E2EE=1                 Enable E2EE on every launch (flag wins)
  zro claude --no-web-search Launch without Zro's web search and fetch tools
  ZRO_WEB_SEARCH=0           Leave out Zro's web search and fetch tools on every launch
  ZRO_E2EE_ROOT_PUBKEY       Pinned base64url Ed25519 root pubkey for manifest verification
  ZRO_NO_UPDATE_CHECK=1      Never check for or offer new zro releases

${colors.strong("Tools")}
  ${TOOLS.map((tool) => tool.id).join("  ")}

For remote machines, use login --no-browser and open the displayed URL.
Credentials saved by earlier zro versions remain compatible.
`;
}

export function modelName(modelId: string, models: readonly ZroModel[]): string {
  return models.find((model) => model.id === modelId)?.displayName ?? modelId;
}

export async function chooseTool(stdin: Readable, stdout: Writable, colors: Theme): Promise<ToolId> {
  const choice = await choose({
    stdin,
    stdout,
    title: "What do you want to open?",
    options: TOOLS.map((tool) => ({ value: tool.id, label: tool.name, hint: tool.hint })),
    colors
  });
  return choice as ToolId;
}

export async function chooseConnectMethod(
  stdin: Readable,
  stdout: Writable,
  colors: Theme,
): Promise<"browser" | "manual"> {
  const choice = await choose({
    stdin,
    stdout,
    title: "How do you want to log in?",
    options: [
      { value: "browser", label: "Login with website", hint: "Recommended" },
      { value: "manual", label: "Login with API key", hint: "Paste an existing key" },
    ],
    action: "select",
    colors,
  });
  return choice as "browser" | "manual";
}

export async function chooseInstall(
  toolName: string,
  stdin: Readable,
  stdout: Writable,
  colors: Theme,
): Promise<"install" | "cancel"> {
  const choice = await choose({
    stdin,
    stdout,
    title: `${toolName} is not installed yet.`,
    options: [
      { value: "install", label: `Install ${toolName}`, hint: "Recommended" },
      { value: "cancel", label: "Not now", hint: "Exit without opening" },
    ],
    action: "continue",
    colors,
  });
  return choice as "install" | "cancel";
}

export async function chooseUpdate(
  currentVersion: string,
  latestVersion: string,
  stdin: Readable,
  stdout: Writable,
  colors: Theme,
): Promise<"update" | "later" | "skip"> {
  const choice = await choose({
    stdin,
    stdout,
    title: `zro ${latestVersion} is available (you have ${currentVersion}).`,
    options: [
      { value: "update", label: `Update to ${latestVersion}`, hint: "Recommended" },
      { value: "later", label: "Not now", hint: "Remind me tomorrow" },
      { value: "skip", label: "Skip this version", hint: "Wait for the next release" },
    ],
    action: "continue",
    colors,
  });
  return choice as "update" | "later" | "skip";
}

async function choose(options: {
  stdin: Readable;
  stdout: Writable;
  title: string;
  options: Array<{ value: string; label: string; hint: string }>;
  action?: string;
  colors: Theme;
}): Promise<string> {
  if (!isTty(options.stdin) || !isTty(options.stdout)) {
    throw new Error("Interactive selection needs a terminal. Run zro help for commands.");
  }

  const input = options.stdin as Readable & { isRaw?: boolean; setRawMode?: (mode: boolean) => void };
  const previousRawMode = input.isRaw;
  let selected = 0;
  let renderedLines = 0;
  input.setRawMode?.(true);
  input.resume();
  emitKeypressEvents(input);

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      input.off("keypress", onKeypress);
      if (typeof previousRawMode === "boolean") input.setRawMode?.(previousRawMode);
      input.pause();
    };
    const render = () => {
      if (renderedLines) {
        moveCursor(options.stdout, 0, -renderedLines);
        clearScreenDown(options.stdout);
      }
      options.stdout.write(`${options.colors.strong(options.title)}\n`);
      for (const [index, item] of options.options.entries()) {
        const marker = index === selected ? options.colors.accent("◆") : options.colors.muted("◇");
        const label = index === selected ? options.colors.strong(item.label) : item.label;
        options.stdout.write(`  ${marker} ${label}  ${options.colors.muted(item.hint)}\n`);
      }
      options.stdout.write(
        options.colors.muted(`  ↑↓ move · enter ${options.action ?? "open"} · q cancel`) + "\n",
      );
      renderedLines = options.options.length + 2;
    };
    function onKeypress(text: string, key: { ctrl?: boolean; name?: string }) {
      if ((key.ctrl && key.name === "c") || text === "q" || key.name === "escape") {
        options.stdout.write("\n");
        cleanup();
        reject(new Error("Cancelled."));
        return;
      }
      if (key.name === "up") selected = (selected - 1 + options.options.length) % options.options.length;
      else if (key.name === "down") selected = (selected + 1) % options.options.length;
      else if (/^[1-9]$/.test(text) && Number(text) <= options.options.length) {
        selected = Number(text) - 1;
      }
      else if (key.name === "return" || key.name === "enter") {
        options.stdout.write("\n");
        const value = options.options[selected].value;
        cleanup();
        resolve(value);
        return;
      } else return;
      render();
    }
    input.on("keypress", onKeypress);
    render();
  });
}

export function isTty(stream: Readable | Writable): boolean {
  return Boolean((stream as { isTTY?: boolean }).isTTY);
}

export function promptLine(prompt: string, stdin: Readable, stdout: Writable): Promise<string> {
  if (!isTty(stdin) || !isTty(stdout)) {
    throw new Error("No feedback message. Pass one as an argument, for example: zro feedback \"I love it\".");
  }
  const rl = createInterface({ input: stdin, output: stdout });
  rl.setPrompt(prompt);
  rl.prompt();
  return new Promise((resolve, reject) => {
    rl.once("line", (line) => {
      rl.close();
      resolve(line);
    });
    rl.once("close", () => reject(new Error("No feedback provided.")));
  });
}
