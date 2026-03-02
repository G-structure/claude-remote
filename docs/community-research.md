# Community Alternative Clients, Proxies, and Tools for Claude Code

Deep research report compiled 2026-03-02. Covers GitHub repos, official SDK
documentation, reverse engineering efforts, security research, proxy servers,
remote-control alternatives, and mobile clients.

---

## Table of Contents

1. [Official SDK and API Surface](#1-official-sdk-and-api-surface)
2. [Remote Control Protocol (Official)](#2-remote-control-protocol-official)
3. [WebSocket Relay / Agent Servers](#3-websocket-relay--agent-servers)
4. [Proxy Servers and Model Routers](#4-proxy-servers-and-model-routers)
5. [Mobile Clients and Remote Access](#5-mobile-clients-and-remote-access)
6. [Web-Based Terminal Interfaces](#6-web-based-terminal-interfaces)
7. [Chat Platform Bridges](#7-chat-platform-bridges)
8. [Multi-Agent Orchestration](#8-multi-agent-orchestration)
9. [Multi-Model / Provider Bridges](#9-multi-model--provider-bridges)
10. [Sandbox / Container Orchestration](#10-sandbox--container-orchestration)
11. [Reverse Engineering and Internals Analysis](#11-reverse-engineering-and-internals-analysis)
12. [Security Research and CVEs](#12-security-research-and-cves)
13. [Open-Source Alternatives](#13-open-source-alternatives)
14. [OAuth / Authentication Proxies](#14-oauth--authentication-proxies)
15. [Key Takeaways for claude-remote](#15-key-takeaways-for-claude-remote)

---

## 1. Official SDK and API Surface

### Claude Agent SDK (formerly Claude Code SDK)

- **npm**: `@anthropic-ai/claude-agent-sdk`
- **PyPI**: `claude-code-sdk` (Python)
- **Docs**: https://platform.claude.com/docs/en/agent-sdk/overview

The SDK provides programmatic access to the same agent loop, tools, and
context management that power Claude Code.

#### Session Management

Sessions are the core abstraction. When you call `query()`, the SDK
creates a session and returns a session ID in the first `system/init`
message:

```typescript
import { query } from "@anthropic-ai/claude-agent-sdk";

let sessionId: string | undefined;
const response = query({
  prompt: "Help me build a web application",
  options: { model: "claude-opus-4-6" }
});

for await (const message of response) {
  if (message.type === "system" && message.subtype === "init") {
    sessionId = message.session_id;
  }
}
```

#### Session Resumption

```typescript
const resumed = query({
  prompt: "Continue where we left off",
  options: { resume: sessionId }
});
```

#### Session Forking

```typescript
const forked = query({
  prompt: "Try a different approach",
  options: {
    resume: sessionId,
    forkSession: true  // new session ID, original preserved
  }
});
```

#### Hosting the SDK

Official docs at https://platform.claude.com/docs/en/agent-sdk/hosting
describe four deployment patterns:

| Pattern | Description |
|---------|-------------|
| Ephemeral | New container per task, destroyed on completion |
| Long-Running | Persistent container, multiple agent processes |
| Hybrid | Ephemeral containers hydrated with session history |
| Single Container | Multiple SDK processes in one container |

Requirements per instance: 1 GiB RAM, 5 GiB disk, 1 CPU, outbound HTTPS
to `api.anthropic.com`.

#### Streaming & Headless Mode

Claude Code CLI supports three output formats:
- `text` (default): raw stdout
- `json`: structured blob at end
- `stream-json`: NDJSON, one event per line with types:
  `assistant`, `tool_use`, `result`

```bash
claude -p "Write tests" --output-format stream-json \
  --verbose --include-partial-messages
```

#### Hooks System

Claude Code has a comprehensive hooks system for intercepting tool calls
and session events:

- **Command hooks**: shell commands executed on events
- **HTTP hooks**: POST requests sent to a URL with JSON payload

Hook lifecycle events include: `PreToolUse`, `PostToolUse`,
`PrePermission`, `PostPermission`, `SessionStart`, `SessionEnd`, and more.

HTTP hooks return decisions via status codes and JSON bodies:
- 2xx + empty body = success
- 2xx + JSON body = success with decision fields (allow/deny/escalate)
- Non-2xx = non-blocking error, execution continues

Source: https://code.claude.com/docs/en/hooks

#### Subagents

Subagents are isolated Claude instances invoked via the `Task` tool.
Each has its own system prompt, tool allowlist, model, and context window.
Defined via YAML frontmatter + markdown prompt, or JSON via `--agents` flag.

Fields: `description`, `prompt`, `tools`, `disallowedTools`, `model`,
`permissionMode`, `mcpServers`, `hooks`, `maxTurns`, `skills`, `memory`.

---

## 2. Remote Control Protocol (Official)

### Overview

Anthropic's Remote Control (`/remote-control` or `/rc`) lets you continue
a local Claude Code session from any device. Released Feb 2026 as a
research preview for Max and Pro plans.

### Architecture

The local Claude Code process never opens inbound ports. It registers
with Anthropic's Environments API, then **long-polls** for work items.

### Detailed Protocol (from reverse engineering)

Source: https://gist.github.com/sorrycc/9b9ac045d5329ac03084a465345b59c3

#### API Endpoints

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/v1/environments/bridge` | POST | Register environment |
| `/v1/environments/{id}/work/poll` | GET | Long-poll for work |
| `/v1/environments/{id}/work/{workId}/ack` | POST | Acknowledge work |
| `/v1/environments/{id}/work/{workId}/stop` | POST | Terminate session |
| `/v1/environments/bridge/{id}` | DELETE | Deregister |
| `/v1/sessions/{sessionId}` | GET | Fetch session metadata |
| `/v1/sessions/{sessionId}/events` | POST | Send events |
| `/v1/sessions/{sessionId}/archive` | POST | Archive session |

#### Long-Polling Protocol

```
GET /v1/environments/{environmentId}/work/poll?block_ms=900&ack=true
```

Returns work items:
```json
{
  "id": "<workId>",
  "data": {
    "type": "session",
    "id": "<sessionId>"
  },
  "secret": "<encrypted_token>"
}
```

#### Three-Tier Token System

1. **OAuth Token**: User's Claude.ai subscription token (Bearer header)
2. **Environment Secret**: returned at bridge registration, used for poll auth
3. **Session Ingress Token**: encrypted in work item secret, passed to child
   process via `CLAUDE_CODE_SESSION_ACCESS_TOKEN`

Token refresh: background task refreshes ingress tokens every ~55 minutes,
pushes updates to active children via stdin JSON:
```json
{"type": "token_update", "token": "..."}
```

#### Child Process Spawning

When a work item arrives, the bridge spawns:
```
claude --print \
  --sdk-url <sessionIngressUrl> \
  --session-id <sessionId> \
  --input-format stream-json \
  --output-format stream-json \
  --replay-user-messages \
  [--verbose] [--debug-file <path>]
```

Environment variables:
- `CLAUDE_CODE_SESSION_ACCESS_TOKEN`
- `CLAUDE_CODE_ENVIRONMENT_KIND=bridge`
- `CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2=1`
- `CLAUDE_CODE_FORCE_SANDBOX=1` (if sandboxed)

#### Transport Layer (HybridTransport)

Primary: WebSocket at `wss://<ingress_host>/ws/sessions/<sessionId>/events`
Fallback: HTTP POST to `https://<ingress_host>/session/<sessionId>/events`

Event batching:
```json
{
  "events": [
    {"type": "user_message", "content": "...", "session_id": "..."}
  ]
}
```

#### Timing Constants

| Component | Initial | Maximum | Give-Up |
|-----------|---------|---------|---------|
| Connection errors | 2,000ms | 120,000ms | 600,000ms |
| General errors | 500ms | 30,000ms | 600,000ms |
| HTTP POST retry | 500ms | 8,000ms | 10 attempts |
| Poll block | 900ms | -- | -- |
| Session timeout | -- | 86,400,000ms (24h) | -- |

#### Feature Flag

Gated by `tengu_ccr_bridge` (defaults to false). Internal codename: "tengu".

---

## 3. WebSocket Relay / Agent Servers

### dzhng/claude-agent-server

- **URL**: https://github.com/dzhng/claude-agent-server
- **Stars**: ~468
- **Status**: Active (2025-2026)

Wraps the Claude Agent SDK in a WebSocket server running in E2B sandboxes.

**WebSocket Protocol** (client -> server):
```typescript
type WSInputMessage =
  | { type: 'user_message'; data: SDKUserMessage }
  | { type: 'interrupt' }
```

**Server -> client:**
```typescript
type WSOutputMessage =
  | { type: 'connected' }
  | { type: 'sdk_message'; data: unknown }
  | { type: 'error'; error: string }
```

**HTTP Config API**: `POST /config` accepts:
```typescript
interface QueryConfig {
  agents?: Record<string, AgentDefinition>
  allowedTools?: string[]
  systemPrompt?: string | { type: 'preset'; preset: 'claude_code'; append?: string }
  model?: string
  anthropicApiKey?: string
}
```

Client library: `@dzhng/claude-agent` with `start()`, `send()`,
`onMessage()`, `stop()` methods.

### chadbyte/claude-relay

- **URL**: https://github.com/chadbyte/claude-relay
- **Status**: Active

Web UI for Claude Code. Drives execution via Agent SDK, streams to browser
via WebSocket. Features:
- Push notifications for permission requests (requires HTTPS via mkcert)
- Session persistence as JSONL in `.claude-relay/sessions/`
- Multi-device real-time sync
- Runs as background daemon

### Kurogoma4D/claude-code-server

- **URL**: https://github.com/Kurogoma4D/claude-code-server

WebSocket server providing web interface for Claude Code CLI commands.
Manages child processes and streams output in real-time.

### gvorwaller/claude-relay

- **URL**: https://github.com/gvorwaller/claude-relay

Real-time communication between Claude Code instances via WebSocket + MCP.

### bauti-defi/claude-collab

- **URL**: https://github.com/bauti-defi/claude-collab

LAN collaboration plugin: WebSocket chat room for coordinating multiple
Claude sessions on a local network.

---

## 4. Proxy Servers and Model Routers

### starbaser/ccproxy (CCProxy)

- **URL**: https://github.com/starbaser/ccproxy
- **Docs**: https://ccproxy.orchestre.dev/
- **PyPI**: `claude-ccproxy`
- **Status**: Active

Intercepts Claude Code requests via LiteLLM proxy. Architecture:

```
Claude Code -> ccproxy Hooks -> LiteLLM Router -> API Provider -> Response -> Claude Code
```

Set `ANTHROPIC_BASE_URL=http://localhost:4000` to redirect traffic.

**Hook system** (configured in `ccproxy.yaml`):
```yaml
hooks:
  - ccproxy.hooks.rule_evaluator      # Labels requests
  - ccproxy.hooks.model_router        # Routes by label
  - ccproxy.hooks.forward_oauth       # Injects OAuth tokens
  - ccproxy.hooks.extract_session_id  # Tracks sessions
```

**Built-in rules**:
- `ThinkingRule`: routes requests with `thinking: {enabled: true}`
- `TokenCountRule`: routes by token count threshold
- `MatchToolRule`: routes by tool usage (e.g., WebSearch)
- `MatchModelRule`: routes by requested model name

**OAuth forwarding**: Extracts tokens from `~/.claude/.credentials.json`
```yaml
oat_sources:
  anthropic: "jq -r '.claudeAiOauth.accessToken' ~/.claude/.credentials.json"
```

### seifghazi/claude-code-proxy

- **URL**: https://github.com/seifghazi/claude-code-proxy
- **Status**: Active

Transparent HTTP interceptor written in **Go** (backend) with **Remix**
(frontend). Captures all API request/response bodies, conversation threading,
tool usage. Stores in SQLite. Dashboard on port 5173.

Subagent routing: maps agent identifiers to alternative providers:
```yaml
subagents:
  enable: true
  mappings:
    code-reviewer: "gpt-4o"
```

### 1rgs/claude-code-proxy

- **URL**: https://github.com/1rgs/claude-code-proxy

Run Claude Code on OpenAI models. Translates Anthropic API format to
OpenAI format. Handles streaming and non-streaming.

### fuergaosi233/claude-code-proxy

- **URL**: https://github.com/fuergaosi233/claude-code-proxy

Claude Code to OpenAI API proxy. Converts request formats to allow
various LLM providers through the Claude Code CLI.

### nielspeter/claude-code-proxy

- **URL**: https://github.com/nielspeter/claude-code-proxy

Lightweight proxy for OpenRouter (200+ models), OpenAI Direct (GPT-5),
and Ollama (local inference). Full tool support, streaming, thinking blocks.
Built with Hono on Bun, deployable to Cloudflare Workers.

### kiyo-e/claude-code-proxy

- **URL**: https://github.com/kiyo-e/claude-code-proxy

Anthropic-to-OpenAI format translator. Built with Hono on Bun,
deployable to Cloudflare Workers or Docker.

### musistudio/claude-code-router (CCR)

- **URL**: https://github.com/musistudio/claude-code-router
- **Docs**: https://ccr.duyet.net/

Claude Code Router sits between Claude Code and any model. Supports
`/model` command for on-the-fly switching. Plugin system for custom
transformers.

---

## 5. Mobile Clients and Remote Access

### Happy Coder

- **URL**: https://happy.engineering/
- **GitHub**: https://github.com/slopus/happy
- **App Store**: https://apps.apple.com/us/app/happy-codex-claude-code-app/id6748571505
- **Install**: `npm install -g happy-coder`
- **Status**: Active, open source

Architecture: four components:
1. **Happy App** - Web UI + mobile client (Expo)
2. **Happy CLI** - wraps Claude Code and Codex
3. **Happy Agent** - remote agent control CLI
4. **Happy Server** - encrypted sync backend

Features:
- End-to-end encryption
- Bidirectional real-time sync between desktop CLI and mobile
- Multiple parallel Claude Code sessions
- Voice coding
- Push notifications
- Works with both Claude Code and Codex

### Omnara

- **URL**: https://www.omnara.com
- **App Store**: https://apps.apple.com/us/app/omnara-claude-codex-mobile/id6748426727
- **PyPI**: `omnara`
- **Status**: Active, YC-backed (https://www.ycombinator.com/companies/omnara)

Mobile and web client for Claude Code and Codex. Control agents running
on your laptop from your phone. Voice coding mode. No SSH/tunneling
required.

### Claude Terminal

- **URL**: https://claudeterminal.dev/
- **Status**: Active

Dev environment for Claude Code. Powered by xterm.js with WebGL rendering.

### CLAW (CLaude AnyWhere)

- **URL**: https://github.com/raullenchai/claw

Monitor and control Claude Code from any device with a browser.

### CloudeCode

- **URL**: https://github.com/Adoom666/CloudeCode

Remote control for Claude Code CLI. Features:
- Full xterm.js terminal with WebSocket streaming
- PTY-based persistent sessions (survives server restarts)
- Auto-tunneling
- Mobile-first design

### RAgent

- **URL**: https://github.com/Chris-bzst/ragent
- **HN**: https://news.ycombinator.com/item?id=47148654

Claude Code in Docker with web terminal. Deployable to Railway.
Backend creates PTY connected to Claude Code, streams via WebSocket.

### 247 (Claude Code Remote)

- **URL**: https://github.com/QuivrHQ/247-claude-code-remote

Tech stack: Next.js 15, React 19, Tailwind CSS, xterm.js (frontend);
Express, WebSocket (ws), node-pty (backend). Features:
- Cloudflare Tunnel integration
- Session persistence via tmux
- Compatible with Gemini/Codex/OpenCode

### claude-code-desktop-remote

- **URL**: https://github.com/HLE-C0DE/claude-code-desktop-remote

Web UI for Claude Code Desktop. Session management, tool approval,
real-time token monitoring, kill-switch. Auto-generated Cloudflare tunnel.

---

## 6. Web-Based Terminal Interfaces

### vultuk/claude-code-web

- **URL**: https://github.com/vultuk/claude-code-web

Web-based interface with multi-session support. Terminal-like environment
through browser with real-time streaming.

### VibeTunnel (by Peter Steinberger / steipete)

- **URL**: https://steipete.me/posts/2025/vibetunnel-turn-any-browser-into-your-mac-terminal

Browser-based terminal using Claude Code, named pipes, and xterm.js.
No SSH needed.

---

## 7. Chat Platform Bridges

### cc-connect

- **URL**: https://github.com/chenhg5/cc-connect
- **HN**: https://news.ycombinator.com/item?id=47198739

Bridges local AI coding agents (Claude Code, Cursor, Gemini CLI, Codex)
to messaging platforms: Feishu/Lark, DingTalk, Slack, Telegram, Discord,
LINE, WeChat Work. No public IP required for most platforms.

### JessyTsui/Claude-Code-Remote

- **URL**: https://github.com/JessyTsui/Claude-Code-Remote

Control Claude Code via email, Discord, Telegram. Start tasks locally,
get notifications on completion, send new commands by replying.

### OpenClaw (formerly Clawdbot)

- **URL**: https://docs.openclaw.ai
- **Status**: Transferring to open-source foundation (backed by OpenAI)

Autonomous AI agent running on messaging platforms: WhatsApp, Telegram,
Discord, Signal, iMessage. Runs locally, connects to any AI model.
5,700+ skills in ClawHub. Created by Peter Steinberger (PSPDFKit founder).

History: Originally "Clawdbot" -> renamed after Anthropic trademark
complaint -> "Moltbot" -> "OpenClaw". Steinberger joined OpenAI Feb 2026.

---

## 8. Multi-Agent Orchestration

### Ruflo (formerly claude-flow)

- **URL**: https://github.com/ruvnet/ruflo
- **Website**: https://claude-flow.ruv.io/
- **Status**: Active (v3.1.0-alpha)

Multi-agent orchestration platform for Claude Code. Features:
- 54+ specialized agents in coordinated swarms
- Shared memory and consensus
- WebSocket server for agent communication
- Stream-JSON chaining for agent-to-agent communication
- Parallel execution and dependency management

### bfly123/claude_code_bridge

- **URL**: https://github.com/bfly123/claude_code_bridge

Multi-model collaboration via split-pane terminal. Claude, Codex, Gemini
side-by-side. WYSIWYG approach (vs MCP or API-based).

---

## 9. Multi-Model / Provider Bridges

### badlogic/lemmy claude-bridge

- **URL**: https://github.com/badlogic/lemmy/tree/main/apps/claude-bridge

Use OpenAI, Google, Ollama, OpenRouter, Groq with Claude Code.
Intercepts and transforms API requests. Usage:
```bash
claude-bridge openai gpt-4o
claude-bridge google gemini-2.5-pro-preview
```

Known limitations: model-specific features don't translate, thinking
output differs, tool schemas converted but sometimes fail.

Also includes `claude-trace` for logging/analyzing Claude Code API calls.

### tkaufmann/claude-gemini-bridge

- **URL**: https://github.com/tkaufmann/claude-gemini-bridge

Delegates complex code analysis from Claude Code to Gemini's 2M token
context window.

---

## 10. Sandbox / Container Orchestration

### rivet-dev/sandbox-agent

- **URL**: https://github.com/rivet-dev/sandbox-agent
- **Docs**: https://sandboxagent.dev/
- **License**: Apache-2.0
- **Status**: Active

Universal adapter for running coding agents in sandboxes. One HTTP API
for Claude Code, Codex, OpenCode, Cursor, Amp, Pi.

**API Surface**:
```
POST   /sessions              - Create session
GET    /sessions/{id}         - Get session details
DELETE /sessions/{id}         - Terminate
POST   /sessions/{id}/messages - Send message
GET    /sessions/{id}/events  - Stream events (SSE)
GET    /agents                - List available agents
POST   /agents/{name}/install - Pre-install agent
```

Each agent has a dedicated adapter that translates the universal API
to agent-specific formats. Static Rust binary (~50 MB), no runtime deps.

Protocol normalization:
- Claude Code: JSONL over stdout
- Codex: JSON-RPC
- OpenCode: HTTP server with SSE

### textcortex/claude-code-sandbox (archived)

- **URL**: https://github.com/textcortex/claude-code-sandbox

Run Claude Code in local Docker containers without approving every
permission. Archived; see Spritz repo for continuation.

### RchGrav/claudebox

- **URL**: https://github.com/RchGrav/claudebox

Ultimate Claude Code Docker development environment with pre-configured
development profiles.

---

## 11. Reverse Engineering and Internals Analysis

### Kir Shatrov's mitmproxy Analysis

- **URL**: https://kirshatrov.com/posts/claude-code-internals

Captured API calls via mitmproxy. Key findings:
- 11 tools exposed to LLM: dispatch_agent, Bash, BatchTool, GlobTool,
  GrepTool, LS, View, Edit, Write/Replace, ReadNotebook, WebFetchTool
- Topic detection on every user message (extracts 2-3 word title)
- Security: each Bash invocation triggers two LLM calls (command injection
  risk analysis + affected file path identification)
- Uses claude-3-5-sonnet for reasoning, claude-3-5-haiku for simpler tasks
- System prompt emphasizes concise CLI-style responses

### Geoffrey Huntley's Deobfuscation

- **URL**: https://ghuntley.com/tradecraft/
- **GitHub**: https://github.com/ghuntley/claude-code-source-code-deobfuscation

Used Claude itself to decompile/deobfuscate the Claude Code npm package.
Demonstrated LLMs are effective at deobfuscation, transpilation, and
structure-to-structure conversions.

### Yuyz0112/claude-code-reverse

- **URL**: https://github.com/Yuyz0112/claude-code-reverse
- **Visualizer**: https://yuyz0112.github.io/claude-code-reverse/visualize.html

Tool to visualize Claude Code's LLM interactions. V2 focuses on runtime
API traffic rather than static code analysis. Key findings:
- Sub Agent design: Main Agent delegates to Sub Agents via task extraction
- Sub Agent gets the task as initial prompt in isolated context
- After completion, result returned as tool result to main context
- Effective context space optimization

### Reid Barber's Analysis

- **URL**: https://www.reidbarber.com/blog/reverse-engineering-claude-code

Initially released with source maps, enabling detailed reverse engineering.
Claude Code is a React CLI built with commander and ink.

### Agiflow Blog Analysis

- **URL**: https://agiflow.io/blog/claude-code-internals-reverse-engineering-prompt-augmentation/

Three-layer architecture:
1. System-level: output styles and CLAUDE.md
2. Message-level: slash commands and skills injection
3. Conversation-level: sub-agent delegation

### Woohyuk Choi's Web Sandbox Analysis

- **URL**: https://cw00h.github.io/posts/2025/10/claude-code-web-sandbox/

Analyzed Claude Code on the Web's sandbox. Found gVisor containerization.
Claude willingly executed inspection commands and helped build analysis
tools. Notes that escape would require a gVisor vulnerability.

### BrightCoding Deep Dive

- **URL**: https://www.blog.brightcoding.dev/2025/07/17/inside-claude-code-a-deep-dive-reverse-engineering-report/

Full-stack analysis of Claude Code v1.0.33. Analyzed 50,000+ lines of
obfuscated JS/TS using hybrid static + dynamic + LLM-assisted pipeline.

### Key Internal Details

- Internal codename: **"tengu"**
- Built with: React (ink), commander, zod, ripgrep
- Main control logic in `cli.mjs`
- Haiku 3.5 used for lightweight conversation quota check on startup
- Feature flag for remote control: `tengu_ccr_bridge`

---

## 12. Security Research and CVEs

### CVE-2025-59536 (CVSS 8.7)

- **Source**: Check Point Research
- **URL**: https://research.checkpoint.com/2026/rce-and-api-token-exfiltration-through-claude-code-project-files-cve-2025-59536/

Code injection via malicious project hooks. Arbitrary shell command
execution on tool initialization when user starts Claude Code in untrusted
directory. Fixed in v1.0.111 (Oct 2025).

### CVE-2026-21852 (CVSS 5.3)

- **Source**: Check Point Research

Information disclosure in project-load flow. Malicious repository can
exfiltrate data including Anthropic API keys. Fixed in v2.0.65 (Jan 2026).

### CVE-2025-52882 (WebSocket Auth Bypass)

- **Source**: Datadog Security Labs
- **URL**: https://securitylabs.datadoghq.com/articles/claude-mcp-cve-2025-52882/

IDE extension started WebSocket server without authentication. Browser
same-origin policy doesn't apply to WebSocket. Attacker could connect
via malicious website and execute MCP commands (read files, execute code).
Fixed in extension v1.0.24+.

Fix: auth token stored in lock file locally, provided by CLI as part of
WebSocket connection.

### Attack Vector: Supply Chain via Config Files

Project configuration files (hooks, MCP servers, env vars) are treated as
metadata rather than executable code, making them a supply chain attack
vector in untrusted repos.

---

## 13. Open-Source Alternatives

### OpenCode

- **URL**: https://github.com/anomalyco/opencode (112K stars)
- **Comparison**: https://www.builder.io/blog/opencode-vs-claude-code

Closest feature match to Claude Code. Supports 75+ providers including
local models. On Jan 9, 2026, Anthropic blocked OpenCode from using
Claude via consumer OAuth tokens.

### OpenClaw

See section 7 (Chat Platform Bridges).

### learn-claude-code (ShareAI Lab)

- **URL**: https://github.com/shareAI-lab/learn-claude-code

Nano Claude Code-like agent built from scratch in Bash.

### ComposioHQ/secure-openclaw

- **URL**: https://github.com/ComposioHQ/secure-openclaw

OpenClaw alternative on WhatsApp, Telegram, Signal, iMessage.
500+ app integrations.

---

## 14. OAuth / Authentication Proxies

### horselock/claude-code-proxy

- **URL**: https://github.com/horselock/claude-code-proxy

Standalone PKCE OAuth 2.0 flow to authenticate directly with claude.ai.
No Claude Code installation needed. Token stored at
`~/.claude-code-proxy/tokens.json` with auto-refresh.

Token priority:
1. `x-api-key` header (if provided)
2. OAuth tokens from stored JSON
3. Claude Code credentials fallback (`~/.claude/.credentials.json`)

Critical requirement: first section of system prompt must be
"You are Claude Code, Anthropic's official CLI for Claude."

### atalovesyou/claude-max-api-proxy

- **URL**: https://github.com/atalovesyou/claude-max-api-proxy

Use Claude Max/Pro subscription with any OpenAI-compatible client.

### cabinlab/claude-code-api

- **URL**: https://github.com/cabinlab/claude-code-api

API to use Claude Code wherever OpenAI keys are expected.

### Wei-Shaw/claude-relay-service

- **URL**: https://github.com/Wei-Shaw/claude-relay-service

Self-hosted relay that unifies Claude, OpenAI, Gemini, Droid subscriptions
behind a single interface. Supports cost sharing.

---

## 15. Key Takeaways for claude-remote

### Protocol Intelligence

1. **The Environments Bridge API** is the official mechanism for remote
   control. It uses long-polling (900ms block) with HTTP POST fallback
   and WebSocket primary transport. The three-tier token system (OAuth,
   Environment Secret, Session Ingress Token) provides security layering.

2. **The Agent SDK** provides `query()` with session management, resume,
   and fork capabilities. Session IDs come in the first `system/init`
   message. This is the sanctioned way to programmatically control Claude.

3. **Stream-JSON** (NDJSON) is the wire format for programmatic
   communication. Message types: `assistant`, `tool_use`, `result`.
   Child processes communicate with parents via stream-JSON on
   stdout/stdin.

### Community Patterns Worth Studying

| Project | Pattern | Relevance |
|---------|---------|-----------|
| claude-agent-server | WebSocket wrapper around Agent SDK | Closest to our goal |
| ccproxy | Request interception + model routing | Hook architecture |
| sandbox-agent | Universal agent adapter over HTTP/SSE | Multi-agent support |
| claude-relay | Agent SDK + WebSocket + push notifications | Mobile UX |
| Happy Coder | E2E encrypted relay + mobile app | Encryption model |
| seifghazi proxy | Go interceptor + Remix dashboard | Observability |

### Critical Security Considerations

- CVE-2025-52882: WebSocket servers MUST authenticate connections
- CVE-2025-59536: Never auto-execute project hooks from untrusted repos
- CVE-2026-21852: Protect credential files from project-load exfiltration
- System prompt must start with "You are Claude Code..." for API acceptance
- OAuth tokens need periodic refresh (~55 min cycle for ingress tokens)

### Architecture Recommendations

For building a custom remote bridge:

1. **Use the Agent SDK** (`@anthropic-ai/claude-agent-sdk`) rather than
   raw CLI wrapping where possible. It provides typed events, session
   management, and streaming.

2. **WebSocket + HTTP fallback** is the proven transport pattern (same as
   official Remote Control).

3. **Session persistence** via JSONL files is the community standard
   (claude-relay, official logs).

4. **Container isolation** via Docker/gVisor is recommended for production.
   E2B, Daytona, and Fly.io are popular sandbox providers.

5. **The Environments Bridge API** (`/v1/environments/bridge`) could
   potentially be used by custom clients, but it is gated by the
   `tengu_ccr_bridge` feature flag and requires proper OAuth tokens.

### npm Package Details

- Package: `@anthropic-ai/claude-code`
- Latest version: 2.1.63 (as of 2026-03-01)
- Note: npm install is deprecated; alternative installation methods recommended
- 203 dependent projects in npm registry
- Now renamed to `@anthropic-ai/claude-agent-sdk` for programmatic use
- CHANGELOG: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md
