# WebSocket Chrome Bridge Protocol

Extracted from `cli.js` v2.1.63 with line number references.

---

## Transport Selection (line 30745)

```js
function Yp1(A) {
  return A.bridgeConfig ? Je6(A)      // WebSocket Bridge (cloud relay)
       : A.getSocketPaths ? w3A(A)    // Multi-Socket Pool (local native)
       : Oe6(A);                      // Single Native Socket (local)
}
```

## Bridge URL Selection (`FMz()` — line 539919)

```js
if (!featureFlag("tengu_copper_bridge")) return undefined;   // disabled
if (USE_LOCAL_OAUTH || LOCAL_BRIDGE)    return "ws://localhost:8765";
if (USE_STAGING_OAUTH)                  return "wss://bridge-staging.claudeusercontent.com";
return "wss://bridge.claudeusercontent.com";                 // production
```

Feature flag `tengu_copper_bridge` must be enabled. If `FMz()` returns `undefined`, native socket path is used instead.

---

## WebSocket Bridge Client (`je6` — lines 17886–18565)

### Class Fields (lines 17887–17911)

```js
ws = null;                          // WebSocket instance
connected = false;                  // TCP-level connected
authenticated = false;              // server accepted connect msg
connecting = false;
reconnectTimer = null;
reconnectAttempts = 0;
pendingCalls = new Map();           // tool_use_id → {resolve, reject, timer, results, ...}
notificationHandler = null;
permissionMode = "ask";             // "ask" | "skip_all_permission_checks" | "follow_a_plan"
allowedDomains;
tabsContextCollectionTimeoutMs = 2000;
toolCallTimeoutMs = 120000;         // 2 min
selectedDeviceId;                   // target Chrome extension
discoveryComplete = false;
persistedDeviceId;
pairingInProgress = false;
pendingPairingRequestId;
pendingSwitchResolve = null;
```

---

## Connection Lifecycle

### `connect()` (lines 18150–18267)

1. **Gather credentials** (lines 18162–18202):
   - Get `userId` via `getUserId()` → `oauthAccount.accountUuid`
   - Get `oauthToken` via `getOAuthToken()` → `accessToken`
   - If either missing → fire error event, call `onAuthenticationError()`

2. **Build URL and open WebSocket** (lines 18203–18218):
   ```
   wss://bridge.claudeusercontent.com/chrome/<userId>
   ```

3. **On `open`, send connect message** (lines 18220–18225):
   ```json
   {
     "type": "connect",
     "client_type": "claude-code",
     "oauth_token": "<token>"
   }
   ```
   Dev mode:
   ```json
   {
     "type": "connect",
     "client_type": "claude-code",
     "dev_user_id": "dev_user_local"
   }
   ```

4. **On `message`** (lines 18227–18234): `JSON.parse(data.toString())` → `handleMessage()`

5. **On `close`** (lines 18236–18252): Reset state, `scheduleReconnect()`

6. **On `error`** (lines 18254–18266): Reset state (close handler handles reconnect)

### `disconnect()` / `cleanup()` (lines 18556–18564)

- Clear reconnect timer
- Reject all pending tool calls with "Bridge client disconnected"
- Close socket, reset all state

---

## Message Handlers (`handleMessage` — line 18271)

### Server → Client

| Type | Lines | Behavior |
|------|-------|----------|
| `paired` | 18272–18286 | Auth success, extension already connected. Sets `connected=true, authenticated=true` |
| `waiting` | 18288–18304 | Auth success, no extension yet. Same state as `paired` |
| `peer_connected` | 18306–18328 | Extension joined. Reset discovery if no device selected. Auto-reselect if `previousSelectedDeviceId` matches |
| `peer_disconnected` | 18329–18338 | Extension left. Clear `selectedDeviceId` if it was the disconnected one |
| `extensions_list` | 18340–18344 | Discovery response. Resolves `pendingDiscovery` with `extensions[]` |
| `pairing_response` | 18346–18360 | Extension accepted pairing. `{ request_id, device_id, name }`. Select + persist |
| `ping` | 18362–18363 | Respond with `{ type: "pong" }` |
| `pong` | 18365–18366 | No-op |
| `tool_result` | 18367–18368 | → `handleToolResult()` |
| `permission_request` | 18370–18371 | → `handlePermissionRequest()` |
| `notification` | 18373–18375 | Forward `{ method, params }` to handler |
| `error` | 18377–18380 | Log error, clear device selection |

### Client → Server

| Type | Lines | Fields |
|------|-------|--------|
| `connect` | 18222 | `type`, `client_type`, `oauth_token` OR `dev_user_id` |
| `tool_call` | 18002–18014 | `type`, `tool_use_id`, `client_type`, `tool`, `args`, `target_device_id?`, `permission_mode?`, `allowed_domains?`, `handle_permission_prompts?` |
| `list_extensions` | 18072 | `type` |
| `pairing_request` | 18110 | `type`, `request_id`, `client_type` |
| `permission_response` | 18417 | `type`, `request_id`, `allowed`, `target_device_id?` |
| `pong` | 18363 | `type` |

---

## Serialization

All messages are **JSON strings** via `JSON.stringify()` / `JSON.parse()`. No binary framing on WebSocket.

The native socket transport (`n8A`) uses different framing: **4-byte UInt32LE length prefix + UTF-8 JSON payload** (Chrome Native Messaging protocol).

---

## Tool Call Round-Trip

### Outbound: `callTool()` (lines 17948–18015)

```js
let tool_use_id = crypto.randomUUID();

// Register in pendingCalls
pendingCalls.set(tool_use_id, {
  resolve, reject, timer,
  results: [],              // for tabs_context_mcp aggregation
  isTabsContext: boolean,
  onPermissionRequest: callback,
  startTime: Date.now(),
  toolName: string
});

// Build message
let msg = {
  type: "tool_call",
  tool_use_id,
  client_type: "claude-code",
  tool: toolName,
  args: toolArgs
};
if (selectedDeviceId) msg.target_device_id = selectedDeviceId;
if (permMode)         msg.permission_mode = permMode;
if (domains?.length)  msg.allowed_domains = domains;
if (onPermReq)        msg.handle_permission_prompts = true;

ws.send(JSON.stringify(msg));
```

**Timeouts**: `tabs_context_mcp` = 2000ms, everything else = 120000ms (2 min).

### Inbound: `handleToolResult()` (lines 18422–18467)

```js
// Lookup pending call by tool_use_id
let pending = pendingCalls.get(tool_use_id);
let normalized = normalizeBridgeResponse(msg);

// tabs_context_mcp with no selected device: aggregate results
if (pending.isTabsContext && !selectedDeviceId) {
  pending.results.push(normalized);
  return;  // wait for timeout to merge
}

// Normal: resolve immediately
clearTimeout(pending.timer);
pendingCalls.delete(tool_use_id);
pending.resolve(normalized);
```

### Mid-flight: `handlePermissionRequest()` (lines 18385–18413)

Extension can interrupt a tool call:
```json
{ "type": "permission_request", "tool_use_id": "...", "request_id": "...", "tool_type": "...", "url": "...", "action_data": {} }
```

Client invokes `onPermissionRequest` callback, then:
```json
{ "type": "permission_response", "request_id": "...", "allowed": true/false, "target_device_id": "..." }
```

### Response normalization (lines 18469–18476)

```js
normalizeBridgeResponse(msg) {
  if (msg.result || msg.error) return msg;
  if (msg.content) {
    if (msg.is_error) return { error: { content: msg.content } };
    return { result: { content: msg.content } };
  }
  return msg;
}
```

---

## Reconnection (lines 18515–18531)

Exponential backoff: **2000ms base, 1.5x factor, 30000ms cap, 100 max attempts**.

| Attempt | Delay |
|---------|-------|
| 1 | 2000ms |
| 2 | 3000ms |
| 3 | 4500ms |
| 4 | 6750ms |
| 5 | 10125ms |
| 6 | 15188ms |
| 7 | 22781ms |
| 8+ | 30000ms |

After 100 attempts: gives up, resets counter, fires `chrome_bridge_reconnect_exhausted`.

Logs every attempt for first 10, then every 10th.

---

## Device Discovery & Pairing

### `discoverAndSelectExtension()` (lines 18031–18064)

1. Check persisted device ID from config: `chromeExtension.pairedDeviceId`
2. Send `{ type: "list_extensions" }`, wait 5000ms for response
3. If 0 extensions: wait 10000ms for `peer_connected`, re-query
4. If 1 extension: auto-select. Warn if remote (different OS platform)
5. If multiple + persisted matches: auto-connect to persisted
6. If multiple + no match: broadcast `pairing_request`

### Pairing Request (lines 18105–18114)

```json
{
  "type": "pairing_request",
  "request_id": "<uuid>",
  "client_type": "claude-code"
}
```

Relayed to all connected Chrome extensions. User clicks "Connect" in desired browser.

### Pairing Response (lines 18346–18360)

```json
{
  "type": "pairing_response",
  "request_id": "<uuid>",
  "device_id": "<device_id>",
  "name": "<extension_name>"
}
```

Client selects extension, persists to config.

### Extension List Response

```json
{
  "type": "extensions_list",
  "extensions": [
    { "deviceId": "...", "connectedAt": "...", "osPlatform": "...", "name": "..." }
  ]
}
```

### Browser Switch: `switchBrowser()` (lines 18116–18148)

Re-queries, saves current selection to `previousSelectedDeviceId`, clears, broadcasts new `pairing_request`. 120s timeout.

---

## Heartbeat

**Server-driven only.** Client does not initiate pings.

- Server sends `{ type: "ping" }`
- Client responds `{ type: "pong" }`
- No client-side heartbeat timer or dead-connection detection
- Reconnection relies on WebSocket `close` / `error` events

---

## Configuration Object (`Efq()` — lines 539930–539995)

```js
{
  serverName: "Claude in Chrome",
  socketPath: "/tmp/claude-mcp-browser-bridge-<uid>/<pid>.sock",
  getSocketPaths: listAllSocketFiles,
  clientTypeId: "claude-code",
  onAuthenticationError: () => { /* warn about same account */ },
  onToolCallDisconnected: () => { /* return error text */ },
  onExtensionPaired: (deviceId, name) => { /* persist to config */ },
  getPersistedDeviceId: () => { /* read from config */ },
  bridgeConfig: {
    url: "wss://bridge.claudeusercontent.com",
    getUserId: async () => oauthAccount.accountUuid,
    getOAuthToken: async () => accessToken,
    devUserId: "dev_user_local"  // only in local dev mode
  },
  initialPermissionMode: "ask",
  trackEvent: (name, props) => { /* telemetry */ }
}
```

---

## Native Socket Security (lines 17821–17865)

For Unix socket transport (non-WebSocket fallback):
- Socket directory: `0700` permissions
- Socket file: `0600` permissions
- UID ownership check
- Path must be actual socket (not regular file)
