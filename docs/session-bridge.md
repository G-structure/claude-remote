# Session Bridge / Remote Control REST API Protocol

Extracted from `cli.js` v2.1.63 with line number references.

---

## Authentication & Headers

### Standard auth header (`_D()` — line 196863)

```js
{
  Authorization: `Bearer ${token}`,
  "Content-Type": "application/json",
  "anthropic-version": "2023-06-01"
}
```

### Bridge API headers (`z()` — line 540413)

```js
{
  Authorization: `Bearer ${token}`,
  "Content-Type": "application/json",
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "environments-2025-11-01",
  "x-environment-runner-version": "2.1.63"
}
```

### Two beta header values

| Header | Used For |
|--------|----------|
| `ccr-byoc-2025-07-29` | Session CRUD (lines 196824, 196875, 196902, 196944, 419782, 487406) |
| `environments-2025-11-01` | Environment/bridge registration and work polling (line 540672) |

All session endpoints also include `x-organization-uuid: <orgUUID>`.

**Base URL**: `https://api.anthropic.com`

---

## REST Endpoints

| Method | Endpoint | Purpose | Beta Header |
|--------|----------|---------|-------------|
| `GET` | `/v1/sessions` | List all sessions | ccr-byoc |
| `POST` | `/v1/sessions` | Create session | ccr-byoc |
| `GET` | `/v1/sessions/{id}` | Get session | ccr-byoc |
| `PATCH` | `/v1/sessions/{id}` | Update title | ccr-byoc |
| `POST` | `/v1/sessions/{id}/archive` | Archive session | ccr-byoc |
| `GET` | `/v1/sessions/{id}/events` | Get events | ccr-byoc |
| `POST` | `/v1/sessions/{id}/events` | Send events | ccr-byoc |
| `POST` | `/v1/environments/bridge` | Register environment | environments |
| `DELETE` | `/v1/environments/bridge/{id}` | Deregister environment | environments |
| `GET` | `/v1/environments/{id}/work/poll` | Poll for work | environments |
| `POST` | `/v1/environments/{id}/work/{wid}/ack` | Acknowledge work | environments |
| `POST` | `/v1/environments/{id}/work/{wid}/stop` | Stop work | environments |

## WebSocket Endpoints

| URL | Purpose |
|-----|---------|
| `wss://{host}/v1/sessions/ws/{sid}/subscribe?organization_uuid={org}` | CLI subscribes to session events |
| `wss://{host}/v1/session_ingress/ws/{sid}` | Bridge child bidirectional session I/O |

---

## Session Creation — Two Paths

### Path A: Teleport / Remote Session (`xb8()` — line 419806)

Used by `claude --teleport`.

```
POST /v1/sessions
```

```json
{
  "title": "<ai-generated>",
  "events": [{
    "type": "event",
    "data": {
      "uuid": "<uuid>",
      "session_id": "",
      "type": "user",
      "parent_tool_use_id": null,
      "message": { "role": "user", "content": "<prompt>" }
    }
  }],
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
    "model": "<model>"
  },
  "environment_id": "<env_uuid>"
}
```

Response: `{ "id": "<session_uuid>", "title": "<title>" }`

### Path B: Bridge Session (`t5z()` / `createBridgeSession` — line 487319)

Used by `/remote-control`.

```
POST /v1/sessions
```

```json
{
  "title": "Remote Control session",
  "events": [],
  "session_context": {
    "sources": [{ "type": "git_repository", "url": "...", "revision": "..." }],
    "outcomes": [{ "type": "git_repository", "git_info": { ... } }],
    "model": "<model>"
  },
  "environment_id": "<env_uuid>",
  "source": "remote-control",
  "permission_mode": "<mode>"
}
```

Response: `{ "id": "<session_uuid>" }` — returns `null` on failure.

---

## Environment Registration (line 540444)

```
POST /v1/environments/bridge
```

```json
{
  "machine_name": "<hostname>",
  "directory": "<cwd>",
  "branch": "<git_branch>",
  "git_repo_url": "<remote_url>"
}
```

Response:
```json
{
  "environment_id": "<uuid>",
  "environment_secret": "<secret>"
}
```

Deregistration: `DELETE /v1/environments/bridge/{environmentId}`

---

## Work Polling Loop (`qTq` / `runBridgeLoop` — line 541599)

### Poll request

```
GET /v1/environments/{envId}/work/poll?ack=true
Headers: environment headers (with environment_secret)
Timeout: 10000ms
```

### Poll response

```json
{
  "id": "<workId>",
  "secret": "<base64url_encoded_json>",
  "data": {
    "type": "session",
    "id": "<sessionId>"
  }
}
```

### Work secret (decoded — `DR1`, line 541306)

```json
{
  "version": 1,
  "session_ingress_token": "<jwt>",
  "api_base_url": "<url>"
}
```

### Session spawning (line 541781–541818)

Builds WebSocket URL via `XR1()` (line 541323):
```
wss://{host}/v1/session_ingress/ws/{sessionId}
```

Spawns child `claude` process:
```sh
claude --print \
  --sdk-url wss://{host}/v1/session_ingress/ws/{sessionId} \
  --session-id {id} \
  --input-format stream-json \
  --output-format stream-json \
  --replay-user-messages
```

Environment: `CLAUDE_CODE_ENVIRONMENT_KIND=bridge`, `CLAUDE_CODE_SESSION_ACCESS_TOKEN=<token>`, `CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2=1`

### Work acknowledgment

```
POST /v1/environments/{envId}/work/{workId}/ack
Body: {}
```

### Work stop

```
POST /v1/environments/{envId}/work/{workId}/stop
Body: { "force": true }
```

---

## Event System

### Send events (line 196896)

```
POST /v1/sessions/{sessionId}/events
```

```json
{
  "events": [{
    "uuid": "<uuid>",
    "session_id": "<sessionId>",
    "type": "user",
    "parent_tool_use_id": null,
    "message": { "role": "user", "content": "<text>" }
  }]
}
```

### Fetch events (line 419772)

```
GET /v1/sessions/{sessionId}/events
Timeout: 30000ms
```

Response: `{ "data": [events...] }`. Events with `type === "env_manager_log"` or `type === "control_response"` are filtered out.

---

## Control Message Protocol (WebSocket)

### Control Request (to session)

```json
{
  "type": "control_request",
  "request_id": "<uuid>",
  "request": {
    "subtype": "can_use_tool",
    "tool_name": "<name>"
  }
}
```

Or interrupt:
```json
{
  "type": "control_request",
  "request_id": "<uuid>",
  "request": { "subtype": "interrupt" }
}
```

### Control Response (from session)

```json
{
  "type": "control_response",
  "response": {
    "subtype": "success",
    "request_id": "<uuid>",
    "response": {
      "behavior": "allow|deny",
      "updatedInput": {},
      "message": "<reason>"
    }
  }
}
```

Error variant:
```json
{
  "type": "control_response",
  "response": {
    "subtype": "error",
    "request_id": "<uuid>",
    "error": "<message>"
  }
}
```

---

## Session Subscribe WebSocket (line 546691)

```
wss://{host}/v1/sessions/ws/{sessionId}/subscribe?organization_uuid={orgUuid}
Authorization: Bearer <accessToken>
```

| Constant | Value |
|----------|-------|
| Reconnect delay | 2000ms |
| Max reconnects | 5 |
| Ping interval | 30000ms |
| Permanent close codes | 4001, 4003 (no reconnect) |

---

## Session URL Generation

| State | URL | Function |
|-------|-----|----------|
| Idle (no session) | `https://claude.ai/code?bridge={envId}` | `y86()` line 541008 |
| Active session | `https://claude.ai/code/{sessionId}?bridge={envId}` | `Ufq()` |
| Teleport | `https://claude.ai/code/{sessionId}?m=0` | line 599419 |
| Staging | `https://claude-ai.staging.ant.dev/code/...` | `NV1()` line 419984 |

---

## QR Code (line 541034)

```js
// Options: { type: "utf8", errorCorrectionLevel: "L", small: true }
// SPACE key toggles visibility
// Encodes the session URL (idle or active)
```

---

## Error Handling (`E86()` — line 540602)

| Status | Error |
|--------|-------|
| 401 | Auth failed — remote control requires claude.ai subscription |
| 403 | Access denied or session expired |
| 404 | Not found — remote control may not be available |
| 410 | Session expired — restart required |
| 429 | Rate limited — polling too frequently |

---

## Timeouts & Lifetime

| Constant | Value | Line |
|----------|-------|------|
| `BRIDGE_MAX_LIFETIME_MS` | 86400000 (24h) | 514701 |
| `DEFAULT_SESSION_TIMEOUT_MS` | 86400000 (24h) | 514701 |
| Poll interval | 1000ms (configurable via `tengu_bridge_poll_interval_ms`) | 541724 |
| Work poll timeout | 10000ms | |
| Session fetch timeout | 15000ms | |
| Event fetch timeout | 30000ms | |
| Archive timeout | 10000ms | |

### Backoff config (line 542399)

```js
{
  connInitialMs: 2000,
  connCapMs: 120000,
  connGiveUpMs: 600000,      // 10 min
  generalInitialMs: 500,
  generalCapMs: 30000,
  generalGiveUpMs: 600000    // 10 min
}
```

Retryable errors: `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `ENETUNREACH`, `EHOSTUNREACH`

---

## Complete Session Lifecycle

```
1. REGISTER ENVIRONMENT
   POST /v1/environments/bridge → { environment_id, environment_secret }

2. CREATE SESSION (optional)
   POST /v1/sessions → { id }

3. POLL LOOP
   GET /v1/environments/{envId}/work/poll?ack=true
   → { id: workId, secret: base64({session_ingress_token, api_base_url}), data: {type, id} }

4. SPAWN CHILD
   Decode secret → build wss://.../v1/session_ingress/ws/{sessionId}
   Spawn: claude --print --sdk-url {wsUrl} --session-id {id} --input-format stream-json --output-format stream-json

5. SESSION ACTIVE
   - Child ↔ session_ingress WebSocket (bidirectional)
   - CLI subscribes: wss://.../v1/sessions/ws/{sid}/subscribe
   - Events: POST /v1/sessions/{sid}/events
   - Permissions: control_request / control_response over WebSocket
   - Title: PATCH /v1/sessions/{sid}

6. SESSION COMPLETE
   POST /v1/environments/{envId}/work/{workId}/stop {force: true}

7. ARCHIVE
   POST /v1/sessions/{sid}/archive {}

8. TEARDOWN / RECONNECT
   DELETE /v1/environments/bridge/{envId}
   (or re-register for reconnection)
```

---

## Result Message Shape (`skq()` — line 562579)

```json
{
  "type": "result",
  "subtype": "success",
  "duration_ms": 0,
  "duration_api_ms": 0,
  "is_error": false,
  "num_turns": 0,
  "result": "",
  "stop_reason": null,
  "total_cost_usd": 0,
  "usage": {},
  "modelUsage": {},
  "permission_denials": [],
  "session_id": "<uuid>",
  "uuid": "<uuid>"
}
```
