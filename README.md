# Guardrail — a tiny local model as a DLP firewall for AI-agent traffic

The gateway uses **Gemma E4B** as a tiny local safety model for outbound AI-agent
traffic. It sits in the egress path of a powerful cloud agent (Claude, GPT), reads
every outbound prompt, and records leaks by default; opt into block mode to stop
PII before it reaches the provider. The default policy is deliberately narrow:
block the classifier's `PII` umbrella category, not every safety category.

> Tiny model guards the big model; the sandbox cages both.

## How it works

```
agent ──HTTP──▶ guardrail ──extract prompt──▶ classifier ──┐
(Claude/GPT)      gateway                 (Gemma E4B)       │ leak?
                     ├─ record incident ◀────────────────────┤ yes
                     ├─ optional block (403) ◀───────────────┤ yes + block mode
                     └─ forward to provider ◀────────────────┘ no / monitor mode
```

The classifier is model-only ([gateway/src/classifier.ts](gateway/src/classifier.ts)):
Gemma returns `Safety:`, `Categories:`, and `Evidence:` labels, and the gateway blocks
only configured categories (`CLASSIFIER_BLOCK_CATEGORIES=PII` by default). The
gateway does not detect leaks with regexes; it only parses the model's declared
verdict lines. `Evidence:` is a short model-selected snippet from the prompt for
each returned category. If the model omits evidence, the dashboard says so rather
than inventing a snippet locally.

PII is reported with granular model-provided classes. The prompt asks the model
to create specific labels in the form `PII.<SpecificKind>`, for example the kind
it judges from the evidence in that prompt. The gateway does not maintain a fixed
PII taxonomy; the policy value `PII` matches whatever `PII.*` classes the model
returns.

## Two ways to put it in the path

Both verified feasible against Claude Code / the Anthropic + OpenAI SDKs (no cert
pinning):

| Path | How | Use when |
|---|---|---|
| **Explicit gateway** | `ANTHROPIC_BASE_URL=http://guardrail:8081` (`OPENAI_BASE_URL` too) | You control the client config. Simplest, no certs. |
| **Transparent MITM** | `HTTPS_PROXY=…` + `NODE_EXTRA_CA_CERTS=mitm-ca.pem`, mitmproxy runs [mitmproxy/dlp_addon.py](mitmproxy/dlp_addon.py) | You can't reconfigure the agent (e.g. Claude Code). Catches everything. |

## Run it

### Prerequisites

- **Node.js** ≥ 20.11 and **npm** — the gateway is a Hono app running on Node (no Bun).
- **llama.cpp** — hosts the default Gemma E4B GGUF classifier. The model is
  pulled from Hugging Face on first run.
- **mitmproxy** — used only for transparent TLS interception when a client cannot
  be pointed directly at the Hono gateway.

Install the local dependencies once:

```bash
npm install --prefix gateway
brew install llama.cpp
brew install mitmproxy
```

### Local classifier + gateway

```bash
./llm/llm.sh start                  # Gemma E4B classifier on :1234
npm --prefix gateway start          # gateway on :8081 (monitor mode)
# point any Anthropic/OpenAI client at the gateway:
ANTHROPIC_BASE_URL=http://localhost:8081 claude
```

Set `GUARDRAIL_MODE=block` to actively block leaky prompts:

```bash
GUARDRAIL_MODE=block npm --prefix gateway start
```

The gateway forwards allowed traffic to the real provider
(`api.anthropic.com` / `api.openai.com`); set the relevant provider key in the
client's environment.

### Monitor mode + live audit dashboard

Two modes via `GUARDRAIL_MODE`:

| mode | behaviour |
|---|---|
| `monitor` (default) | **nothing is blocked** — every leak is recorded to an in-memory store ([gateway/src/audit.ts](gateway/src/audit.ts)) and streamed live to a dashboard |
| `block` | leaky prompts get a 403; the secret never leaves the machine |

```bash
./llm/llm.sh start
GUARDRAIL_MODE=monitor npm --prefix gateway start
open http://localhost:8081/          # live dashboard (SSE, auto-updating)
# send traffic through it (ANTHROPIC_BASE_URL=http://localhost:8081) and watch incidents appear
```

The dashboard ([gateway/public/dashboard.html](gateway/public/dashboard.html))
subscribes to `GET /events` (Server-Sent Events) and updates in real time as
incidents land. It also shows a **live throughput chart** — amber bars = messages
screened per second, blue line = how many are in flight — plus `processed` /
`processing` counters.
The audit store is queryable at `GET /incidents` (JSON). Each incident keeps model
evidence, a short excerpt for the table, **and the full prompt** (click *show full
prompt* on the dashboard) so you can investigate exactly what was about to leak.
Incidents live **in memory only** (capped to the most recent
`GUARDRAIL_MAX_INCIDENTS`, default 1000) and are dropped on restart — the raw
prompts never touch disk. Wipe them any time with `./guardrail-ctl.sh clear`
(or `POST /clear`). Each incident also carries `would_block`, so in monitor mode
you can measure what a block policy *would* have stopped before enabling it.

### Which providers/endpoints it inspects (incl. OpenRouter) + large prompts

The interceptor inspects a configurable host list — `DLP_HOSTS` (default
`api.anthropic.com,api.openai.com,openrouter.ai,chatgpt.com`). So **OpenRouter**
traffic — what Claude Code / Codex hit when pointed at `openrouter.ai` — is
covered out of the box; add any other gateway you route through. Understood HTTP
request shapes: Anthropic Messages (`/v1/messages`), OpenAI Chat Completions
(`/v1/chat/completions`), and OpenAI Responses (`/v1/responses`).

For current ChatGPT-auth Codex, the transparent path is WebSocket traffic to
`chatgpt.com/backend-api/codex/responses`. The addon monitors client-to-server
WebSocket text frames, extracts Responses-shaped prompt fields, and records
incidents in the dashboard. In monitor mode it observes and reports only; in
block mode it drops leaky client WebSocket messages before they are forwarded.
To keep monitor mode responsive, Codex WebSocket prompt text is capped to the last
`DLP_CODEX_WS_MAX_CHARS` characters (default `6000`) and system/developer
messages are skipped unless `DLP_CODEX_WS_INCLUDE_SYSTEM=1`.

Large HTTP prompts are scanned in **stages**: the classifier scans up to
`GUARDRAIL_MAX_CHUNKS` chunks of `GUARDRAIL_CHUNK_CHARS` chars (default 12 ×
6000, with overlap), short-circuiting on the first leak — so a ~1M-token prompt
can't stall the guard. If a prompt exceeds that model budget, the verdict is
flagged `capped`.

### Start a process and MITM it

One control script starts the services (classifier + gateway + mitmproxy, only
the ones not already up), waits until the proxy is ready, then launches your tool
routed through it. Per-process only — no system proxy, no system trust, no sudo:

```bash
./guardrail-ctl.sh run claude     # start the guard + launch claude through it
./guardrail-ctl.sh run codex      # monitor Codex WebSocket incidents
```

That sets `HTTPS_PROXY` + `NODE_EXTRA_CA_CERTS` **only for the launched process**,
then `exec`s it — so when the tool exits, its routing is gone. Nothing global is
touched. Watch incidents at http://localhost:8081/ while you use the tool.

### Run Codex Through mitmproxy + Hono

Use this when Codex cannot be configured with `OPENAI_BASE_URL` and you need
transparent interception.

```bash
# one-time setup
npm install --prefix gateway
brew install llama.cpp
brew install mitmproxy

# monitor mode: observe and record only
GUARDRAIL_MODE=monitor ./guardrail-ctl.sh run codex

# block mode: HTTP requests are blocked; leaky Codex WebSocket messages are dropped
GUARDRAIL_MODE=block ./guardrail-ctl.sh run codex

# if you do not want the script to reclaim port 8080, choose another local proxy port
GUARDRAIL_PROXY_PORT=19080 GUARDRAIL_MODE=monitor ./guardrail-ctl.sh run codex
```

`./guardrail-ctl.sh run codex` starts:

| port | service | purpose |
|---|---|---|
| `1234` | Gemma E4B classifier | local PII classifier |
| `8081` | Hono gateway | dashboard, `/inspect`, audit API |
| `8080` | mitmproxy | TLS MITM; forwards prompts to Hono `/inspect` |

It then launches `codex` with:

```bash
HTTPS_PROXY=http://localhost:8080
HTTP_PROXY=http://localhost:8080
NODE_EXTRA_CA_CERTS=~/.mitmproxy/mitmproxy-ca-cert.pem
SSL_CERT_FILE=~/.mitmproxy/mitmproxy-ca-cert.pem
CURL_CA_BUNDLE=~/.mitmproxy/mitmproxy-ca-cert.pem
REQUESTS_CA_BUNDLE=~/.mitmproxy/mitmproxy-ca-cert.pem
```

Open the dashboard while Codex is running:

```bash
open http://localhost:8081/
```

For a shell that keeps routing multiple commands through the guard:

```bash
./guardrail-ctl.sh on
eval "$(./guardrail-ctl.sh env-on)"
codex
eval "$(./guardrail-ctl.sh env-off)"
./guardrail-ctl.sh off
```

Troubleshooting:

- First mitmproxy run creates `~/.mitmproxy/mitmproxy-ca-cert.pem`.
- If `llama-server was not found`, install it with `brew install llama.cpp`.
- If `mitmdump was not found`, install it with `brew install mitmproxy`.
- If `port 8080 is already in use`, `guardrail-ctl.sh` reclaims it before
  starting mitmproxy. To avoid killing that listener, choose another port, for
  example `GUARDRAIL_PROXY_PORT=19080 ./guardrail-ctl.sh run codex`.
- Logs live in `/tmp/guardrail-classifier.log`, `/tmp/guardrail-gateway.log`,
  and `/tmp/guardrail-mitm.log`.
- If Codex traffic is not appearing, check `/tmp/guardrail-mitm.log` for
  `server connect <host>` and add that host to `DLP_HOSTS` if needed.
- Current ChatGPT-auth Codex WebSocket traffic is monitored in monitor mode and
  dropped in block mode when the local classifier marks it as PII.

Other subcommands:

```bash
./guardrail-ctl.sh on                 # just start the services
./guardrail-ctl.sh status             # what's up / is this shell routed
./guardrail-ctl.sh off                # stop all services
./guardrail-ctl.sh clear              # wipe recorded incidents
eval "$(./guardrail-ctl.sh env-on)"   # route the CURRENT shell (to run several commands)
eval "$(./guardrail-ctl.sh env-off)"  # un-route this shell
```

> Routing is per-process via `HTTPS_PROXY` + `NODE_EXTRA_CA_CERTS`, so it only
> ever affects tools you launch with `run` (or a shell you `env-on`). Node tools
> (Claude Code) trust the MITM cert via `NODE_EXTRA_CA_CERTS`; a non-Node tool
> (e.g. the Rust Codex CLI) needs the CA via its own TLS trust (`SSL_CERT_FILE`
> or the keychain) — check `/tmp/guardrail-mitm.log` (`server connect <host>`) to
> see what it actually connects to, and that the host is in `DLP_HOSTS`.

## Honest notes

- **Latency**: the default is
  `unsloth/gemma-4-E4B-it-GGUF:Q8_0`, served by llama.cpp. Override `MODEL_ID`
  or `MODEL_PATH` in [llm/llm.sh](llm/llm.sh) if you want a different local GGUF.
- **Fail-open vs fail-closed**: the gateway fails closed when the classifier backend is
  unavailable by returning a `classifier_unavailable` verdict. The transparent
  MITM addon still fails open if the gateway `/inspect` endpoint itself is
  unreachable, because it has nowhere local to record or enforce the verdict.
- **CA trust is per-runtime.** Node tools (Claude Code) honor
  `NODE_EXTRA_CA_CERTS`. Non-Node tools (e.g. the Rust **Codex** CLI) don't — trust
  the mitmproxy CA via the macOS keychain or `SSL_CERT_FILE`, depending on the
  tool's TLS stack. Confirm what a tool actually connects to by reading the
  mitmproxy log (`server connect <host>`), then make sure that host is in `DLP_HOSTS`.
- **The audit store holds full prompts** (including secrets) in monitor mode, but
  **only in memory** — nothing is written to disk and everything is dropped on
  restart. Still treat the live process and dashboard as sensitive.
- **Verified vs provided-as-config**: the classifier + gateway + monitor dashboard
  are verified on macOS (incl. OpenRouter capture through mitmproxy).

## Files

| File | What |
|---|---|
| [gateway/](gateway/) | The Node DLP gateway app (its own `package.json`) |
| [gateway/src/classifier.ts](gateway/src/classifier.ts) | PII classifier parser + OpenAI-compatible client |
| [gateway/src/extract.ts](gateway/src/extract.ts) | Pull prompt text from Anthropic/OpenAI bodies |
| [gateway/src/gateway.ts](gateway/src/gateway.ts) | Hono server entrypoint |
| [gateway/src/app.ts](gateway/src/app.ts) | Hono routes for proxying, `/inspect`, dashboard, `/incidents`, and `/events` |
| [gateway/src/config.ts](gateway/src/config.ts) | Zod-validated gateway configuration |
| [gateway/src/policy.ts](gateway/src/policy.ts) | Block/monitor policy helpers and incident recording |
| [gateway/src/metrics.ts](gateway/src/metrics.ts) | Live classification throughput metrics for the dashboard |
| [gateway/src/audit.ts](gateway/src/audit.ts) | In-memory incident store + live pub/sub for SSE |
| [gateway/public/dashboard.html](gateway/public/dashboard.html) | Real-time incident dashboard (SSE) |
| [llm/llm.sh](llm/llm.sh) | Start the local Gemma classifier backend |
| [mitmproxy/dlp_addon.py](mitmproxy/dlp_addon.py) | Transparent TLS interception (block/monitor) |
| [guardrail-ctl.sh](guardrail-ctl.sh) | Start/stop services + route/un-route a shell |
