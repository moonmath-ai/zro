# Changelog

Notable product changes in zro — for people following the repo, not a dump of every commit. GitHub
Releases still mark tagged builds.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- **Document reading in Hermes and OpenClaw.** Both can now use Zro's `read_document` tool, which
  returns a PDF, Office, OpenDocument, RTF, EPUB, or CSV file at a public URL as Markdown. Other
  agents get it from the gateway without updating.
- **`--no-zro-tools` / `ZRO_TOOLS=0`.** Launch any agent without Zro's MCP server, so it gets none
  of Zro's tools.

### Changed

- **`--no-web-search` / `ZRO_WEB_SEARCH=0` keep the document tool.** They now turn off only web
  search and fetch. Use `--no-zro-tools` to turn off everything, as they did in 0.5.1.

## [0.5.1] - 2026-12-29

### Added

- **Nanocode support.** `zro install nanocode` (aliases `nc` and `nanocodex`) launches
  Nanocode's Codex harness with Zro models and MCP, in a temporary `NANOCODE_HOME`. Zro's web
  tools need a Nanocode build with MCP support, which its installer does not ship yet.
- **DeepSeek Harness support.** `zro install dsh` (aliases `deepseek` and
  `deepseek-harness`) launches the DeepSeek Harness web profile with Zro models and MCP, in its
  own `DSH_HOME` that keeps sessions between launches.
- **`--no-web-search` / `ZRO_WEB_SEARCH=0`.** Launch any agent without Zro's MCP server, so it
  gets neither the web search nor the fetch tools.

### Fixed

- **Images in Pi and Oh My Pi.** Both now send images to the Zro models that accept them.
- **Retired models in OpenCode and Kilo.** Their model lists no longer show Zro models that are
  not in the live catalog. OpenCode 2 can still list them.

## [0.5.0] - 2026-12-15

### Changed

- **End-to-end encrypted prompts (`--e2ee` / `zro proxy`) graduated from beta.** Post-quantum
  X-Wing (`zro-hpke-v2`) prompt and completion encryption with dual Ed25519 + ML-DSA-65 manifest
  verification is now part of the stable `0.5.0` release.
- **Authenticated `--inference-url` for dedicated gateways.** Dedicated gateways now authenticate
  with your regular Zro API key (`zro login` or `ZRO_API_KEY`). Setting `--inference-url` or
  `ZRO_INFERENCE_URL` routes inference, model listing (`zro models`), key verification, and MCP
  requests to that gateway, and `zro status --inference-url` checks authentication and
  reachability against it.

### Removed

- **`--no-auth` and `ZRO_NO_AUTH`.** Unauthenticated gateway mode has been removed now that
  dedicated gateways use standard API key authentication.

## [0.5.0-beta.3] - 2026-12-07

### Changed

- **Post-quantum manifest verification.** Key manifests are now dual-signed with Ed25519 and
  ML-DSA-65 (FIPS 204), and `zro` enforces both signatures against its pinned root keys.

### Fixed

- **Background calls under `--e2ee`.** With only a few encryptable models, Claude Code's haiku
  slot was left empty, so its background calls went to a built-in Anthropic model and the gateway
  rejected them. Slots the catalog can't fill now reuse the selected model.

## [0.5.0-beta.2] - 2026-12-07

### Changed

- **Post-quantum encrypted prompts.** End-to-end encryption now uses the X-Wing hybrid key
  exchange (ML-KEM-768 + X25519) as protocol `zro-hpke-v2`. The X25519-only `v1` protocol from
  `0.5.0-beta.1` is retired and no longer works; update to use `--e2ee` or `zro proxy`.
- **Node.js 24.7 or later is required** for the npm package; ML-KEM comes from Node's built-in
  crypto. Release binaries now embed Node 24.

## [0.5.0-beta.1] - 2026-12-03

### Added

- **Single-executable releases.** Tagged releases now publish self-contained binaries alongside
  the npm package. The installer verifies each download's checksum before installing it, and
  `zro update` downloads, verifies, and atomically replaces a release binary. The npm
  distribution and its upgrade flow are unchanged.
- **End-to-end encrypted prompts (beta).** `zro <agent> --e2ee` runs the agent through a local
  proxy that encrypts each request's content for Zro's GPU nodes and decrypts the reply, so
  gateways in between see only ciphertext. `zro proxy` runs the same proxy on its own for any
  OpenAI or Anthropic client. The proxy checks Zro's published encryption keys against a root key
  built into zro, and works with the models those keys list. Model names and token usage stay
  readable for routing and billing.

### Fixed

- Codex tool-output truncation now uses a 10,000-token budget instead of the model's full context
  window, preventing a single large tool result from overflowing long-context models before
  compaction can run.

### Tooling

- Prerelease tags (`vX.Y.Z-beta.N`) publish to npm's `next` tag and as GitHub prereleases, so
  `npm install`, the installer and `zro update` keep getting the latest stable release.

## [0.4.3] - 2026-11-19

### Changed

- **MCP in no-auth mode.** Set `ZRO_MCP_URL` with `--no-auth` to give every agent a gateway's
  unauthenticated MCP server (for example `https://gateway.example/mcp/zro`). Without it, no-auth
  mode still omits the Zro MCP server.

## [0.4.2] - 2026-10-29

### Tools

- **OpenCode 2 support.** `zro install opencode2` (aliases `oc2` and `opencode-v2`) launches the
  OpenCode 2 client/server agent with isolated config, `--standalone`, Zro models, and MCP.
- OpenCode and OpenCode 2 config copies now skip symlinks and credential files
  (`service.json`, `auth.json`, `mcp-auth.json`, `.env*`).

## [0.4.1] - 2026-10-28

### Added

- `zro status` shows a Free plan account as Free, with the share of today's usage left and
  when it resets. Servers that do not send this keep the previous output.

## [0.4.0] - 2026-10-26

### Added

- `--inference-url <url>` and `ZRO_INFERENCE_URL` point inference at another
  OpenAI-compatible gateway. A root or `/v1` URL works, and the override wins over
  `ZRO_ENDPOINT_ROOT` and the default endpoint. Login, the authenticated catalog,
  feedback, and MCP stay on the control-plane URL.
- `--no-auth` and `ZRO_NO_AUTH=1` launch agents against an inference endpoint with no Zro
  account. No-auth mode requires an explicit inference override, skips key resolution
  and Authorization headers, loads public model metadata from
  `/api/cli/models/public`, intersects it with the gateway's live `/v1/models` list,
  caches it separately as `model-catalog-public.json`, and omits the Zro MCP server.
  `zro models` and `zro status` work in this mode; `zro feedback` does not.

### Fixed

- Prime Agent 0.10.1 launches now use its `settings.json` MCP format and no longer pass the
  removed `--extension` or `--no-tools` flags.

## [0.3.0] - 2026-10-05

### Highlights

- **Windows support.** `zro` now runs natively on Windows; WSL is no longer required. npm-installed
  agents (`.cmd` shims) are found through `PATHEXT` and launched through `cmd.exe`, and
  `zro login` opens the browser with `explorer.exe`.
- **The model catalog comes from the Zro API.** Models load from the authenticated
  `/api/cli/models` endpoint and are cached locally, so new models reach users without a CLI
  release. A failed fetch falls back to the cached catalog; a rejected key clears it.

### Changed

- The bundled fallback catalog is removed. Signed-out users with no cached catalog are asked to run
  `zro login`, and a signed-in user with no cache sees a clear "could not reach the Zro model
  catalog" error if the first fetch fails.
- `zro <tool>` offers to install a missing agent in an interactive terminal. Dry runs never install.
- `zro status` no longer lists installed tools.
- README rewritten product-first, with pricing and links to zro.moonmath.ai.

### Tooling

- CI runs the test suite on `windows-latest` alongside the Ubuntu matrix, and the build uses a
  cross-platform `scripts/build.mjs`.

## [0.2.5] - 2026-09-27

### Fixed

- Claude Code and Hermes launches now carry the catalog's max-output budget, not just the window
  budget: Claude Code gets `CLAUDE_CODE_MAX_OUTPUT_TOKENS` (the smallest cap across the selection
  and seated tier slots, same one-budget-per-launch rule as the context window), and Hermes gets
  top-level `model.max_tokens` for the selected model. Codex stays without one — its config schema
  rejects unknown fields and its model catalog has no such entry, so nothing is emitted there.

## [0.2.4] - 2026-09-24

### Highlights

- **Claude Code model tiers map to Zro models.** Claude Code's opus / sonnet / fable / haiku
  aliases now resolve to Zro models derived from the active catalog (tier-mapped by output
  capacity with deterministic tie-breaks), so background and subagent work never falls through to
  models the Zro endpoint cannot serve. Explicit slots are reserved and the rest backfill around
  them. Override or drop any slot per launch with `--alias`: `zro claude --alias opus=glm-5.3
  --alias haiku=`.
- The bundled fallback catalog tracks the live lineup: `deepseek-v4.1-flash` (new default),
  `glm-5.3`, `glm-5.3-flash`, `dolly1-security`, `auto`, and `kimi-k3` replace the retired
  `glm-5.2` and `deepseek-v4-flash-0731` entries.

### Fixed

- Claude Code compacts at each model's real context window instead of assuming 200k: Zro sets
  `CLAUDE_CODE_MAX_CONTEXT_TOKENS` from the catalog and launches 1M-context models with the
  `[1m]` suffix. Secret redaction no longer masks `CONTEXT_TOKENS` as a credential, and the
  segment-based matcher keeps masking every `*_API_KEY` / `*_TOKEN` / `*_AUTHORIZATION`-style name.
- Codex configs for the new lineup now carry documented reasoning efforts (`xhigh` for maximum,
  `medium` for the Auto router) instead of bare level IDs like `max` or `auto`.

### Tooling

- Harness CI jobs run on Node 24; OpenClaw's installer rejects the Node 22 runner version.

### Highlights

- Open-sourcing: a full contributor package — CONTRIBUTING, AGENTS, SECURITY, SETUP_PROMPT, and a
  rewritten README with a dark/light-aware logo.
- The project moves from npm to **pnpm** (`pnpm-lock.yaml`, `pnpm-workspace.yaml`). Publish still
  uses the npm CLI so releases keep npm's OIDC trusted-publisher flow.

### Tooling

- Switch the package manager to pnpm; CI installs and checks now run on pnpm.

## [0.2.3] - 2026-09-01

### Highlights

- **`zro feedback`** — send feedback to the Zro team straight from the terminal. Logged-in users
  post to `/api/cli/feedback` with a minimal, privacy-first payload.

### Commands

- `zro feedback [message]` — send feedback; reads a positional message or prompts interactively,
  supports `--json`, and never writes or logs the API key.

### Agent support

- CI now discovers and exercises every supported agent (Claude, Codex, Grok, Kilo, Oh My Pi,
  OpenCode, Hermes, OpenClaw, Pi, Prime) across macOS and Linux.

### CI & releases

- Releases are **tag-based** (`v*` tags) and published by the `Publish` workflow.
