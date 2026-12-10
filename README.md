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

### Alternate inference URL and no-auth mode

Point inference at another OpenAI-compatible gateway with `--inference-url` or
`ZRO_INFERENCE_URL`. A root URL or one ending in `/v1` both work; trailing slashes are
normalized.

```bash
zro claude --inference-url https://gateway.example
ZRO_INFERENCE_URL=https://gateway.example zro codex
```

Precedence is `--inference-url` > `ZRO_INFERENCE_URL` > `ZRO_ENDPOINT_ROOT` >
`https://zro.moonmath.ai`. The override only changes inference traffic; login, the
authenticated catalog, feedback, and MCP stay on `ZRO_AUTH_URL` / `ZRO_ENDPOINT_ROOT`.

For an inference endpoint with no authentication and no Zro account, add `--no-auth` or
set `ZRO_NO_AUTH=1`. No-auth mode requires an explicit `--inference-url` or
`ZRO_INFERENCE_URL`.

```bash
zro claude --no-auth --inference-url https://gateway.example
zro models --no-auth --inference-url https://gateway.example
ZRO_NO_AUTH=1 ZRO_INFERENCE_URL=https://gateway.example zro status
```

In no-auth mode the CLI skips login and API-key checks, sends no `Authorization`
headers, and uses a fixed non-secret placeholder key only where an agent requires a
non-empty value. Public model metadata comes from the main webapp
(`/api/cli/models/public`) and is intersected with the gateway's live `/v1/models`
list, so `zro models` only shows models the gateway can serve. That metadata is cached
separately at `~/.cache/zro/model-catalog-public.json`. The Zro MCP server is omitted
from every agent config unless `ZRO_MCP_URL` points at one that also needs no
authentication, such as a dedicated gateway's `/mcp/zro`; it is then configured
without credentials. `zro feedback` is unavailable in this mode.

```bash
ZRO_NO_AUTH=1 ZRO_INFERENCE_URL=https://gateway.example \
  ZRO_MCP_URL=https://gateway.example/mcp/zro zro claude
```

### End-to-end encrypted prompts (beta)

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

---

## Supported coding agents

| Agent | Install | Notes |
| --- | --- | --- |
| [Claude Code](https://www.anthropic.com/claude-code) | `zro install claude` | Anthropic's coding agent |
| [Codex CLI](https://developers.openai.com/codex/) | `zro install codex` | OpenAI's terminal agent |
| [Codex App](https://developers.openai.com/codex/) | `zro install codex-app` | OpenAI's desktop app |
| [Codex Security](https://github.com/openai/codex-security) | `zro install codex-security` | OpenAI's vulnerability scanner (needs Python 3.10+) |
| [Kilo Code](https://kilocode.ai/) | `zro install kilo` | Kilo's terminal coding agent |
| [Oh My Pi](https://ohmy.ai) | `zro install omp` | Power-user terminal agent |
| [OpenCode](https://opencode.ai) | `zro install opencode` | Open-source coding agent |
| [OpenCode 2](https://opencode.ai) | `zro install opencode2` | OpenCode 2.0 client/server agent |
| [Grok Build](https://x.ai) | `zro install grok` | xAI's coding agent |
| [Hermes](https://hermes-agent.nousresearch.com) | `zro install hermes` | Nous Research's agent |
| [OpenClaw](https://github.com/openclaw/openclaw) | `zro install openclaw` | Personal AI assistant |
| [Pi](https://github.com/earendil-works/pi) | `zro install pi` | Minimal coding agent |
| [Prime Agent](https://primeintellect.ai) | `zro install prime` | Prime Intellect's self-improving RLM agent |

Each adapter launches the installed tool as a child process with isolated, Zro-owned
configuration. Session files are temporary; Codex App uses a persistent Zro-owned home.
Pass native tool arguments after `--` (for example `zro oc -- --help`). The last
tool/model pair is remembered and reopened with `zro again`.

### Codex Security

```bash
zro cs scan .                         # scan the current repository with the default Zro model
zro cs -m glm-5.3 -- scan . --json    # flags zro also uses (--json, --dry-run) go after --
zro cs scans list                     # saved scans and reports
```

- `scan`, `policy`, `scan-components` and `bulk-scan` get `--codex 'profile="zro"' --model <model>`
  added, and `validate`, `patch` and `verify-fix` (which reject profiles) get the Zro provider as
  `--codex` overrides, so they run on Zro instead of OpenAI. Put codex-security options after the
  command (`zro cs -- scan . --json`); other leading options are refused. `--host`, `--records`,
  `--resume-pr` and `validate --scan` reject added options, so they pass through unchanged.
- `OPENAI_API_KEY` and `CODEX_API_KEY` are blanked for the session; no OpenAI sign-in is used.
- Scan history and reports persist in `~/.config/zro/codex-security` (the
  `CODEX_SECURITY_STATE_DIR`). `zro logout` leaves them; delete that directory to clear them.
- `dedupe` needs OpenAI embeddings, which Zro does not serve, and `install-hook` writes a hook that
  runs codex-security without zro, so zro refuses both. For a pre-commit scan, put
  `zro cs -- scan . --working-tree --fail-on-severity high` in `.git/hooks/pre-commit`.
- `--max-cost` needs a priced model, so it is rejected for Zro models. Use `--max-time`.
- Scans started with `--e2ee` save the `zro-e2ee` profile. Outside `--e2ee` that profile points
  at a closed local port, so `scans rerun` of such a scan fails instead of sending code
  unencrypted; rerun it with `zro cs --e2ee`.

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
zro claude --no-auth --inference-url https://gateway.example
                            # launch against a no-auth inference endpoint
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