# Claude Code Remote Control & Remote Session: Comprehensive Web Research

**Date**: 2026-03-01
**Scope**: Official documentation, reverse-engineered protocol details, community projects, security analysis

---

## Table of Contents

1. [Official Remote Control Feature](#1-official-remote-control-feature)
2. [Environments Bridge API (Reverse-Engineered)](#2-environments-bridge-api-reverse-engineered)
3. [HybridTransport Protocol](#3-hybridtransport-protocol)
4. [Session Lifecycle & Polling](#4-session-lifecycle--polling)
5. [Claude Code on the Web & Teleportation](#5-claude-code-on-the-web--teleportation)
6. [Headless / Agent SDK Protocol](#6-headless--agent-sdk-protocol)
7. [Security Model](#7-security-model)
8. [Community & Third-Party Projects](#8-community--third-party-projects)
9. [Claude Code Internals (Reverse-Engineered)](#9-claude-code-internals-reverse-engineered)
10. [Known Issues & Limitations](#10-known-issues--limitations)
11. [Sources](#11-sources)

---

## 1. Official Remote Control Feature

### Overview

Released February 24, 2026 as a research preview. Remote Control connects `claude.ai/code` or the Claude mobile app (iOS/Android) to a Claude Code session running on the user's local machine. The local CLI does all execution; the web/mobile UI is a thin relay window.

### Requirements

- **Subscription**: Max plan required (Pro plan support announced as coming soon). API keys not supported.
- **Authentication**: Must be logged in via `claude` + `/login` through claude.ai.
- **Workspace trust**: Must have accepted workspace trust dialog in the project directory.

### Starting a Session

**New session (standalone bridge)**:
```bash
claude remote-control
```
Flags: `--verbose`, `--sandbox` / `--no-sandbox`, `--debug-file <path>`, `--session-timeout <seconds>` (default 24h)

CLI aliases: `remote-control`, `rc`, `remote`, `sync`, `bridge`

**From existing REPL (in-REPL bridge)**:
```
/remote-control
```
Alias: `/rc`

### Connecting from Another Device

Three methods:
1. Open the session URL directly in a browser (goes to `claude.ai/code`)
2. Scan QR code (press spacebar in terminal to toggle display)
3. Open `claude.ai/code` or Claude mobile app; find session by name in session list

### Auto-Enable

Set via `/config` -> "Enable Remote Control for all sessions" -> `true`

### Connection Architecture

- **Outbound HTTPS only** -- no inbound ports opened on the user's machine
- All traffic through Anthropic API over TLS
- Multiple short-lived credentials, each scoped to a single purpose, expiring independently
- One remote session per CLI instance

### Limitations

- One remote connection per Claude Code instance
- Terminal must stay open (process must remain running)
- ~10-minute network outage causes session timeout
- Not available on Team or Enterprise plans

---

## 2. Environments Bridge API (Reverse-Engineered)

Source: GitHub gist `sorrycc/9b9ac045d5329ac03084a465345b59c3` documenting implementation details extracted from Claude Code source.

### API Endpoints

Base URL: OAuth config `BASE_API_URL` (HTTPS enforced)

| Endpoint | Method | Purpose |
|---|---|---|
| `/v1/environments/bridge` | POST | Register bridge environment |
| `/v1/environments/{id}/work/poll` | GET | Long-poll for work items |
| `/v1/environments/{id}/work/{workId}/ack` | POST | Acknowledge work receipt |
| `/v1/environments/{id}/work/{workId}/stop` | POST | Stop work item |
| `/v1/environments/bridge/{id}` | DELETE | Deregister environment |
| `/v1/sessions/{id}` | GET | Retrieve session details |
| `/v1/sessions/{id}/archive` | POST | Archive completed session |
| `/v1/sessions/{id}/events` | POST | Send permission response events |

### Authentication Headers

```
Authorization: Bearer {accessToken}
anthropic-version: 2023-06-01
anthropic-beta: environments-2025-11-01
x-environment-runner-version: 2.1.52
Content-Type: application/json
```

Token auto-refresh on 401 via `refreshOAuthToken()`.

### Registration Flow

1. `POST /v1/environments/bridge` with `machine_name`, `directory`, `branch`, `git_repo_url`
2. Returns `environment_id` and `environment_secret`
3. `environment_secret` used for polling authentication

### Work Item Format

**Poll response**:
```json
{
  "id": "workId",
  "data": {
    "type": "session|healthcheck",
    "id": "sessionId"
  },
  "secret": "{encrypted_work_secret}"
}
```

**Decoded work secret**:
```json
{
  "session_ingress_token": "access_token_for_ingress"
}
```

### Control Messages

**Control request (received from web UI)**:
```json
{
  "type": "control_request",
  "request": {
    "subtype": "initialize|set_model|interrupt|can_use_tool",
    "request_id": "id",
    "model": "model_name",
    "max_thinking_tokens": 10000
  }
}
```

**Control response (sent back)**:
```json
{
  "type": "control_response",
  "response": {
    "subtype": "success|error",
    "request_id": "id"
  },
  "session_id": "sessionId"
}
```

**Activity events (session output)**:
```json
{
  "type": "assistant|result",
  "message": {
    "content": [
      {
        "type": "tool_use|text",
        "name": "tool_name",
        "input": {}
      }
    ]
  },
  "subtype": "success|error"
}
```

### Polling Parameters

- `block_ms`: 900 (server holds request for up to 900ms before responding)
- `timeout`: 10 seconds total
- `ack`: true (acknowledge on poll)

### Feature Gating

- Feature flag: `"tengu_ccr_bridge"`
- Organization policy: `"allow_remote_sessions"`
- Requires Claude.ai subscription (OAuth token present)

---

## 3. HybridTransport Protocol

The bridge uses a **HybridTransport** that prefers WebSocket with HTTP POST fallback.

### WebSocket

- URL: `wss://{baseUrl}/ws/sessions/{sessionId}/events`
- Used for real-time bidirectional streaming
- Single active connection model

### HTTP POST Fallback

- URL derived by converting `/ws/` to `/session/` and appending `/events`
- Retry logic: max 10 attempts, initial backoff 500ms, max backoff 8s (exponential)
- Retryable: 5xx errors, 429 (rate limit)
- Non-retryable: 4xx except 429
- Supports batch writes:

```json
{
  "events": [
    { "type": "...", "session_id": "..." }
  ]
}
```

### Session Ingress

Child claude processes are spawned with:
- Arguments: `--print --sdk-url {sdkUrl} --session-id {sessionId} --input-format stream-json --output-format stream-json --replay-user-messages`
- Environment variables:
  - `CLAUDE_CODE_ENVIRONMENT_KIND=bridge`
  - `CLAUDE_CODE_SESSION_ACCESS_TOKEN={token}`
  - `CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2=1`
  - `CLAUDE_CODE_FORCE_SANDBOX=1` (when sandbox enabled)

Token updates sent to child process via stdin JSON:
```json
{"type": "token_update", "token": "..."}
```

---

## 4. Session Lifecycle & Polling

### Connection Establishment

1. CLI sends HTTPS POST to register environment
2. Receives session UUID, session URL, scoped credentials
3. Terminal displays clickable URL + QR code
4. Phone/browser connects; full conversation history synced on connection

### Polling Loop

- Approximate 2-5 second interval (adaptive: shorter during active conversation, longer when idle)
- Each successful poll resets the 10-minute TTL timer

### Error Handling & Reconnection

**Connection errors** (ECONNREFUSED, ETIMEDOUT, etc.):
- Backoff: 2s -> 120s
- Give-up: 10 minutes

**General errors**:
- Backoff: 500ms -> 30s
- Give-up: 10 minutes

**Backoff formula**: `delay = min(initial * 2^(attempt-1), cap) + random(0, delay)` (jitter)

**System sleep detection**: resets error budgets when large time gaps detected

### Reconnection Behavior

Approximate sequence:
```
1s -> 2s -> 4s -> 8s -> 16s -> 30s (capped)
~20 attempts before 10-minute timeout
```

- CLI side: reconnects automatically within 10-minute window
- Phone/browser side: known bug where force-quitting app loses session binding permanently

### State Synchronization

Conversations use **append-only event logs**. The relay stores the full sequence of events. Upon connection, clients receive full history, then subscribe to new events. No sequence-numbered incremental recovery yet (known limitation).

### HTTP Error Codes

| Status | Behavior |
|---|---|
| 401 | Token refresh + retry; fatal if still 401 |
| 403 | Access denied; fatal if expired session |
| 404 | Environment unavailable; fatal |
| 410 | Session expired (`error_type: "environment_expired"`); fatal |
| 429 | Rate limited; retry with backoff |

---

## 5. Claude Code on the Web & Teleportation

### Claude Code on the Web

Runs Claude Code tasks in **Anthropic-managed cloud VMs**, not on the user's machine. Available to Pro, Max, Team, and Enterprise users. Each session:

1. Clones repository to an Anthropic-managed VM
2. Sets up secure cloud environment
3. Configures network access (limited by default)
4. Executes tasks
5. Pushes changes to a branch for PR creation

### Terminal-to-Web (`--remote`)

```bash
claude --remote "Fix the authentication bug in src/auth/login.ts"
```

Creates a new cloud session on `claude.ai`. Multiple `--remote` commands run in parallel.

### Web-to-Terminal (Teleport)

Three methods:
- `/teleport` or `/tp` -- interactive picker of web sessions
- `claude --teleport` or `claude --teleport <session-id>`
- `/tasks` then press `t` to teleport

**Prerequisites**:
- Clean git state (no uncommitted changes)
- Same repository (not a fork)
- Branch must be pushed to remote
- Same Claude.ai account

**Process**: Claude verifies repository, fetches & checks out the web session's branch, loads full conversation history into terminal.

**One-way only**: can pull web sessions to terminal, cannot push terminal sessions to web. The `--remote` flag creates a *new* web session.

### The `&` Prefix

Typing `&` before a prompt sends the task to cloud infrastructure for background execution.

### Cloud Environment Details

- Universal image with pre-installed toolchains (Python, Node.js, Ruby, PHP, Java, Go, Rust, C++)
- PostgreSQL 16, Redis 7.0
- GitHub proxy for secure git operations (scoped credentials)
- Security proxy for all outbound HTTP/HTTPS traffic
- Configurable network access: No internet / Limited (allowlisted domains) / Full
- `SessionStart` hooks for dependency installation
- Environment variable: `CLAUDE_CODE_REMOTE=true` set in cloud environments
- Environment file: `CLAUDE_ENV_FILE` for persisting env vars

---

## 6. Headless / Agent SDK Protocol

### CLI Invocation

```bash
claude -p "prompt" --output-format stream-json --verbose --include-partial-messages
```

### Output Formats

- `text`: plain text (default)
- `json`: structured JSON blob at end (contains `result`, `session_id`, metadata)
- `stream-json`: newline-delimited JSON (NDJSON) for real-time streaming

### Message Types

| Type | Description |
|---|---|
| `system` | Emitted once at session start; contains `session_id` |
| `user` | User input messages |
| `assistant` | Model responses |
| `result` | Final result; subtypes: `success`, `error_max_turns`, `error_during_execution` |
| `stream_event` | Token-level streaming events |

### Stream Event Filtering Example

```bash
claude -p "Write a poem" --output-format stream-json --verbose --include-partial-messages | \
  jq -rj 'select(.type == "stream_event" and .event.delta.type? == "text_delta") | .event.delta.text'
```

### Session Continuation

```bash
# Continue most recent conversation
claude -p "Follow up" --continue

# Resume specific session
session_id=$(claude -p "Start" --output-format json | jq -r '.session_id')
claude -p "Continue" --resume "$session_id"
```

### Structured Output

```bash
claude -p "Extract functions" --output-format json \
  --json-schema '{"type":"object","properties":{"functions":{"type":"array","items":{"type":"string"}}}}'
```

Response includes `structured_output` field conforming to the schema.

---

## 7. Security Model

### Transport Security

- All traffic over TLS to `api.anthropic.com`
- Outbound-only (blends with legitimate API traffic)
- HTTPS enforced (non-localhost HTTP base URLs rejected at startup)

### Credential Architecture

Multiple short-lived, purpose-scoped tokens:
- `session_token` -- identifies session
- `relay_token` -- authorizes message relay
- `auth_token` -- validates identity
- `environment_secret` -- for polling authentication

Compromising one token does not compromise others.

### Session URL as Bearer Token

The session URL itself functions as authentication. Known attack vectors:
- QR code shoulder-surfing
- Screenshot leakage through cloud photo sync
- Browser history exposure
- Pasting in Slack/email
- Screen recording during pair programming

### Sandbox Mode

```bash
claude remote-control --sandbox    # Restricts filesystem to project dir
claude remote-control              # Default: no sandbox (unrestricted)
```

Sandbox disabled by default.

### IDE WebSocket Security (CVE-2025-52882)

Claude Code extensions (<=1.0.23) had unauthenticated WebSocket servers on localhost for MCP communication. Fixed in 1.0.24+ with token-based authentication stored in a local lock file.

### Remote Control vs Cloud Execution Security

- **Remote Control**: execution stays local, same data flow as any Claude Code session, no cloud VMs
- **Cloud (web)**: isolated VMs, network access controls, credential protection via proxy, branch restrictions, audit logging, automatic cleanup

---

## 8. Community & Third-Party Projects

### Mobile/Remote Access Clients

| Project | URL | Description |
|---|---|---|
| **Happy Coder** | https://github.com/slopus/happy | Open-source mobile+web client for Claude Code & Codex. E2E encrypted, push notifications, free. iOS/Android/Web. |
| **claude-on-the-go** | https://github.com/MatthewJamisonJS/claude-on-the-go | WebSocket bridge between mobile and Mac running Claude CLI. Local WiFi or VPN (Tailscale/ZeroTier). |
| **Claude-Code-Remote** | https://github.com/JessyTsui/Claude-Code-Remote | Control Claude Code via email, Discord, Telegram. Local execution with remote notifications. |

### WebSocket / Agent Servers

| Project | URL | Description |
|---|---|---|
| **claude-agent-server** | https://github.com/dzhng/claude-agent-server | Wraps Claude Agent SDK in WebSocket server, deployable as E2B sandbox. Single connection, Bun runtime. |
| **claude-code-server** | https://github.com/Kurogoma4D/claude-code-server | WebSocket server providing web interface for remote Claude Code CLI execution. |
| **claude-code-bridge** | https://github.com/willjackson/claude-code-bridge | Extends Claude Code to remote machines via WebSocket for file read/write/manage. |
| **claude-code-web** | https://github.com/vultuk/claude-code-web | Web interface for Claude Code CLI with multi-session support. |

### Model Proxy Projects

| Project | URL | Description |
|---|---|---|
| **claude-code-proxy (1rgs)** | https://github.com/1rgs/claude-code-proxy | Run Claude Code on OpenAI/Gemini models. |
| **ccproxy** | https://github.com/starbaser/ccproxy | Intercept and route Claude Code requests; intelligent model routing. |
| **claude-code-proxy (seifghazi)** | https://github.com/seifghazi/claude-code-proxy | Capture and visualize in-flight requests with optional agent routing. |
| **claude-code-proxy (horselock)** | https://github.com/horselock/claude-code-proxy | Uses Claude Code auth for direct API calls. |
| **claude-code-proxy (fuergaosi233)** | https://github.com/fuergaosi233/claude-code-proxy | Maps Claude model requests to OpenAI/Azure/Ollama. |
| **claude-code-proxy (kiyo-e)** | https://github.com/kiyo-e/claude-code-proxy | Translates Anthropic API to OpenAI format; Cloudflare Workers deployable. |

### Reverse Engineering & Analysis

| Project | URL | Description |
|---|---|---|
| **claude-code-reverse** | https://github.com/Yuyz0112/claude-code-reverse | Visualizes Claude Code's LLM interactions via monkey-patched SDK. |
| **AgentDeck** | https://github.com/puritysb/AgentDeck | Stream Deck+ controller for Claude Code CLI. |

---

## 9. Claude Code Internals (Reverse-Engineered)

### Architecture Overview

- UI: React + Ink (terminal rendering)
- Core: REPL loop orchestrating input parsing, conversation state, tool dispatch
- Services: API, OAuth, analytics (Statsig), error reporting (Sentry), MCP
- Tools: Filesystem (Read/Write/Edit), Search (Glob/Grep), Execution (Bash), Specialized (Agent, Architect, Memory, Notebook)

### Multi-Model Usage

- **Haiku 3.5**: quota checks, topic detection, conversation summarization
- **Sonnet 4**: core agent workflows, context management

### Agent Teams Architecture

File-based coordination at `~/.claude/`:
- Lead-and-teammates topology
- JSON mailbox pattern for inter-agent communication
- Task files with dependency tracking (`blocks`/`blockedBy`)
- Filesystem-level mutual exclusion via `flock()` on `.lock` files
- Teammates run as separate `claude` CLI processes
- ~7x baseline token consumption due to independent context windows
- Environment variables: `CLAUDE_CODE_TEAM_NAME`, `CLAUDE_CODE_PLAN_MODE_REQUIRED`

### Context Management

Messages accumulate until context limits trigger compaction. Compression converts conversation history into a summary that becomes initial context for subsequent turns. Sub-agents spawn isolated context windows for independent tasks; results bubble back as tool outputs.

### Session Files

- Sessions stored as `.jsonl` files
- Remote-control bridge connections create session files containing `bridge_status` system messages and `file-history-snapshot` entries
- Background summary tasks can create ghost session entries

---

## 10. Known Issues & Limitations

### Remote Control Bugs (as of March 2026)

1. **One-way heartbeat**: no health status pushed to remote clients; phone shows no indication when CLI goes offline
2. **Missing sequence numbers**: enables silent state drift between clients
3. **Phone reconnection broken**: force-quitting the app loses session binding permanently
4. **No incremental recovery**: requires full history resync (no "give me everything after event #N")
5. **Session URL as bearer token**: structural security weakness
6. **Sandbox off by default**: risk for unaware users
7. **Ghost sessions**: remote-control bridge connections create empty session files polluting the resume picker (Issue #29205)
8. **Pro plan access issues**: multiple reports of "Remote Control environments are not available for your account" despite active Pro subscriptions (Issues #29449, #29037, #28817)

### Teleport Bugs

- `--teleport` fails with "Session not found" despite valid session; `claude.ai` returns 403 to CLI while `api.anthropic.com` works correctly with the same OAuth token (Issue #24106)

### Feature Requests

- Self-hosted environment configs with IPN/Tailscale connectivity (Issue #25746) -- proposed `~/.claude/environments.json` for custom environment definitions
- Bidirectional real-time session sync between CLI and Web UI (Issue #24145)
- Docker support in Claude Code web environment (Issue #29515)
- Remote Control support in Claude Desktop App (Issue #29006)

---

## 11. Sources

### Official Anthropic Documentation

- [Remote Control Documentation](https://code.claude.com/docs/en/remote-control)
- [Claude Code on the Web](https://code.claude.com/docs/en/claude-code-on-the-web)
- [Run Claude Code Programmatically (Headless/Agent SDK)](https://code.claude.com/docs/en/headless)
- [Security](https://code.claude.com/docs/en/security)
- [Claude Code Overview](https://code.claude.com/docs/en/overview)
- [Advanced Setup](https://code.claude.com/docs/en/setup)
- [Claude Code GitHub Repository](https://github.com/anthropics/claude-code)

### Technical Deep Dives & Protocol Analysis

- [Remote Control Implementation Details (GitHub Gist)](https://gist.github.com/sorrycc/9b9ac045d5329ac03084a465345b59c3) -- **Key source**: full API endpoints, message formats, transport protocol
- [Deep Dive: How Claude Code Remote Control Actually Works (DEV Community)](https://dev.to/chwu1946/deep-dive-how-claude-code-remote-control-actually-works-50p6)
- [Reverse-Engineering Claude Code Agent Teams (nwyin.com)](https://nwyin.com/blogs/claude-code-agent-teams-reverse-engineered.html)
- [Reverse Engineering Claude Code (Reid Barber)](https://www.reidbarber.com/blog/reverse-engineering-claude-code)
- [Claude Code Reverse Engineering Tool (GitHub)](https://github.com/Yuyz0112/claude-code-reverse)
- [Reverse Engineering Claude Code (Kir Shatrov)](https://kirshatrov.com/posts/claude-code-internals)
- [Claude Code Architecture Reverse Engineered (Substack)](https://vrungta.substack.com/p/claude-code-architecture-reverse)
- [Session Teleportation in Claude Code (Habr)](https://habr.com/en/articles/986590/)
- [Claude Code Internals Part 1 (Medium)](https://kotrotsos.medium.com/claude-code-internals-part-1-high-level-architecture-9881c68c799f)

### Security Research

- [CVE-2025-52882: WebSocket Authentication Bypass (Datadog Security Labs)](https://securitylabs.datadoghq.com/articles/claude-mcp-cve-2025-52882/)
- [Hacking Claude Code Remote: Escaping YOLO-mode Sandboxing](https://www.noahlebovic.com/hacking-claude-code-on-the-web-breaking-yolo-mode-sandboxing/)

### News & Analysis

- [Claude Code Remote Control (Simon Willison)](https://simonwillison.net/2026/Feb/25/claude-code-remote-control/)
- [Claude Code for Web (Simon Willison / Substack)](https://simonw.substack.com/p/claude-code-for-web-a-new-asynchronous)
- [Claude Code Remote Control (VentureBeat)](https://venturebeat.com/orchestration/anthropic-just-released-a-mobile-version-of-claude-code-called-remote)
- [Claude Code Remote Control (DevOps.com)](https://devops.com/claude-code-remote-control-keeps-your-agent-local-and-puts-it-in-your-pocket/)
- [Claude Code Remote Control (Winbuzzer)](https://winbuzzer.com/2026/02/28/anthropic-remote-control-claude-code-mobile-access-xcxwbn/)
- [Claude Code Remote Control (Help Net Security)](https://www.helpnetsecurity.com/2026/02/25/anthropic-remote-control-claude-code-feature/)
- [Claude Code Remote Control (CyberPress)](https://cyberpress.org/anthropic-introduces-claude-code/)
- [Claude Code Remote Control (Product Hunt)](https://www.producthunt.com/products/claude-code-remote-access)
- [Claude Code Remote Control (NxCode Guide)](https://www.nxcode.io/resources/news/claude-code-remote-control-mobile-terminal-handoff-guide-2026)
- [Claude Code Remote Control (Hacker News)](https://news.ycombinator.com/item?id=47148454)
- [Claude Code 2.1.0 Release (Threads)](https://www.threads.com/@boris_cherny/post/DTOyRyBD018/)
- [Claude Code Remote Control vs OpenClaw (Medium)](https://medium.com/@cognidownunder/claude-code-remote-control-vs-openclaw-one-is-secure-and-the-other-is-a-liability-3cd936cc58b3)

### Community Projects

- [Happy Coder (Mobile Client)](https://github.com/slopus/happy) -- [HN Discussion](https://news.ycombinator.com/item?id=44904039)
- [claude-on-the-go (WebSocket Bridge)](https://github.com/MatthewJamisonJS/claude-on-the-go)
- [Claude-Code-Remote (Email/Discord/Telegram)](https://github.com/JessyTsui/Claude-Code-Remote)
- [claude-agent-server (WebSocket + E2B)](https://github.com/dzhng/claude-agent-server)
- [claude-code-bridge (WebSocket File Access)](https://github.com/willjackson/claude-code-bridge)
- [claude-code-server (WebSocket Web Interface)](https://github.com/Kurogoma4D/claude-code-server)
- [claude-code-web (Multi-session Web UI)](https://github.com/vultuk/claude-code-web)
- [ccproxy (Request Routing)](https://github.com/starbaser/ccproxy)
- [claude-code-proxy (1rgs - Model Translation)](https://github.com/1rgs/claude-code-proxy)
- [claude-code-proxy (seifghazi - Request Visualization)](https://github.com/seifghazi/claude-code-proxy)
- [claude-code-proxy (horselock - Auth Reuse)](https://github.com/horselock/claude-code-proxy)
- [AgentDeck (Stream Deck Controller)](https://github.com/puritysb/AgentDeck)
- [claude-flow (Multi-agent Orchestration)](https://github.com/ruvnet/claude-flow)

### GitHub Issues (anthropics/claude-code)

- [#24106: --teleport fails with "Session not found"](https://github.com/anthropics/claude-code/issues/24106)
- [#24145: Bidirectional real-time session sync between CLI and Web UI](https://github.com/anthropics/claude-code/issues/24145)
- [#25746: Self-hosted environment configs with IPN/Tailscale](https://github.com/anthropics/claude-code/issues/25746)
- [#28817: Remote Control unavailable despite Pro plan](https://github.com/anthropics/claude-code/issues/28817)
- [#29006: Enable Remote Control for Claude Desktop App](https://github.com/anthropics/claude-code/issues/29006)
- [#29205: Ghost sessions from remote-control connections](https://github.com/anthropics/claude-code/issues/29205)
- [#29449: "Environments not available" for Pro Plan](https://github.com/anthropics/claude-code/issues/29449)
- [#29515: Docker support in web environment](https://github.com/anthropics/claude-code/issues/29515)
- [#29638: Remote control support for PRO accounts](https://github.com/anthropics/claude-code/issues/29638)
- [#29764: Shows "Claude API" instead of "Claude Max"](https://github.com/anthropics/claude-code/issues/29764)

### SDK & Programmatic Access

- [Agent SDK Python (GitHub)](https://github.com/anthropics/claude-agent-sdk-python)
- [Claude Code SDK Python Message Types (DeepWiki)](https://deepwiki.com/anthropics/claude-code-sdk-python/3.2-message-types-and-configuration)
- [Claude Code SDK Guide (Apidog)](https://apidog.com/blog/a-comprehensive-guide-to-the-claude-code-sdk/)
- [Building Agents with Claude Code SDK (PromptLayer)](https://blog.promptlayer.com/building-agents-with-claude-codes-sdk/)
- [@anthropic-ai/claude-code (npm)](https://www.npmjs.com/package/@anthropic-ai/claude-code)
