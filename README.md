<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/zro-logo-white.png">
    <img src="./assets/zro-logo.png" alt="zro" width="160" />
  </picture>
</p>

<div align="center">

# Private, fast inference for coding agents

**Open-weight models. Zero data retention. Zero training. Long-context, multi-region speed.**

[zro.moonmath.ai](https://zro.moonmath.ai) · [Pricing](https://zro.moonmath.ai/pricing) · [Integrations](https://zro.moonmath.ai/integrations)

</div>

`zro` is the CLI that connects your coding agent to the [Zro](https://zro.moonmath.ai)
inference endpoint. It launches the agent of your choice with isolated, Zro-owned
configuration — so it never touches your everyday agent setup, credentials, or session
history.

> No training on your prompts or completions. Zero request retention. Runs on
> privacy-forward, multi-region infrastructure. Optimized for the long-context,
> tool-heavy workloads coding agents depend on.

```bash
npm install --global @moonmath-ai/zro
zro login
zro claude
```

Run `zro models` for the models available to your key, or see
[zro.moonmath.ai/pricing](https://zro.moonmath.ai/pricing). Region availability is shown when you
create an API key.

---

## Quick start

```bash
zro login                 # website or API key login
zro claude                # open Claude Code on the default model
zro codex -m <model>      # pick a model for this session
zro models                # browse the model catalog
zro status                # connection, installed tools, last session, usage
```

`zro <tool> --install` installs a missing agent and opens it in one step.

---

## Installation

- **Requirements:** Node.js 24.7 or later on macOS, Linux, or Windows.
- **Install:** `npm install --global @moonmath-ai/zro` (also `pnpm add --global @moonmath-ai/zro`).
- **Upgrade:** `zro update` or `zro install --upgrade`
  `zro install <tool> --upgrade` or `zro install claude@2.1.105` /
  `zro install claude --version 2.1.105` for an agent.
- **Agent-assisted setup:** [SETUP_PROMPT.md](SETUP_PROMPT.md) has copy-paste prompts for end-user
  installs and local development checkouts.

### Authentication

Sign in once, then launch any supported agent:

```bash
zro login                    # website or API key login
zro login --manual           # enter an API key directly
zro login --no-browser       # print an approval URL (e.g. remote box)
zro logout                   # remove the stored login
```

- Website login creates a revocable API key after approval, encrypted to an ephemeral
  CLI-held public key. Set `ZRO_DEVICE_NAME` to label the device.
- `ZRO_API_KEY` takes precedence over the stored key at `~/.config/zro/credentials.json`;
  Codex App keeps its own copy under `~/.config/zro/codex-app/.env`; `zro logout` removes both.
- The credential is verified against the inference API before any launch.

### Alternate inference URL

Point `zro` at a dedicated Zro gateway or another OpenAI-compatible gateway with
`--inference-url` or `ZRO_INFERENCE_URL`. Either a root URL or one ending in `/v1` works;
trailing slashes are normalized. Use `https://` for non-localhost URLs so API keys are
never sent in cleartext.

```bash
zro claude --inference-url https://gateway.example
ZRO_INFERENCE_URL=https://gateway.example zro codex
zro models --inference-url https://gateway.example
zro status --inference-url https://gateway.example
```

Sign in once with `zro login` (or set `ZRO_API_KEY`) — your regular Zro API key works
directly on dedicated Zro gateways, and you can pass a gateway-specific key via
`ZRO_API_KEY` when targeting another compatible endpoint. When `--inference-url` or
`ZRO_INFERENCE_URL` is set (`--inference-url` takes precedence):

- Inference requests, model listing (`zro models`), API key verification, and MCP tool
  requests all go to the configured gateway.
- `zro models` shows only the models served by that gateway.
- `zro status --inference-url` checks authentication and reachability against that gateway.
- `zro login` and `zro feedback` continue to use `https://zro.moonmath.ai`.

### Web tools

Every launch adds Zro's MCP server, which gives the agent web search and fetch tools billed per
call. Add `--no-web-search` (or set `ZRO_WEB_SEARCH=0`) to launch without it; this turns off
fetch as well, and a Zro MCP entry already in the agent's config is left out of the session.

```bash
zro claude --no-web-search
ZRO_WEB_SEARCH=0 zro codex
```

### End-to-end encrypted prompts

Your prompts are encrypted on your machine and decrypted only on Zro's GPU nodes. Completions
are encrypted on the GPU nodes and decrypted only on your machine. Gateways and load balancers
in between see ciphertext both ways. A local proxy does the work:
it encrypts each request with HPKE (RFC 9180) and the post-quantum hybrid X-Wing key exchange
(ML-KEM-768 + X25519) to the GPU fleet's key and decrypts the reply,
streamed or not. Model names and token usage stay readable for routing and billing.

The proxy fetches Zro's encryption keys from `/.well-known/zro-encryption-keys.json` and checks
their signature against a root key built into zro. If the check fails, nothing is sent.
Encryption works with the models the key list names; `zro proxy` prints them when it starts.
To write your own client instead, see [the wire protocol](docs/e2ee-protocol.md).

**With an agent.** Add `--e2ee` (or set `ZRO_E2EE=1`) to any launch. zro starts the proxy on a
free localhost port, points the agent at it, and stops it when the agent exits:

```bash
zro claude --e2ee
zro codex --e2ee -m <model>
```

The agent is offered only the models in the key list, so model switches inside it stay
encrypted. If the chosen model or an `--alias` model isn't in the list, zro says so and doesn't
start the agent. Codex App isn't supported, because the desktop app outlives the launch; point
it at `zro proxy` instead.

**Standalone.** `zro proxy` runs the same proxy for any OpenAI- or Anthropic-compatible client,
such as an app you ship or an agent zro doesn't launch:

```bash
zro proxy                    # http://127.0.0.1:8787
zro proxy --port 9000 --json # print the URL, key ID and models as JSON
```

Then point the client at the proxy and send your Zro API key as usual. The proxy forwards
`Authorization`, `x-api-key`, `anthropic-version` and `anthropic-beta` and keeps no key of its
own.

| Client | Base URL | Endpoints |
| --- | --- | --- |
| OpenAI SDKs and compatible | `http://127.0.0.1:8787/v1` | `/chat/completions`, `/responses` |
| Anthropic SDKs and compatible | `http://127.0.0.1:8787` | `/v1/messages` |

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $ZRO_API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"<model>","messages":[{"role":"user","content":"Hello"}]}'
```

`GET /v1/models` and `GET /health` pass through unencrypted; other paths return 404. The proxy
listens on `127.0.0.1` by default. Use `--host` only on a network you trust, since anyone who
can reach it can send requests with their own key. `--inference-url` and `--e2ee-root-pubkey`
(or `ZRO_E2EE_ROOT_PUBKEY`) point it at another deployment, for example staging.

### Local auto mode (paid plans, opt-in)

Claude Code's auto-mode tool-call reviews can run locally on your machine instead of through
the gateway classifier:

```bash
zro claude --local-auto
```

- **Opt-in only.** Without `--local-auto`, behavior is unchanged. It is supported only for
  Claude Code and cannot be combined with `--e2ee`.
- **Paid plans only.** Each `--local-auto` launch checks the signed-in account with Zro
  before using or downloading the model. Free accounts, accounts without a paid
  subscription, and custom `--inference-url` gateways keep using the gateway judge.
- **First-run setup.** On first use, zro verifies the machine has a supported GPU (Apple
  Silicon on macOS 15 or later, or an NVIDIA GPU on x64 Linux or Windows), installs an isolated runtime under
  `~/.cache/zro/classifier/runtime/`, and downloads the classifier files into
  `~/.cache/zro/classifier/<version>/`. Progress is printed to stderr; later runs reuse the
  cache. If `XDG_CACHE_HOME` is set, it replaces `~/.cache`. When a new model version is released, the next `--local-auto` launch downloads it and
  deletes the old one. The model and runtime are not stored inside the `zro` package.
- **Fallback.** If the machine is unsupported, setup or download fails, the model cannot load,
  or the check is denied, zro prints the reason and continues with the normal gateway judge.
- `ZRO_CLASSIFIER_PYTHON` overrides the Python interpreter used for local auto mode
  (development only; it does not bypass the paid-plan artifact check).

---

## Supported coding agents

| Agent | Install | Notes |
| --- | --- | --- |
| [Claude Code](https://www.anthropic.com/claude-code) | `zro install claude` | Anthropic's coding agent |
| [Codex CLI](https://developers.openai.com/codex/) | `zro install codex` | OpenAI's terminal agent |
| [Codex App](https://developers.openai.com/codex/) | `zro install codex-app` | OpenAI's desktop app |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | `zro install dsh` | DeepSeek's plugin-based agent harness (Node 24.22.3+ or 26.13.1+) |
| [Kilo Code](https://kilocode.ai/) | `zro install kilo` | Kilo's terminal coding agent |
| [Nanocode](https://github.com/nanocodexyz/nanocode) | `zro install nanocode` | Rust agent on the Codex harness (macOS and Linux) |
| [Oh My Pi](https://ohmy.ai) | `zro install omp` | Power-user terminal agent |
| [OpenCode](https://opencode.ai) | `zro install opencode` | Open-source coding agent |
| [OpenCode 2](https://opencode.ai) | `zro install opencode2` | OpenCode 2.0 client/server agent |
| [Grok Build](https://x.ai) | `zro install grok` | xAI's coding agent |
| [Hermes](https://hermes-agent.nousresearch.com) | `zro install hermes` | Nous Research's agent |
| [OpenClaw](https://github.com/openclaw/openclaw) | `zro install openclaw` | Personal AI assistant |
| [Pi](https://github.com/earendil-works/pi) | `zro install pi` | Minimal coding agent |
| [Prime Agent](https://primeintellect.ai) | `zro install prime` | Prime Intellect's self-improving RLM agent |

Each adapter launches the installed tool as a child process with isolated, Zro-owned
configuration. Session files are temporary, except that Codex App and DeepSeek Harness use a persistent Zro-owned home.
Pass native tool arguments after `--` (for example `zro oc -- --help`). The last
tool/model pair is remembered and reopened with `zro again`.

---

## Usage

```bash
zro                         # interactive agent picker
zro claude                  # open directly on the default model
zro codex -m <model>        # choose a model for this session
zro omp -m <model>          # launch Oh My Pi through Zro
zro kilo -m <model>         # launch Kilo Code through Zro
zro oc -- --help            # short aliases + native tool arguments
zro again                   # reopen the last tool/model pair
zro models                  # readable model catalog
zro install claude@2.1.105  # pin an agent version
zro feedback                # send feedback to the Zro team
zro claude --dry-run        # secret-safe session preview
zro codex --json            # machine-readable preview
zro claude --inference-url https://gateway.example
                            # launch against an alternate inference gateway
```

---

## Pricing

Plans are spend-based with expected usage, so actual totals vary by model mix, prompt
shape, output length, and cache reads. [See the live pricing page](https://zro.moonmath.ai/pricing).

| Plan | Per month | Yearly | Expected usage |
| --- | --- | --- | --- |
| **Pro** | $20 | $16/mo | ~1B tokens |
| **Max** | $60 | $48/mo | ~5B tokens |

- Usage packs are available with or without a subscription and expire after 90 days.
- Monthly spend resets on the same calendar cadence for monthly and yearly subscribers.
- There are no prorated refunds on cancellation; access stays active to the end of the period.

---

## Safety

- Normal agent configs are never edited.
- Temporary session files live under `~/.cache/zro/sessions` and are removed when the agent exits.
- Kilo Code and Oh My Pi run with a temporary home and XDG profile; only sanitized
  preferences and safe assets are copied in. Provider credentials, MCP definitions, sessions,
  databases, dependency trees, and secret files stay outside the profile.
- Kilo and Oh My Pi telemetry, OTLP export, automatic updates, sharing, and remote control are
  disabled; model and MCP requests still go to the configured Zro endpoints.
- API keys are masked in human and JSON previews. `--dry-run` writes nothing and starts nothing.
- macOS, Linux, and Windows are supported.

See [SECURITY.md](SECURITY.md) for the security model and private vulnerability reporting.

---

## Contributing

Zro is a small, dependency-light TypeScript CLI (runtime deps: `json5` and `yaml`). Bug
reports, feature requests, and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

---

## License

Zro is licensed under the [MIT License](LICENSE).