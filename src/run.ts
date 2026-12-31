import { spawn as nodeSpawn } from "node:child_process";
import {
  constants as cryptoConstants,
  generateKeyPairSync,
  privateDecrypt,
} from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZRO_ENV_KEY, type ZroModel } from "./engine/constants.js";
import {
  credentialFilePath,
  deleteStoredApiKey,
  maskKey,
  promptHidden,
  readStoredApiKey,
  resolveApiKey,
  writeStoredApiKey
} from "./engine/key.js";
import { CLAUDE_MODEL_ALIAS_SLOTS, claudeConfigDir, claudeTool } from "./engine/tools/claude.js";
import {
  codexAppCredentialFilePath,
  codexAppTool,
  codexTool,
} from "./engine/tools/codex.js";
import { dshTool } from "./engine/tools/dsh.js";
import { grokTool } from "./engine/tools/grok.js";
import { hermesTool } from "./engine/tools/hermes.js";
import { kiloTool } from "./engine/tools/kilo.js";
import { nanocodeTool } from "./engine/tools/nanocode.js";
import { ompTool } from "./engine/tools/omp.js";
import { openClawTool } from "./engine/tools/openclaw.js";
import { opencodeTool } from "./engine/tools/opencode.js";
import { opencode2Tool } from "./engine/tools/opencode2.js";
import { piTool } from "./engine/tools/pi.js";
import { primeTool } from "./engine/tools/prime.js";
import type { LaunchPlan, SpawnProcess, ToolId, ToolModule } from "./engine/types.js";
import { parseArgs } from "./args.js";
import {
  fetchAndVerifyManifest,
  resolveE2eeRootPubkey,
  selectActiveKey,
  supportedE2eeModels,
} from "./e2ee.js";
import { startE2eeProxy, type RunningE2eeProxy } from "./e2ee-proxy.js";
import {
  loadClassifierManifest,
  startLocalClassifier,
  type LocalClassifier,
} from "./classifier.js";
import { ClassifierSetupError, prepareLocalAuto } from "./classifier-setup.js";
import { startJudgeProxy, type RunningJudgeProxy } from "./judge-proxy.js";
import {
  isCustomInferenceRoot,
  resolveControlPlaneRoot,
  resolveInference,
  resolveMcpUrl,
  type ResolvedInference,
} from "./endpoints.js";
import { describeTool } from "./catalog.js";
import { commandExists, ensureHarnessInstalled, install } from "./install.js";
import { readPreferences, writePreferences } from "./preferences.js";
import {
  CatalogAuthenticationError,
  invalidateModelCatalog,
  invalidatePublicModelCatalog,
  loadModelCatalog,
  type CatalogSource,
  type LoadedModelCatalog,
} from "./model-catalog.js";
import type { CliRequest, RunIo } from "./types.js";
import { spawnCommand } from "./process.js";
import { banner, chooseConnectMethod, chooseInstall, chooseTool, helpText, isTty, modelName, promptLine, theme } from "./ui.js";
import { readInstalledPackageVersion } from "./version.js";

const tools: Record<ToolId, ToolModule> = {
  claude: claudeTool,
  codex: codexTool,
  "codex-app": codexAppTool,
  dsh: dshTool,
  grok: grokTool,
  hermes: hermesTool,
  kilo: kiloTool,
  nanocode: nanocodeTool,
  omp: ompTool,
  openclaw: openClawTool,
  opencode: opencodeTool,
  opencode2: opencode2Tool,
  pi: piTool,
  prime: primeTool
};

declare const __ZRO_VERSION__: string | undefined;

// The single-executable build replaces __ZRO_VERSION__. The npm build reads package.json.
const PACKAGE_VERSION = typeof __ZRO_VERSION__ === "string" ? __ZRO_VERSION__ : readInstalledPackageVersion();

export async function run(argv: string[], io: RunIo = defaultIo()): Promise<number> {
  let request: CliRequest;
  try {
    request = parseArgs(argv);
  } catch (error) {
    io.stderr.write(`${messageOf(error)}\n`);
    return 1;
  }

  const env = io.env ?? process.env;
  const colors = theme(io.stdout, env);

  if (request.command === "help") {
    io.stdout.write(helpText(colors));
    return 0;
  }
  if (request.command === "version") {
    io.stdout.write(request.output === "json"
      ? `${JSON.stringify({ version: io.version ?? PACKAGE_VERSION })}\n`
      : `${io.version ?? PACKAGE_VERSION}\n`);
    return 0;
  }
  if (request.command === "install") return install(request, io, env);
  if (request.command === "login") return login(request, io, env, colors);
  if (request.command === "logout") return logout(request.output, io, env);
  if (request.command === "status") return status(request, io, env, colors);
  if (request.command === "models") return models(request, io, env, colors);
  if (request.command === "proxy") return proxyCommand(request, io, env, colors);
  if (request.command === "feedback") return feedback(request, io, env, colors);

  if (request.command === "home") {
    if (!isTty(io.stdin) || !isTty(io.stdout)) {
      io.stdout.write(helpText(colors));
      return 0;
    }
    io.stdout.write(`${banner(colors)}\n\n`);
    try {
      const tool = await chooseTool(io.stdin, io.stdout, colors);
      request = {
        command: "launch",
        tool,
        dryRun: false,
        output: "human",
        extraArgs: []
      };
    } catch (error) {
      if (messageOf(error) !== "Cancelled.") io.stderr.write(`${messageOf(error)}\n`);
      return messageOf(error) === "Cancelled." ? 0 : 1;
    }
  }

  if (request.command === "again") {
    const preferences = await readPreferences({ homeDir: io.homeDir, env });
    if (!preferences.lastTool || !preferences.lastModel) {
      io.stderr.write("Nothing to reopen yet. Start with: zro claude\n");
      return 1;
    }
    request = {
      command: "launch",
      tool: preferences.lastTool,
      model: preferences.lastModel,
      dryRun: request.dryRun,
      output: request.output,
      extraArgs: [],
      aliases: request.aliases,
      inferenceUrl: request.inferenceUrl,
      ...(request.e2ee ? { e2ee: true } : {}),
      ...(request.e2eeRootPubkey !== undefined ? { e2eeRootPubkey: request.e2eeRootPubkey } : {}),
      ...(request.noWebSearch ? { noWebSearch: true } : {}),
      ...(request.localAuto ? { localAuto: true } : {}),
    };
  }

  return launch(request, io, env, colors);
}

async function launch(
  request: Extract<CliRequest, { command: "launch" }>,
  io: RunIo,
  env: NodeJS.ProcessEnv,
  colors: ReturnType<typeof theme>
): Promise<number> {
  if (request.localAuto && request.tool !== "claude") {
    io.stderr.write("--local-auto is only supported for claude.\n");
    return 1;
  }
  if (request.localAuto && (request.e2ee === true || env.ZRO_E2EE === "1")) {
    io.stderr.write("--local-auto cannot be combined with --e2ee.\n");
    return 1;
  }
  let inference: ReturnType<typeof resolveInference>;
  let mcpUrl: string | null;
  try {
    inference = resolveInference(env, request.inferenceUrl);
    mcpUrl = request.noWebSearch === true || env.ZRO_WEB_SEARCH === "0" ? null : resolveMcpUrl(env, inference);
  } catch (error) {
    io.stderr.write(`${messageOf(error)}\n`);
    return 1;
  }

  let key;
  try {
    key = await resolveApiKey({ flagValue: request.apiKey, env, homeDir: io.homeDir });
  } catch {
    if (!isTty(io.stdin) || !isTty(io.stdout)) {
      io.stderr.write("Not logged in. Run zro login or set ZRO_API_KEY.\n");
      return 1;
    }
    const connected = await connectInteractively(io, env, colors);
    if (typeof connected === "number") return connected;
    key = connected;
  }

  if (request.apiKey) {
    io.stderr.write(`Note: --api-key can land in shell history. Prefer zro login or ${ZRO_ENV_KEY}.\n`);
  }

  let catalog: LoadedModelCatalog;
  try {
    catalog = await loadModelCatalog({
      apiKey: key.apiKey,
      inferenceRoot: inference.root,
      env,
      homeDir: io.homeDir,
      fetch: io.fetch,
      cacheRemote: !request.dryRun,
    });
  } catch (error) {
    if (error instanceof CatalogAuthenticationError) {
      io.stderr.write(
        `Authentication failed: ${error.message} Run zro login --manual with a valid API key. Agent was not started.\n`,
      );
      return 1;
    }
    io.stderr.write(`${messageOf(error)} Agent was not started.\n`);
    return 1;
  }

  const model = request.model ?? catalog.default;
  if (!catalog.models.some((candidate) => candidate.id === model)) {
    io.stderr.write(unknownModelMessage(model, catalog.source));
    return 1;
  }

  const tool = describeTool(request.tool);
  if (
    !request.dryRun &&
    !await commandExists(tool.executable, env) &&
    (request.install || (isTty(io.stdin) && isTty(io.stdout)))
  ) {
    if (!request.install) {
      let choice: "install" | "cancel";
      try {
        choice = await chooseInstall(tool.name, io.stdin, io.stdout, colors);
      } catch (error) {
        if (messageOf(error) !== "Cancelled.") io.stderr.write(`${messageOf(error)}\n`);
        return messageOf(error) === "Cancelled." ? 0 : 1;
      }
      if (choice === "cancel") return 0;
    }
    const ready = await ensureHarnessInstalled(request.tool, io, env);
    if (!ready) return 1;
  }

  let modelAliases: Record<string, string> | undefined;
  for (const [slot, modelId] of Object.entries(request.aliases ?? {})) {
    if (request.tool !== "claude") {
      io.stderr.write("--alias is only supported for the claude tool.\n");
      return 1;
    }
    if (!(CLAUDE_MODEL_ALIAS_SLOTS as readonly string[]).includes(slot)) {
      const slots = CLAUDE_MODEL_ALIAS_SLOTS.map((name) => name.toLowerCase()).join(", ");
      io.stderr.write(`Unknown alias slot "${slot.toLowerCase()}". Choose: ${slots}.\n`);
      return 1;
    }
    if (modelId && !catalog.models.some((candidate) => candidate.id === modelId)) {
      io.stderr.write(`Unknown model "${modelId}" for alias ${slot.toLowerCase()}. ${unknownModelMessage(modelId, catalog.source).trim()}\n`);
      return 1;
    }
    modelAliases ??= {};
    modelAliases[slot] = modelId;
  }

  const e2eeEnabled = request.e2ee === true || env.ZRO_E2EE === "1";
  let e2eeRootPubkey: string | undefined;
  let e2eePreviewInfo: { kid: string; upstream: string } | undefined;
  let launchModels = catalog.models;
  if (e2eeEnabled && request.tool === "codex-app") {
    // The desktop app outlives this process, so it would keep a dead local proxy URL.
    io.stderr.write("--e2ee is not supported for codex-app. Run `zro proxy` and point the app at it instead.\n");
    return 1;
  }
  if (e2eeEnabled) {
    try {
      e2eeRootPubkey = resolveE2eeRootPubkey(request.e2eeRootPubkey, env);
      const manifest = await fetchAndVerifyManifest(inference.root, e2eeRootPubkey, io.fetch);
      const activeKey = selectActiveKey(manifest);
      const supported = supportedE2eeModels(manifest);
      if (supported.size > 0) {
        const targets = [model, ...Object.values(modelAliases ?? {}).filter(Boolean)];
        for (const target of targets) {
          const normalized = target.replace(/^zro\//, "");
          if (!supported.has(normalized)) {
            io.stderr.write(
              `Model "${target}" does not support --e2ee (supported: ${Array.from(supported).join(", ")}). Agent was not started.\n`,
            );
            return 1;
          }
        }
        // Offer only encryptable models, so Claude's auto-filled tier aliases and in-agent model
        // switches can't pick one the gateway rejects.
        launchModels = catalog.models.filter((m) => supported.has(m.id.replace(/^zro\//, "")));
      }
      e2eePreviewInfo = { kid: activeKey.kid, upstream: inference.root };
    } catch (error) {
      io.stderr.write(`E2EE initialization failed: ${messageOf(error)} Agent was not started.\n`);
      return 1;
    }
  }

  const tempRoot = path.join(env.XDG_CACHE_HOME || path.join(io.homeDir, ".cache"), "zro", "sessions");
  const tempDir = path.join(tempRoot, `session-${process.pid}-${Date.now()}`);

  if (request.dryRun) {
    // A custom gateway keeps local auto mode off, so its preview is the normal one.
    const localAuto = request.localAuto === true && !isCustomInferenceRoot(inference.root, env);
    const dryInference = e2eeEnabled || localAuto
      ? { root: "http://127.0.0.1:0", baseUrl: "http://127.0.0.1:0/v1" }
      : inference;
    let plan: LaunchPlan;
    try {
      plan = await tools[request.tool].launch({
        apiKey: key.apiKey,
        apiKeySource: key.source,
        inferenceRoot: dryInference.root,
        inferenceBaseUrl: dryInference.baseUrl,
        mcpUrl,
        ...(e2eeEnabled ? { e2ee: true } : {}),
        ...(localAuto ? { localAuto: true } : {}),
        env,
        model,
        models: launchModels,
        extraArgs: request.extraArgs,
        modelAliases,
        homeDir: io.homeDir,
        cwd: io.cwd,
        tempDir,
        platform: io.platform ?? process.platform,
        stdin: io.stdin,
        stdout: io.stdout,
        stderr: io.stderr
      });
    } catch (error) {
      io.stderr.write(`${messageOf(error)}\n`);
      await fs.rm(tempDir, { recursive: true, force: true });
      return 1;
    }
    printPreview(plan, request.output, io, key.apiKey, colors, catalog.models, e2eePreviewInfo, mcpUrl === null);
    await fs.rm(tempDir, { recursive: true, force: true });
    return 0;
  }

  if (!await verifyApiKey(key.apiKey, io, env, inference.root)) {
    return 1;
  }

  let e2eeProxy: RunningE2eeProxy | undefined;
  let localAutoProxy: RunningJudgeProxy | undefined;
  let classifier: LocalClassifier | undefined;
  try {
    if (e2eeEnabled && e2eeRootPubkey) {
      try {
        e2eeProxy = await startE2eeProxy({
          upstream: inference.root,
          rootPubkey: e2eeRootPubkey,
          fetch: io.fetch,
        });
      } catch (error) {
        io.stderr.write(`E2EE proxy failed to start: ${messageOf(error)} Agent was not started.\n`);
        return 1;
      }
    }

    if (request.localAuto) {
      try {
        // A custom gateway has its own keys; the paid-plan check would send this one to Zro.
        if (isCustomInferenceRoot(inference.root, env)) {
          throw new ClassifierSetupError("custom_gateway");
        }
        const prepared = await prepareLocalAuto({
          root: resolveControlPlaneRoot(env),
          apiKey: key.apiKey,
          platformInfo: {
            platform: io.platform ?? process.platform,
            arch: io.arch ?? process.arch,
            systemVersion: io.systemVersion,
            env,
          },
          env,
          homeDir: io.homeDir,
          fetch: io.fetch,
          spawnPiped: io.spawnPiped,
          onProgress: (line) => io.stderr.write(`${line}\n`),
        });
        const manifest = await loadClassifierManifest(prepared.directory);
        const classifierEnv = prepared.python
          ? { ...env, ZRO_CLASSIFIER_PYTHON: prepared.python }
          : env;
        classifier = await startLocalClassifier({
          directory: prepared.directory,
          manifest,
          env: classifierEnv,
          platform: io.platform ?? process.platform,
          spawnPiped: io.spawnPiped,
          debug: env.ZRO_CLASSIFIER_DEBUG === "1"
            ? (line) => io.stderr.write(`${line}\n`)
            : undefined,
        });
        const slowStart = setTimeout(() => {
          io.stderr.write("Local auto mode: loading the model (the first run can take a minute)...\n");
        }, 3_000);
        try {
          await classifier.waitReady();
        } finally {
          clearTimeout(slowStart);
        }
        localAutoProxy = await startJudgeProxy({
          upstream: inference.root,
          classifier,
          fetch: io.fetch,
        });
      } catch (error) {
        await classifier?.close().catch(() => undefined);
        classifier = undefined;
        localAutoProxy = undefined;
        if (error instanceof ClassifierSetupError && error.code === "paid_plan_required") {
          io.stderr.write("Local auto mode is available on paid plans. The gateway judges tool calls.\n");
        } else if (error instanceof ClassifierSetupError && error.code === "custom_gateway") {
          io.stderr.write("Local auto mode is not available with a custom inference URL. That gateway judges tool calls.\n");
        } else {
          io.stderr.write(`Local auto mode unavailable: ${messageOf(error).replace(/\.$/, "")}. The gateway judges tool calls.\n`);
        }
      }
    }

    const activeInference = localAutoProxy
      ? { root: localAutoProxy.root, baseUrl: localAutoProxy.baseUrl }
      : e2eeProxy
        ? { root: e2eeProxy.root, baseUrl: e2eeProxy.baseUrl }
        : inference;

    let plan: LaunchPlan;
    try {
      plan = await tools[request.tool].launch({
        apiKey: key.apiKey,
        apiKeySource: key.source,
        inferenceRoot: activeInference.root,
        inferenceBaseUrl: activeInference.baseUrl,
        mcpUrl,
        ...(e2eeEnabled ? { e2ee: true } : {}),
        ...(localAutoProxy ? { localAuto: true } : {}),
        env,
        model,
        models: launchModels,
        extraArgs: request.extraArgs,
        modelAliases,
        homeDir: io.homeDir,
        cwd: io.cwd,
        tempDir,
        platform: io.platform ?? process.platform,
        stdin: io.stdin,
        stdout: io.stdout,
        stderr: io.stderr
      });
    } catch (error) {
      io.stderr.write(`${messageOf(error)}\n`);
      return 1;
    }

    try {
      await writePreferences(
        { homeDir: io.homeDir, env },
        { lastTool: request.tool, lastModel: model, updatedAt: new Date().toISOString() }
      );
    } catch (error) {
      if (request.output === "human") {
        io.stderr.write(`Could not remember this session: ${messageOf(error)}\n`);
      }
    }
    if (request.output === "human" && isTty(io.stdout)) {
      const e2eeBadge = e2eeProxy ? `  ${colors.good(`E2EE (${e2eeProxy.kid})`)}` : "";
      const judgeBadge = localAutoProxy && classifier
        ? `  ${colors.good(`Local auto mode (${classifier.backend})`)}`
        : "";
      io.stdout.write(
        `${colors.accent("◆")} ${colors.strong(describeTool(request.tool).name)}  ` +
        `${colors.muted(`${modelName(model, catalog.models)} · ${model}`)}${e2eeBadge}${judgeBadge}\n` +
        `${colors.muted(`  ${compactPath(io.cwd, io.homeDir)}`)}\n\n`
      );
    }

    try {
      await writeLaunchFiles(plan);
      return await spawnPlan(plan, io, env);
    } catch (error) {
      io.stderr.write(`Could not open ${plan.label}: ${messageOf(error)}\n`);
      return 1;
    }
  } finally {
    await localAutoProxy?.close().catch(() => {});
    await classifier?.close().catch(() => {});
    await e2eeProxy?.close().catch(() => {});
    await removeSessionDir(tempDir, io);
  }
}

// Windows keeps files locked briefly after a child exits (antivirus, plugin clones), so a
// single rm can fail with EBUSY/EPERM even though the session is over. Retry, then warn rather
// than crash after the session.
async function removeSessionDir(tempDir: string, io: RunIo): Promise<void> {
  for (const delayMs of [0, 250, 1000, 3000]) {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
      return;
    } catch {
      // Retry.
    }
  }
  io.stderr.write(`Could not remove ${tempDir}; it may hold session files, so delete it manually.\n`);
}

async function verifyApiKey(
  apiKey: string,
  io: RunIo,
  env: NodeJS.ProcessEnv,
  inferenceRoot: string,
): Promise<boolean> {
  const fetcher = io.fetch ?? globalThis.fetch;
  const validationUrl = `${inferenceRoot}/v1/models`;

  let response: Response;
  try {
    response = await fetcher(validationUrl, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    io.stderr.write(
      `Could not verify Zro authentication at ${inferenceRoot}: ${messageOf(error)}. Agent was not started.\n`,
    );
    return false;
  }

  const status = response.status;
  try {
    await response.body?.cancel();
  } catch {
    // The status is sufficient for this preflight; the response body is intentionally ignored.
  }

  if (response.ok) return true;

  if (status === 401 || status === 403) {
    const customInference = isCustomInferenceRoot(inferenceRoot, env);
    await (customInference
      ? invalidatePublicModelCatalog({ env, homeDir: io.homeDir })
      : invalidateModelCatalog({ env, homeDir: io.homeDir })
    ).catch(() => {});
    const target = customInference ? inferenceRoot : "Zro";
    io.stderr.write(
      `Authentication failed: ${target} rejected the API key (HTTP ${status}). ` +
      `Run zro login --manual with a valid API key. Agent was not started.\n`,
    );
    return false;
  }

  io.stderr.write(
    `Could not verify Zro authentication: HTTP ${status} from ${validationUrl}. ` +
    "Agent was not started.\n",
  );
  return false;
}

async function connectInteractively(
  io: RunIo,
  env: NodeJS.ProcessEnv,
  colors: ReturnType<typeof theme>,
): Promise<Awaited<ReturnType<typeof resolveApiKey>> | number> {
  io.stdout.write(`${colors.strong("Connect once to keep going.")}\n\n`);
  const loggedIn = await login(
    {
      command: "login",
      method: "choose",
      openBrowser: true,
      output: "human",
    },
    io,
    env,
    colors,
    false,
  );
  if (loggedIn !== 0) return loggedIn;
  try {
    return await resolveApiKey({ env, homeDir: io.homeDir });
  } catch (error) {
    io.stderr.write(`${messageOf(error)}\n`);
    return 1;
  }
}

async function login(
  request: Extract<CliRequest, { command: "login" }>,
  io: RunIo,
  env: NodeJS.ProcessEnv,
  colors: ReturnType<typeof theme>,
  showBanner = true,
): Promise<number> {
  let method = request.method;
  let showWebsiteBanner = showBanner;

  if (method === "choose") {
    if (request.output === "human" && isTty(io.stdin) && isTty(io.stdout)) {
      if (showBanner) io.stdout.write(`${banner(colors)}\n\n`);
      try {
        method = await chooseConnectMethod(io.stdin, io.stdout, colors);
      } catch (error) {
        if (messageOf(error) !== "Cancelled.") io.stderr.write(`${messageOf(error)}\n`);
        return messageOf(error) === "Cancelled." ? 0 : 1;
      }
      showWebsiteBanner = false;
    } else {
      method = "browser";
    }
  }

  if (method === "browser") {
    return loginWithWebsite(request, io, env, colors, showWebsiteBanner);
  }
  return loginWithApiKey(request.apiKey, request.output, io, env);
}

async function loginWithApiKey(
  apiKeyFlag: string | undefined,
  output: "human" | "json",
  io: RunIo,
  env: NodeJS.ProcessEnv
): Promise<number> {
  let apiKey = apiKeyFlag ?? env[ZRO_ENV_KEY];
  if (!apiKey) {
    try {
      apiKey = await promptHidden("API key  ", io.stdin, io.stdout);
    } catch (error) {
      io.stderr.write(`${messageOf(error)}\n`);
      return 1;
    }
  }
  const trimmed = apiKey.trim();
  if (!trimmed) {
    io.stderr.write("No API key entered.\n");
    return 1;
  }
  const filePath = await writeStoredApiKey({ apiKey: trimmed, homeDir: io.homeDir, env });
  if (apiKeyFlag) io.stderr.write("Note: --api-key can land in shell history. Interactive login is safer.\n");
  io.stdout.write(output === "json"
    ? `${JSON.stringify({ connected: true, source: "stored", path: filePath })}\n`
    : `Logged in. Your key is stored securely.\nTry: zro claude\n`);
  return 0;
}

type DeviceLoginStart = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
};

async function loginWithWebsite(
  request: Extract<CliRequest, { command: "login" }>,
  io: RunIo,
  env: NodeJS.ProcessEnv,
  colors: ReturnType<typeof theme>,
  showBanner = true,
): Promise<number> {
  const fetcher = io.fetch ?? globalThis.fetch;
  const authRoot = getAuthRoot(env);
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });

  let started: DeviceLoginStart;
  try {
    const response = await fetcher(`${authRoot}/api/cli/auth/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        publicKey,
        // Machine names can contain personal or corporate information. Only
        // send a user-supplied label; otherwise use a generic description.
        deviceName: env.ZRO_DEVICE_NAME || "Terminal",
      }),
    });
    const payload = await responseJson(response);
    if (!response.ok) {
      const detail = errorFromPayload(payload, "Could not start website login.");
      throw new Error(`${detail} (HTTP ${response.status} from ${authRoot})`);
    }
    started = validateDeviceLoginStart(payload);
  } catch {
    if (request.output === "human" && isTty(io.stdin) && isTty(io.stdout)) {
      io.stdout.write("Website sign-in is unavailable.\nPaste your Zro API key to continue.\n\n");
      return loginWithApiKey(undefined, request.output, io, env);
    }
    io.stderr.write("Website sign-in is unavailable. Run zro login --manual to enter an API key.\n");
    return 1;
  }

  const approvalUrl = browserApprovalUrl(started.verificationUriComplete, env);

  let opened = false;
  if (request.openBrowser) {
    opened = await (io.openBrowser
      ? io.openBrowser(approvalUrl)
      : openBrowserWithSystem(approvalUrl, io.platform ?? process.platform));
  }

  if (request.output === "human") {
    if (showBanner) io.stdout.write(`${banner(colors)}\n\n`);
    io.stdout.write(`${colors.strong(opened ? "Finish signing in in your browser" : "Open this page to sign in")}\n`);
    io.stdout.write(`  ${approvalUrl}\n\n`);
    io.stdout.write(`  Code  ${colors.accent(started.userCode)}\n\n`);
    io.stdout.write(`${colors.muted("Waiting for approval…")}\n`);
  }

  const sleep = io.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const expiresAt = Date.now() + started.expiresIn * 1000;
  const intervalMs = Math.max(1, started.interval) * 1000;
  while (Date.now() < expiresAt) {
    await sleep(intervalMs);
    let response: Response;
    let payload: unknown;
    try {
      response = await fetcher(`${authRoot}/api/cli/auth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceCode: started.deviceCode }),
      });
      payload = await responseJson(response);
    } catch {
      continue;
    }
    if (response.status === 202) continue;
    if (!response.ok) {
      io.stderr.write(`${errorFromPayload(payload, "Website login failed.")}\n`);
      return 1;
    }

    const encryptedToken = asRecord(payload).encryptedToken;
    if (typeof encryptedToken !== "string") {
      io.stderr.write("Website login returned an invalid credential.\n");
      return 1;
    }
    let apiKey: string;
    try {
      apiKey = privateDecrypt(
        {
          key: privateKey,
          padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: "sha256",
        },
        Buffer.from(encryptedToken, "base64"),
      ).toString("utf8");
    } catch {
      io.stderr.write("Could not decrypt the website credential for this terminal.\n");
      return 1;
    }
    if (!apiKey.trim()) {
      io.stderr.write("Website login returned an empty credential.\n");
      return 1;
    }

    const filePath = await writeStoredApiKey({ apiKey: apiKey.trim(), homeDir: io.homeDir, env });
    io.stdout.write(request.output === "json"
      ? `${JSON.stringify({ connected: true, source: "website", path: filePath })}\n`
      : `${colors.good("Logged in")} — you can close the browser.\nTry: zro claude\n`);
    return 0;
  }

  io.stderr.write("Website login expired. Run zro login to try again.\n");
  return 1;
}

async function logout(
  output: "human" | "json",
  io: RunIo,
  env: NodeJS.ProcessEnv
): Promise<number> {
  const [storedKeyRemoved, codexAppKeyRemoved] = await Promise.all([
    deleteStoredApiKey({ homeDir: io.homeDir, env }),
    deleteOptionalFile(codexAppCredentialFilePath(io.homeDir)),
    invalidateModelCatalog({ homeDir: io.homeDir, env }),
    fs.rm(claudeConfigDir(io.homeDir, env), { recursive: true, force: true })
      .catch(() => undefined),
  ]);
  const removed = storedKeyRemoved || codexAppKeyRemoved;
  io.stdout.write(output === "json"
    ? `${JSON.stringify({ connected: Boolean(env[ZRO_ENV_KEY]), storedKeyRemoved: removed, environmentKeySet: Boolean(env[ZRO_ENV_KEY]) })}\n`
    : removed ? "Logged out. Stored key removed.\n" : "No stored login to remove.\n");
  if (env[ZRO_ENV_KEY] && output === "human") {
    io.stdout.write(`${ZRO_ENV_KEY} is still set in this shell.\n`);
  }
  return 0;
}

async function deleteOptionalFile(filePath: string): Promise<boolean> {
  try {
    await fs.rm(filePath);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function status(
  request: Extract<CliRequest, { command: "status" }>,
  io: RunIo,
  env: NodeJS.ProcessEnv,
  colors: ReturnType<typeof theme>
): Promise<number> {
  const output = request.output;
  const preferences = await readPreferences({ homeDir: io.homeDir, env });

  let inference: ResolvedInference;
  try {
    inference = resolveInference(env, request.inferenceUrl);
  } catch (error) {
    io.stderr.write(`${messageOf(error)}\n`);
    return 1;
  }
  const customInference = isCustomInferenceRoot(inference.root, env);

  const stored = await readStoredApiKey({ homeDir: io.homeDir, env });
  const envKey = env[ZRO_ENV_KEY];
  const source = envKey ? "environment" : stored ? "stored" : "none";
  const credential = envKey ?? stored;
  const accountResult = !credential
    ? { state: "not_connected" } as const
    : customInference
      ? await probeInferenceGatewayStatus(credential, io, inference.root)
      : await fetchAccountStatus(credential, io, env);
  const connected = source !== "none" && accountResult.state !== "rejected" && accountResult.state !== "unreachable";
  if (accountResult.state === "rejected") {
    await (customInference
      ? invalidatePublicModelCatalog({ homeDir: io.homeDir, env })
      : invalidateModelCatalog({ homeDir: io.homeDir, env })
    ).catch(() => {});
  }
  if (output === "json") {
    io.stdout.write(`${JSON.stringify({
      connected,
      credentialSource: source,
      credentialPath: credentialFilePath({ homeDir: io.homeDir, env }),
      inferenceUrl: customInference ? inference.root : null,
      accountStatus: accountResult.state,
      account: accountResult.state === "available" ? accountResult.account : null,
      lastSession: preferences.lastTool && preferences.lastModel
        ? { tool: preferences.lastTool, model: preferences.lastModel }
        : null,
    }, null, 2)}\n`);
    return 0;
  }

  io.stdout.write(`${banner(colors)}\n`);

  io.stdout.write(`\n${colors.muted("CONNECTION")}\n`);
  if (source === "none") {
    io.stdout.write(`  ${colors.muted("◇")} Not logged in\n`);
    io.stdout.write(`    ${colors.muted("Run")} zro login ${colors.muted("to connect")}\n`);
  } else if (accountResult.state === "rejected") {
    io.stdout.write(`  ${colors.muted("◇")} API key rejected\n`);
    io.stdout.write(`    ${colors.muted("Run")} zro login --manual ${colors.muted("with a valid key")}\n`);
  } else if (accountResult.state === "unreachable") {
    io.stdout.write(`  ${colors.muted("◇")} Gateway unreachable ${colors.muted(`(${accountResult.detail})`)}\n`);
  } else {
    io.stdout.write(`  ${colors.good("◆")} ${colors.strong(source)} ${colors.muted(maskKey(credential!))}\n`);
  }
  if (customInference) {
    io.stdout.write(`    ${colors.muted(inference.root)}\n`);
  }

  if (accountResult.state === "available") {
    printAccountStatus(accountResult.account, io, colors);
  } else if (accountResult.state === "unavailable") {
    io.stdout.write(`\n${colors.muted("ACCOUNT")}\n`);
    io.stdout.write(`  ${colors.muted("◇")} Details unavailable\n`);
  }

  io.stdout.write(`\n${colors.muted("LAST SESSION")}\n`);
  printLastSession(preferences, io, colors);
  return 0;
}

function printLastSession(
  preferences: Awaited<ReturnType<typeof readPreferences>>,
  io: RunIo,
  colors: ReturnType<typeof theme>,
): void {
  if (preferences.lastTool && preferences.lastModel) {
    io.stdout.write(
      `  ${colors.accent("◆")} ${colors.strong(describeTool(preferences.lastTool).name)} ` +
      `${colors.muted(preferences.lastModel)}\n`,
    );
    io.stdout.write(`    ${colors.muted("Reopen with")} zro again\n`);
  } else {
    io.stdout.write(`  ${colors.muted("◇")} None yet — start with ${colors.muted("zro claude")}\n`);
  }
}

type AccountStatus = {
  key: { id: string; alias: string };
  billing: {
    status: string;
    currency: string;
    plan: {
      id: string;
      name: string;
      allowance: number;
      used: number;
      remaining: number;
    } | null;
    usagePacks: { total: number; used: number; remaining: number };
    totalRemaining: number;
    free?: { remainingPercent: number | null; resetsAt: string };
  };
  activity30d: {
    requests: number;
    modelRequests: number;
    toolCalls: number;
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cacheReadInputTokens: number;
    spend: number;
  };
};

type AccountStatusResult =
  | { state: "available"; account: AccountStatus }
  | { state: "rejected" }
  | { state: "unavailable" }
  | { state: "unreachable"; detail: string };

async function probeInferenceGatewayStatus(
  apiKey: string,
  io: RunIo,
  inferenceRoot: string,
): Promise<AccountStatusResult> {
  const fetcher = io.fetch ?? globalThis.fetch;
  try {
    const response = await fetcher(`${inferenceRoot}/v1/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5_000),
    });
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) {
      return { state: "rejected" };
    }
    if (!response.ok) {
      return { state: "unreachable", detail: `HTTP ${response.status}` };
    }
    return { state: "unavailable" };
  } catch (error) {
    return { state: "unreachable", detail: messageOf(error) };
  }
}

async function fetchAccountStatus(
  apiKey: string,
  io: RunIo,
  env: NodeJS.ProcessEnv,
): Promise<AccountStatusResult> {
  const fetcher = io.fetch ?? globalThis.fetch;
  const endpointRoot = getAuthRoot(env);
  try {
    const response = await fetcher(`${endpointRoot}/api/cli/status`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      return { state: "rejected" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { state: "unavailable" };
    }
    const account = parseAccountStatus(await responseJson(response));
    return account ? { state: "available", account } : { state: "unavailable" };
  } catch {
    return { state: "unavailable" };
  }
}

function getAuthRoot(env: NodeJS.ProcessEnv): string {
  return resolveControlPlaneRoot(env);
}

function browserApprovalUrl(serverUrl: string, env: NodeJS.ProcessEnv): string {
  const publicRoot = env.ZRO_PUBLIC_URL || env.ZRO_AUTH_URL;
  if (!publicRoot) return serverUrl;

  const url = new URL(serverUrl);
  return new URL(`${url.pathname}${url.search}${url.hash}`, new URL(publicRoot)).toString();
}

function parseAccountStatus(value: unknown): AccountStatus | null {
  const root = asRecord(value);
  const key = asRecord(root.key);
  const billing = asRecord(root.billing);
  const packs = asRecord(billing.usagePacks);
  const activity = asRecord(root.activity30d);
  const planValue = billing.plan;
  const plan = planValue === null ? null : asRecord(planValue);
  const free = billing.free === undefined ? null : asRecord(billing.free);
  if (
    typeof key.id !== "string" || typeof key.alias !== "string" ||
    typeof billing.status !== "string" || typeof billing.currency !== "string" ||
    !hasNumbers(packs, ["total", "used", "remaining"]) ||
    !hasNumbers(billing, ["totalRemaining"]) ||
    !hasNumbers(activity, [
      "requests", "modelRequests", "toolCalls", "inputTokens", "outputTokens",
      "totalTokens", "cacheReadInputTokens", "spend",
    ]) ||
    (plan !== null && (
      typeof plan.id !== "string" || typeof plan.name !== "string" ||
      !hasNumbers(plan, ["allowance", "used", "remaining"])
    )) ||
    (free !== null && (
      (free.remainingPercent !== null && !hasNumbers(free, ["remainingPercent"])) ||
      typeof free.resetsAt !== "string" || Number.isNaN(Date.parse(free.resetsAt))
    ))
  ) return null;

  return value as AccountStatus;
}

function hasNumbers(value: Record<string, unknown>, keys: string[]): boolean {
  return keys.every((key) => typeof value[key] === "number" && Number.isFinite(value[key]));
}

function printAccountStatus(
  account: AccountStatus,
  io: RunIo,
  colors: ReturnType<typeof theme>,
): void {
  const plan = account.billing.plan;
  const currency = account.billing.currency;
  const packs = account.billing.usagePacks;
  const activity = account.activity30d;

  const free = account.billing.free;
  const bar = (ratio: number) => {
    const width = 24;
    const filled = Math.round(ratio * width);
    return colors.good("█".repeat(filled)) + colors.muted("░".repeat(width - filled));
  };

  io.stdout.write(`\n${colors.muted("ACCOUNT")}\n`);
  if (free) {
    io.stdout.write(`  ${colors.good("◆")} Plan           ${colors.strong("Free")}\n`);
    const resets = colors.muted(`resets in ${formatTimeUntil(free.resetsAt)}`);
    io.stdout.write(
      free.remainingPercent === null
        ? `    ${resets}\n`
        : `    ${bar(free.remainingPercent / 100)}  ${colors.strong(`${free.remainingPercent}%`)} ` +
          `${colors.muted("left today ·")} ${resets}\n`,
    );
  } else {
    io.stdout.write(
      `  ${plan ? colors.good("◆") : colors.muted("◇")} Plan           ` +
      `${plan ? colors.strong(plan.name) : colors.muted("none")} ` +
      `${colors.muted(account.billing.status)}\n`,
    );
  }
  if (plan) {
    const ratio = plan.allowance > 0 ? Math.min(Math.max(plan.used / plan.allowance, 0), 1) : 0;
    io.stdout.write(
      `    ${bar(ratio)}  ${colors.strong(`${Math.round(ratio * 100)}%`)} ${colors.muted("used")}\n`,
    );
  }
  io.stdout.write(
    `  ${packs.remaining > 0 ? colors.good("◆") : colors.muted("◇")} Top-up credits ` +
    `${colors.strong(money(packs.remaining, currency))} ${colors.muted(`left · ${money(packs.total, currency)} total`)}\n`,
  );
  io.stdout.write(
    `  ${colors.muted("◇")} Activity       ${formatInteger(activity.requests)} ${colors.muted("requests ·")} ` +
    `${formatTokens(activity.totalTokens)} ${colors.muted("tokens")} ${colors.muted("(30d)")}\n`,
  );
}

function formatTimeUntil(iso: string): string {
  const minutes = Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / 60_000));
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

function money(value: number, currency: string): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

function formatInteger(value: number): string {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
}

async function models(
  request: Extract<CliRequest, { command: "models" }>,
  io: RunIo,
  env: NodeJS.ProcessEnv,
  colors: ReturnType<typeof theme>,
): Promise<number> {
  const output = request.output;
  let inference: ResolvedInference;
  try {
    inference = resolveInference(env, request.inferenceUrl);
  } catch (error) {
    io.stderr.write(`${messageOf(error)}\n`);
    return 1;
  }

  let apiKey: string | undefined;
  try {
    apiKey = (await resolveApiKey({ env, homeDir: io.homeDir })).apiKey;
  } catch {
    // A cached catalog remains useful before the user signs in.
  }

  let catalog: LoadedModelCatalog;
  try {
    catalog = await loadModelCatalog({
      apiKey,
      inferenceRoot: inference.root,
      env,
      homeDir: io.homeDir,
      fetch: io.fetch,
    });
  } catch (error) {
    if (error instanceof CatalogAuthenticationError) {
      io.stderr.write(`Authentication failed: ${error.message} Run zro login --manual with a valid API key.\n`);
      return 1;
    }
    if (output === "human" && isTty(io.stdin) && isTty(io.stdout)) {
      const connected = await connectInteractively(io, env, colors);
      if (typeof connected === "number") return connected;
      try {
        catalog = await loadModelCatalog({
          apiKey: connected.apiKey,
          inferenceRoot: inference.root,
          env,
          homeDir: io.homeDir,
          fetch: io.fetch,
        });
      } catch (retryError) {
        if (retryError instanceof CatalogAuthenticationError) {
          io.stderr.write(`Authentication failed: ${retryError.message} Run zro login --manual with a valid API key.\n`);
          return 1;
        }
        io.stderr.write(`Could not load the Zro model catalog: ${messageOf(retryError)}\n`);
        return 1;
      }
    } else {
      io.stderr.write(`Could not load the Zro model catalog: ${messageOf(error)}\n`);
      return 1;
    }
  }

  if (output === "json") {
    io.stdout.write(`${JSON.stringify(catalog, null, 2)}\n`);
    return 0;
  }
  io.stdout.write(`${banner(colors)}\n\nModels\n`);
  for (const model of catalog.models) {
    const isDefault = model.id === catalog.default;
    io.stdout.write(`\n  ${isDefault ? colors.accent("◆") : colors.muted("◇")} ${colors.strong(model.displayName)}  ${colors.muted(model.id)}${isDefault ? colors.accent("  default") : ""}\n`);
    io.stdout.write(`    ${formatTokens(model.contextWindow)} context · ${formatTokens(model.maxOutputTokens)} max output · ${model.reasoning.levels.map((level) => level.id).join(" / ")}\n`);
  }
  io.stdout.write(`\nChoose per session with -m, for example: zro codex -m ${catalog.default}\n`);
  return 0;
}

async function feedback(
  request: Extract<CliRequest, { command: "feedback" }>,
  io: RunIo,
  env: NodeJS.ProcessEnv,
  colors: ReturnType<typeof theme>,
): Promise<number> {
  let message = request.message;
  if (!message) {
    if (isTty(io.stdin) && isTty(io.stdout)) {
      try {
        message = await promptLine("What's on your mind? ", io.stdin, io.stdout);
      } catch (error) {
        if (messageOf(error) !== "Cancelled.") io.stderr.write(`${messageOf(error)}\n`);
        return 1;
      }
    }
  }
  message = message?.trim();
  if (!message) {
    io.stderr.write('No feedback provided. Pass a message, for example: zro feedback "I love it".\n');
    return 1;
  }

  let customInference = false;
  try {
    const inference = resolveInference(env, request.inferenceUrl);
    customInference = isCustomInferenceRoot(inference.root, env);
  } catch (error) {
    io.stderr.write(`${messageOf(error)}\n`);
    return 1;
  }

  let apiKey: string;
  try {
    apiKey = (await resolveApiKey({ env, homeDir: io.homeDir })).apiKey;
  } catch {
    io.stderr.write("Log in to send feedback. Run zro login first.\n");
    return 1;
  }

  const endpointRoot = getAuthRoot(env);
  const payload: Record<string, unknown> = {
    message,
    version: io.version ?? PACKAGE_VERSION,
    timestamp: new Date().toISOString(),
    os: io.platform ?? process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    deviceType: "desktop",
  };
  if (env.ZRO_DEVICE_NAME) payload.deviceName = env.ZRO_DEVICE_NAME;

  const fetcher = io.fetch ?? globalThis.fetch;
  try {
    const response = await fetcher(`${endpointRoot}/api/cli/feedback`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel().catch(() => {});
    if (!response.ok) {
      if ((response.status === 401 || response.status === 403) && customInference) {
        io.stderr.write(
          `Could not send feedback (HTTP ${response.status}): ` +
          `feedback is sent to ${endpointRoot} and requires a valid Zro API key.\n`,
        );
        return 1;
      }
      io.stderr.write(`Could not send feedback (HTTP ${response.status}). Please try again later.\n`);
      return 1;
    }
  } catch (error) {
    const detail = customInference
      ? `${messageOf(error)} (feedback is sent to ${endpointRoot})`
      : messageOf(error);
    io.stderr.write(`Could not send feedback: ${detail}\n`);
    return 1;
  }

  io.stdout.write(request.output === "json"
    ? `${JSON.stringify({ sent: true })}\n`
    : `${colors.good("Thanks!")} Your feedback is on its way.\n`);
  return 0;
}

async function proxyCommand(
  request: Extract<CliRequest, { command: "proxy" }>,
  io: RunIo,
  env: NodeJS.ProcessEnv,
  colors: ReturnType<typeof theme>,
): Promise<number> {
  let upstream: string;
  let rootPubkey: string;
  try {
    upstream = resolveInference(env, request.inferenceUrl).root;
    rootPubkey = resolveE2eeRootPubkey(request.e2eeRootPubkey, env);
  } catch (error) {
    io.stderr.write(`${messageOf(error)}\n`);
    return 1;
  }

  let proxy: RunningE2eeProxy;
  try {
    proxy = await startE2eeProxy({
      host: request.host,
      port: request.port,
      upstream,
      rootPubkey,
      fetch: io.fetch,
    });
  } catch (error) {
    io.stderr.write(`Could not start E2EE proxy: ${messageOf(error)}\n`);
    return 1;
  }

  if (request.output === "json") {
    io.stdout.write(`${JSON.stringify({
      url: proxy.root,
      baseUrl: proxy.baseUrl,
      upstream,
      kid: proxy.kid,
      supportedModels: Array.from(proxy.supportedModels),
    }, null, 2)}\n`);
  } else {
    io.stdout.write(
      `${banner(colors)}\n\n` +
      `${colors.good("◆")} ${colors.strong("E2EE local proxy listening")}  ${colors.accent(proxy.root)}\n` +
      `  Upstream   ${upstream}\n` +
      `  Active kid ${proxy.kid}\n` +
      (proxy.supportedModels.size > 0
        ? `  Models     ${Array.from(proxy.supportedModels).join(", ")}\n`
        : "") +
      `\n${colors.muted(`Point OpenAI clients at ${proxy.baseUrl} and Anthropic clients at ${proxy.root}. Press Ctrl-C to stop.`)}\n`,
    );
  }

  await new Promise<void>((resolve) => {
    const onStop = () => {
      process.off("SIGINT", onStop);
      process.off("SIGTERM", onStop);
      resolve();
    };
    process.once("SIGINT", onStop);
    process.once("SIGTERM", onStop);
  });

  await proxy.close();
  return 0;
}

function printPreview(
  plan: LaunchPlan,
  output: "human" | "json",
  io: RunIo,
  secret: string,
  colors: ReturnType<typeof theme>,
  models: readonly ZroModel[],
  e2ee?: { kid: string; upstream: string },
  webToolsOff = false,
): void {
  const safeEnv = Object.fromEntries(
    Object.entries(plan.env ?? {}).map(([key, value]) => [key, redact(key, value, secret)])
  );
  const result = {
    tool: plan.tool,
    model: plan.model,
    command: plan.command,
    args: plan.args,
    environment: safeEnv,
    files: (plan.files ?? []).map((file) => ({ path: file.path, persistent: Boolean(file.persistent) })),
    ...(e2ee ? { e2ee } : {}),
    ...(webToolsOff ? { webTools: "off" } : {}),
  };
  if (output === "json") {
    io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  io.stdout.write(`${banner(colors)}\n\n${colors.strong("Session preview")}\n`);
  io.stdout.write(`  Tool     ${describeTool(plan.tool).name}\n`);
  io.stdout.write(`  Model    ${modelName(plan.model, models)} ${colors.muted(`· ${plan.model}`)}\n`);
  if (e2ee) {
    io.stdout.write(`  E2EE     ${colors.good(e2ee.kid)} ${colors.muted(`→ ${e2ee.upstream}`)}\n`);
  }
  if (webToolsOff) io.stdout.write(`  Web      ${colors.muted("off · no Zro web search or fetch")}\n`);
  io.stdout.write(`  Command  ${shellPreview([plan.command, ...plan.args])}\n`);
  const entries = Object.entries(safeEnv);
  if (entries.length) {
    io.stdout.write("  Environment\n");
    for (const [key, value] of entries) io.stdout.write(`    ${key}=${value}\n`);
  }
  if (result.files.length) {
    io.stdout.write("  Session files\n");
    for (const file of result.files) io.stdout.write(`    ${file.path}${file.persistent ? " (persistent)" : ""}\n`);
  }
  io.stdout.write(`\n${colors.muted("Nothing was launched or written.")}\n`);
}

async function writeLaunchFiles(plan: LaunchPlan): Promise<void> {
  for (const file of plan.files ?? []) {
    await fs.mkdir(path.dirname(file.path), { recursive: true });
    await fs.writeFile(file.path, file.contents, { mode: 0o600 });
  }
}

async function spawnPlan(plan: LaunchPlan, io: RunIo, env: NodeJS.ProcessEnv): Promise<number> {
  const spawn = io.spawn ?? (nodeSpawn as SpawnProcess);
  const child = spawnCommand(spawn, io.platform ?? process.platform, plan.command, plan.args, {
    cwd: io.cwd,
    env: { ...env, ...(plan.env ?? {}) },
    stdio: "inherit"
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (typeof code === "number") resolve(code);
      else {
        io.stderr.write(`Agent exited from signal ${signal ?? "unknown"}.\n`);
        resolve(1);
      }
    });
  });
}

export function unknownModelMessage(model: string, source: CatalogSource): string {
  if (source === "remote") {
    return `Unknown model "${model}". It is not offered by your account's catalog. Run zro models.\n`;
  }
  return `Unknown model "${model}". It is not in the cached catalog from your last login. Run zro login to refresh your account's catalog.\n`;
}

export function redact(key: string, value: string, secret: string): string {
  if (value === "") return value;
  const nameTokens = key.split(/[^A-Za-z0-9]+/).map((token) => token.toUpperCase());
  if (nameTokens.some((token) => SECRET_NAME_TOKENS.has(token)) || value.includes(secret)) {
    return maskKey(value);
  }
  return value;
}

const SECRET_NAME_TOKENS = new Set([
  "APIKEY",
  "APIKEYS",
  "APISECRET",
  "APISECRETS",
  "AUTH",
  "AUTHORIZATION",
  "CREDENTIAL",
  "CREDENTIALS",
  "KEY",
  "KEYS",
  "PASSWORD",
  "PASSPHRASE",
  "SECRET",
  "SECRETS",
  "TOKEN"
]);

function shellPreview(argv: string[]): string {
  return argv.map((value) => /^[A-Za-z0-9_./:=@+-]+$/.test(value)
    ? value
    : `'${value.replace(/'/g, "'\\''")}'`).join(" ");
}

function compactPath(cwd: string, homeDir: string): string {
  return cwd === homeDir ? "~" : cwd.startsWith(`${homeDir}${path.sep}`) ? `~${cwd.slice(homeDir.length)}` : cwd;
}

function formatTokens(value: number): string {
  const units: Array<[number, string]> = [
    [1_000_000_000, "B"],
    [1_000_000, "M"],
    [1_000, "K"],
  ];
  for (const [threshold, suffix] of units) {
    if (value >= threshold) {
      const scaled = value / threshold;
      return `${scaled >= 10 ? Math.round(scaled) : scaled.toFixed(1)}${suffix}`;
    }
  }
  return String(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function openBrowserWithSystem(url: string, platform: NodeJS.Platform): Promise<boolean> {
  // explorer.exe is a single-instance shell: a spawned process just forwards its argument to the
  // running shell, which often opens a File Explorer window instead of the URL. rundll32 goes
  // straight through the URL protocol handler, so the default browser always opens.
  const command = platform === "darwin"
    ? "open"
    : platform === "linux"
      ? "xdg-open"
      : platform === "win32"
        ? "rundll32"
        : null;
  if (!command) return false;
  const args = platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];

  return new Promise((resolve) => {
    const child = nodeSpawn(command, args, { detached: true, stdio: "ignore" });
    let settled = false;
    child.once("error", () => {
      if (settled) return;
      settled = true;
      resolve(false);
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve(true);
    });
  });
}

async function responseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

function validateDeviceLoginStart(value: unknown): DeviceLoginStart {
  const result = asRecord(value);
  if (
    typeof result.deviceCode !== "string" ||
    typeof result.userCode !== "string" ||
    typeof result.verificationUri !== "string" ||
    typeof result.verificationUriComplete !== "string" ||
    typeof result.expiresIn !== "number" ||
    typeof result.interval !== "number"
  ) {
    throw new Error("Website returned an invalid login session.");
  }
  return result as DeviceLoginStart;
}

function errorFromPayload(value: unknown, fallback: string): string {
  const error = asRecord(value).error;
  return typeof error === "string" && error ? error : fallback;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function defaultIo(): RunIo {
  return {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    homeDir: os.homedir(),
    cwd: process.cwd(),
    env: process.env,
    spawn: nodeSpawn as SpawnProcess,
    spawnPiped: nodeSpawn as unknown as RunIo["spawnPiped"],
    platform: process.platform,
    arch: process.arch,
    version: PACKAGE_VERSION
  };
}
