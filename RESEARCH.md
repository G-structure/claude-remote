# Claude Code Remote Control — Protocol Research

Extracted from `@anthropic-ai/claude-code` v2.1.63 (Bun-compiled binary + npm package).

## Source Material

- **Binary**: `/opt/homebrew/Caskroom/claude-code/2.1.63/claude` (192MB Mach-O arm64)
- **npm package**: `@anthropic-ai/claude-code` — contains bundled JS
- **Unminified source**: `/tmp/claude-code-extract/package/cli.js` (600K lines, 17MB)
- **Type definitions**: `/tmp/claude-code-extract/package/sdk-tools.d.ts` (87KB)
- Build timestamp: `2026-02-28T02:42:20Z`
- Source comment: `// Want to see the unminified source? We're hiring!`

---

## Architecture Overview

Three distinct connection systems:

| System | Transport | Purpose |
|--------|-----------|---------|
| **Session Bridge** (REST) | HTTPS | Create/archive/update remote sessions |
| **Chrome Bridge** (WebSocket) | WSS | Real-time tool call relay between CLI ↔ browser |
| **Voice Stream** (WebSocket) | WSS | Speech-to-text for voice input |

---

## 1. Session Bridge — REST API

### Endpoints

| Method | URL | Purpose |
|--------|-----|---------|
| `POST` | `/v1/sessions` | Create remote session |
| `POST` | `/v1/sessions/{id}/archive` | Archive session |
| `PATCH` | `/v1/sessions/{id}` | Update session title |

**Base URL**: `https://api.anthropic.com`

### Authentication Headers

```
Authorization: Bearer <oauth_token>
anthropic-beta: ccr-byoc-2025-07-29
x-organization-uuid: <org_uuid>
Content-Type: application/json
```

The beta header `ccr-byoc-2025-07-29` stands for "Claude Code Remote — Bring Your Own Compute".

### Create Session Request Body

```json
{
  "title": "<session_title>",
  "events": [],
  "session_context": {
    "sources": [{
      "type": "git_repository",
      "url": "https://github.com/owner/repo",
      "revision": "<branch>"
    }],
    "outcomes": [{
      "type": "git_repository",
      "git_info": {
        "type": "github",
        "repo": "owner/repo",
        "branches": ["claude/<branch>"]
      }
    }],
    "model": "<model_name>"
  },
  "environment_id": "<env_id>",
  "source": "remote-control",
  "permission_mode": "<mode>"
}
```

**Response**: `{ "id": "<session_uuid>" }`

### Feature Gating

- Feature flag: `allow_remote_sessions`
- Checked via: `wG("allow_remote_sessions")`
- Prerequisites function checks: flag enabled, OAuth token present

---

## 2. Chrome Bridge — WebSocket Protocol

### Bridge URLs

| Environment | URL |
|-------------|-----|
| Production | `wss://bridge.claudeusercontent.com` |
| Staging | `wss://bridge-staging.claudeusercontent.com` |
| Local dev | `ws://localhost:8765` |

**Connection URL pattern**: `{bridge_url}/chrome/{user_id}`

Where `user_id` = `oauthAccount.accountUuid`

### Environment Variable Overrides

| Variable | Effect |
|----------|--------|
| `USE_LOCAL_OAUTH` or `LOCAL_BRIDGE` | → `ws://localhost:8765` |
| `USE_STAGING_OAUTH` | → staging bridge |

Feature flag gate: `tengu_copper_bridge`

### Connection Handshake

On WebSocket `open`, client sends:

```json
{
  "type": "connect",
  "client_type": "claude-code",
  "oauth_token": "<access_token>"
}
```

Local dev variant:
```json
{
  "type": "connect",
  "client_type": "claude-code",
  "dev_user_id": "dev_user_local"
}
```

### Message Types — Inbound (server → client)

| Type | Meaning |
|------|---------|
| `paired` | Successfully paired with Chrome extension |
| `waiting` | Waiting for Chrome extension to connect |
| `tool_result` | Response to a tool call |
| `list_extensions_result` | Response to extension discovery |
| `peer_connected` | New Chrome extension came online |
| `pairing_accepted` | Extension accepted pairing request |
| `permission_request` | Extension requesting permission |

### Message Types — Outbound (client → server)

| Type | Key Fields |
|------|------------|
| `tool_call` | `tool_use_id`, `client_type`, `tool`, `args`, `target_device_id?`, `permission_mode?`, `allowed_domains?`, `handle_permission_prompts?` |
| `list_extensions` | (none) |
| `pairing_request` | `request_id`, `client_type` |

### Tool Call Format

```json
{
  "type": "tool_call",
  "tool_use_id": "<uuid>",
  "client_type": "claude-code",
  "tool": "read_page",
  "args": { "tabId": 123, "filter": "all" },
  "target_device_id": "<device_id>",
  "permission_mode": "ask",
  "allowed_domains": ["example.com"],
  "handle_permission_prompts": true
}
```

### Timeouts & Reconnection

| Parameter | Value |
|-----------|-------|
| `tabsContextCollectionTimeoutMs` | 2000ms |
| `toolCallTimeoutMs` | 120000ms (2 min) |
| Connection timeout | 10000ms |
| Max reconnect attempts | 100 |
| Backoff multiplier | 1.5x, max 30s |

---

## 3. Local Unix Socket Bridge (MCP)

For local Chrome Native Messaging host communication (no cloud relay).

### Socket Path

Pattern: `claude-mcp-browser-bridge-{id}/` (under system tmp)

### Framing Protocol

Binary length-prefixed JSON over Unix sockets:

```
[4 bytes: UInt32LE message length][JSON payload]
```

### Security Validation

Before connecting, validates:
- Socket permissions: `0600` (owner rw only)
- Socket directory permissions: `0700`
- Socket owned by current user (UID check)
- Path is actually a socket (not regular file)

### Message Format (JSON-RPC style)

**Request**:
```json
{
  "method": "execute_tool",
  "params": {
    "client_id": "claude-code",
    "tool": "<tool_name>",
    "args": { ... }
  }
}
```

**Response**: `{ "result": ... }` or `{ "error": ... }`

---

## 4. OAuth Configuration

### Production Config

```
BASE_API_URL:            https://api.anthropic.com
CONSOLE_AUTHORIZE_URL:   https://platform.claude.com/oauth/authorize
CLAUDE_AI_AUTHORIZE_URL: https://claude.ai/oauth/authorize
TOKEN_URL:               https://platform.claude.com/v1/oauth/token
API_KEY_URL:             https://api.anthropic.com/api/oauth/claude_cli/create_api_key
ROLES_URL:               https://api.anthropic.com/api/oauth/claude_cli/roles
CLIENT_ID:               9d1c250a-e61b-44d9-88ed-5944d1962f5e
MCP_PROXY_URL:           https://mcp-proxy.anthropic.com
MCP_PROXY_PATH:          /v1/mcp/{server_id}
```

### OAuth Scopes

```
Console: org:create_api_key, user:profile
Claude.ai: user:profile, user:inference, user:sessions:claude_code, user:mcp_servers
```

### Approved Custom OAuth Endpoints

```
https://beacon.claude-ai.staging.ant.dev
https://claude.fedstart.com
https://claude-staging.fedstart.com
```

---

## 5. Voice Stream Protocol

### WebSocket URL

```
wss://claude.ai/api/ws/speech_to_text/voice_stream?encoding=linear16&sample_rate=16000&channels=1&endpointing_ms=300&utterance_end_ms=1000&language=en
```

Override: `VOICE_STREAM_BASE_URL` env var

### Auth

```
Authorization: Bearer <access_token>
User-Agent: <claude-code-ua>
x-app: cli
```

### Messages

**Outbound**: `KeepAlive` (every 8s), `CloseStream`, raw PCM audio chunks

**Inbound**: `TranscriptText` (streaming text), `TranscriptEndpoint` (segment boundary), `TranscriptError`

---

## 6. Key Environment Variables

| Variable | Purpose |
|----------|---------|
| `CLAUDE_CODE_SESSION_ACCESS_TOKEN` | Direct session token |
| `CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR` | FD for token file (`/dev/fd/{N}`) |
| `CLAUDE_CODE_ORGANIZATION_UUID` | Org UUID for session key auth |
| `CLAUDE_CODE_OAUTH_TOKEN` | OAuth token override |
| `CLAUDE_CODE_CUSTOM_OAUTH_URL` | Custom OAuth endpoint |
| `CLAUDE_CODE_OAUTH_CLIENT_ID` | Custom OAuth client ID |
| `CLAUDE_CODE_USE_BEDROCK` | AWS Bedrock backend |
| `CLAUDE_CODE_USE_VERTEX` | Google Vertex backend |
| `CLAUDE_CODE_USE_FOUNDRY` | Foundry backend |
| `CLAUDE_CODE_REMOTE` | Running in remote env |
| `CLAUDE_CHROME_PERMISSION_MODE` | Chrome bridge permission mode |
| `LOCAL_BRIDGE` / `USE_LOCAL_OAUTH` | Redirect bridge to localhost:8765 |
| `USE_STAGING_OAUTH` | Use staging bridge |
| `VOICE_STREAM_BASE_URL` | Override voice WebSocket URL |

### Token Priority (function `KE`)

1. `CLAUDE_CODE_SESSION_ACCESS_TOKEN` env var
2. File descriptor from `CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR`
3. Cached token from credential store

### Auth Header Logic

```
if token starts with "sk-ant-sid":
  Cookie: sessionKey=<token>
  X-Organization-Uuid: <org_uuid>
else:
  Authorization: Bearer <token>
```

---

## 7. Attack Surface / Proxying Approaches

### Intercept with mitmproxy

Set `HTTPS_PROXY` and trust a CA cert — captures both REST API calls and WebSocket upgrades to `api.anthropic.com` and `bridge.claudeusercontent.com`.

### Local Bridge Redirect

Set `LOCAL_BRIDGE=1` → all WebSocket traffic goes to `ws://localhost:8765`. Run your own relay server there to inspect/modify messages in flight.

### Alternative Client

Reconstruct the protocol:
1. Get OAuth token (authenticate via `https://claude.ai/oauth/authorize` with client ID `9d1c250a-...`)
2. `POST /v1/sessions` with `ccr-byoc-2025-07-29` beta header
3. Open WebSocket to `wss://bridge.claudeusercontent.com/chrome/{uuid}`
4. Send `connect` message, handle `tool_call`/`tool_result` loop

### MCP Extension Point

The Unix socket bridge uses standard JSON-RPC — the sanctioned way to extend functionality.

---

## 8. Remote Control UI

Slash command `/remote-control` (alias `/rc`):

```
Title: "Remote Control"
Body: "This session is available via Remote Control at {url}."
Options: [Disconnect] [Hide/Show QR code] [Continue]
```

Session URL pattern: `https://claude.ai/code/{sessionId}?m=0`

---

## Source Extraction

```sh
# Get the npm package
npm pack @anthropic-ai/claude-code
tar xzf anthropic-ai-claude-code-*.tgz

# Beautify
npx prettier --write package/cli.js
# 12,829 lines → 600,493 lines (17MB)

# Search for protocol details
grep -n 'bridge.claudeusercontent' package/cli.js
grep -n 'ccr-byoc' package/cli.js
grep -n '/v1/sessions' package/cli.js
grep -n 'remote-control' package/cli.js
```
