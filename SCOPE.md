# claude-remote — Project Scope

## What This Is

A research project to understand, proxy, and potentially build alternative clients for Claude Code's remote control protocol. All findings extracted from `@anthropic-ai/claude-code` v2.1.63.

---

## Project Structure

```
claude-remote/
├── RESEARCH.md                  # Overview / quick reference
├── SCOPE.md                     # This file — project scope and feasibility
├── cli.js                       # Unminified source (600K lines, 17MB, gitignored)
├── sdk-tools.d.ts               # TypeScript type definitions (85KB)
├── docs/
│   ├── session-bridge.md        # REST API: session lifecycle, events, work polling
│   ├── websocket-bridge.md      # WebSocket: Chrome bridge, message types, pairing
│   ├── oauth-auth.md            # OAuth: PKCE flow, token storage, refresh, session keys
│   ├── tool-system.md           # Tool dispatch, MCP protocol, schemas, permissions
│   ├── teleport-remote-env.md   # Teleport, --remote, environments, penguin mode
│   ├── env-vars-flags.md        # 130+ env vars, 50+ feature flags, all API endpoints
│   └── web-research.md          # Official docs, community projects, security analysis
└── src/                         # Deobfuscated source (14,454 lines, all syntax-valid)
    ├── api/
    │   └── sessions.js          # Session REST API (1,022 lines)
    ├── auth/
    │   └── oauth.js             # OAuth PKCE + token management (1,887 lines)
    ├── bridge/
    │   ├── websocket-bridge-client.js   # WebSocket bridge client (1,725 lines)
    │   ├── session-bridge.js            # Session bridge + poll loop (2,950 lines)
    │   ├── session-websocket.js         # Session subscribe WebSocket (725 lines)
    │   └── native-socket-client.js      # Native socket + Chrome host (2,782 lines)
    ├── mcp/
    │   └── mcp-integration.js   # MCP server connection + tool registration (1,531 lines)
    └── teleport/
        └── teleport.js          # Teleport + remote session creation (1,832 lines)
```

---

## The Three Remote Features

| Feature | What It Does | Where Code Runs |
|---------|-------------|-----------------|
| `/remote-control` | Access local CLI from phone/browser | Your machine |
| `--remote "task"` | Create cloud session, monitor from web | Anthropic cloud |
| `--teleport` | Pull a cloud session back to local terminal | Your machine |

---

## Protocol Layers (Bottom Up)

### Layer 1: Authentication
- OAuth 2.0 + PKCE with `platform.claude.com`
- Client ID: `9d1c250a-e61b-44d9-88ed-5944d1962f5e`
- Scopes: `user:profile user:inference user:sessions:claude_code user:mcp_servers`
- Token stored in macOS Keychain or `~/.claude/.credentials.json`
- Session keys (`sk-ant-sid*`) use Cookie header instead of Bearer
- 5-minute proactive refresh buffer

### Layer 2: Session Management (REST)
- Base: `https://api.anthropic.com`
- Beta: `anthropic-beta: ccr-byoc-2025-07-29`
- CRUD: `POST/GET/PATCH /v1/sessions`, `POST /v1/sessions/{id}/archive`
- Events: `GET/POST /v1/sessions/{id}/events`
- Session context carries git repo info + model selection

### Layer 3: Environment Bridge (REST)
- Beta: `anthropic-beta: environments-2025-11-01`
- Register: `POST /v1/environments/bridge` → `{ environment_id, environment_secret }`
- Poll: `GET /v1/environments/{id}/work/poll?ack=true` → work items
- Work secret: base64url-encoded `{ version: 1, session_ingress_token, api_base_url }`
- Spawns child `claude` process with `--sdk-url wss://.../v1/session_ingress/ws/{sid}`

### Layer 4: Real-time Communication (WebSocket)
- Session subscribe: `wss://api.anthropic.com/v1/sessions/ws/{sid}/subscribe?organization_uuid={org}`
- Session ingress: `wss://api.anthropic.com/v1/session_ingress/ws/{sid}` (bridge child ↔ server)
- Chrome bridge: `wss://bridge.claudeusercontent.com/chrome/{userId}` (CLI ↔ browser extension)
- Control messages: `control_request` / `control_response` for permissions + interrupts

### Layer 5: Tool Execution
- 15+ built-in tools (Bash, Read, Write, Edit, Glob, Grep, Agent, etc.)
- MCP tools via `mcp__<server>__<tool>` naming convention
- JSON-RPC over Unix sockets for local Chrome native messaging
- Length-prefixed (4-byte UInt32LE) JSON framing on native sockets

---

## Feasibility Assessment

### 1. Proxying / Intercepting (FEASIBLE)

**Easiest approach**: `LOCAL_BRIDGE=1` redirects Chrome WebSocket to `ws://localhost:8765`. Run your own relay to inspect/modify all messages.

**mitmproxy approach**: Set `HTTPS_PROXY`, trust CA cert. Captures REST + WebSocket traffic to `api.anthropic.com` and `bridge.claudeusercontent.com`.

**What you can see/modify**:
- All tool calls and results flowing through the bridge
- Session creation/archive events
- Permission requests/responses
- Control messages (interrupt, etc.)

### 2. Alternative Client — Chrome Bridge (FEASIBLE)

The WebSocket protocol is simple JSON messages. To build an alternative:

1. Get OAuth token (from `~/.claude/.credentials.json` or keychain)
2. Get `accountUuid` (from `GET /api/oauth/profile`)
3. Connect: `wss://bridge.claudeusercontent.com/chrome/{accountUuid}`
4. Send: `{ type: "connect", client_type: "claude-code", oauth_token: "<token>" }`
5. Wait for `paired` or `waiting`
6. Send tool calls: `{ type: "tool_call", tool_use_id: "<uuid>", tool: "<name>", args: {...} }`
7. Receive: `{ type: "tool_result", tool_use_id: "<uuid>", result: {...} }`
8. Respond to `ping` with `pong`

Reconnection: 2000ms base, 1.5x backoff, 30s cap, 100 max attempts.

### 3. Alternative Client — Session Bridge (FEASIBLE, MORE COMPLEX)

Full remote control without the CLI binary:

1. **Auth**: OAuth PKCE flow or use existing token
2. **Register env**: `POST /v1/environments/bridge` → get `environment_id` + `environment_secret`
3. **Poll loop**: `GET /v1/environments/{id}/work/poll?ack=true`
4. **On work**: decode secret → get `session_ingress_token` + `api_base_url`
5. **Connect**: `wss://{host}/v1/session_ingress/ws/{sessionId}` with the ingress token
6. **Execute**: handle tool calls from the session, send results back
7. **Archive**: `POST /v1/sessions/{id}/archive` when done
8. **Deregister**: `DELETE /v1/environments/bridge/{id}`

This effectively replaces the CLI as the execution backend.

### 4. Session Monitoring Client (FEASIBLE)

Watch sessions without executing:

1. **Auth**: OAuth token
2. **List**: `GET /v1/sessions` → all sessions
3. **Subscribe**: `wss://{host}/v1/sessions/ws/{sid}/subscribe?organization_uuid={org}`
4. **Send events**: `POST /v1/sessions/{sid}/events` → inject user messages
5. **Control**: `control_request` → `{ subtype: "interrupt" }` to stop a session

### 5. Teleport Client (FEASIBLE)

Pull a cloud session to any terminal:

1. **Fetch session**: `GET /v1/sessions/{id}` → metadata + git info
2. **Fetch logs**: `GET /v1/session_ingress/session/{id}` → `{ loglines }`
3. **Checkout branch**: `git fetch origin <branch> && git checkout <branch>`
4. **Reconstruct**: filter logs to messages, rebuild conversation
5. **Resume**: inject as initial messages in new session

---

## Key Environment Variables for Hacking

| Variable | What It Does |
|----------|-------------|
| `LOCAL_BRIDGE=1` | Redirect WebSocket to `ws://localhost:8765` |
| `USE_STAGING_OAUTH=1` | Use staging bridge |
| `CLAUDE_CODE_SESSION_ACCESS_TOKEN` | Inject auth token |
| `CLAUDE_CODE_OAUTH_TOKEN` | Direct OAuth token |
| `CLAUDE_CODE_CUSTOM_OAUTH_URL` | Custom OAuth endpoint (must be approved) |
| `CLAUDE_CODE_ORGANIZATION_UUID` | Override org UUID |
| `CLAUDE_CODE_REMOTE=true` | Remote mode behavior changes |
| `MCP_TOOL_TIMEOUT` | Override MCP tool timeout |
| `HTTPS_PROXY` | Route through proxy |

---

## What's NOT Feasible

- **Custom OAuth endpoints**: Only 3 approved URLs. Can't point to arbitrary auth servers without code patching.
- **Bypassing feature flags**: `tengu_copper_bridge`, `allow_remote_sessions`, `tengu_remote_backend` are server-controlled. Can't enable without Anthropic server changes.
- **Replacing the inference backend**: The session ingress WebSocket protocol is opaque between the server and Claude model. You can proxy the tool execution layer but not the model layer.
- **Account creation / credential theft**: Obviously out of scope. This research is about understanding the protocol for legitimate extension/proxying of your own sessions.

---

## Next Steps

1. **Build a local bridge relay** at `ws://localhost:8765` to intercept and log all Chrome bridge traffic
2. **Build a session monitor** that subscribes to sessions via WebSocket and displays real-time events
3. **Build a minimal alternative client** that can register as an environment, poll for work, and execute tool calls
4. **Explore MCP server injection** via the Unix socket bridge protocol as an extension point
