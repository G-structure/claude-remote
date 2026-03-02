# OAuth & Authentication System

Extracted from `cli.js` v2.1.63 with line number references.

---

## OAuth Configuration (lines 42500–42595)

### Production Config (`r7()`)

```
BASE_API_URL:            https://api.anthropic.com
CONSOLE_AUTHORIZE_URL:   https://platform.claude.com/oauth/authorize
CLAUDE_AI_AUTHORIZE_URL: https://claude.ai/oauth/authorize
TOKEN_URL:               https://platform.claude.com/v1/oauth/token
API_KEY_URL:             https://api.anthropic.com/api/oauth/claude_cli/create_api_key
ROLES_URL:               https://api.anthropic.com/api/oauth/claude_cli/roles
CONSOLE_SUCCESS_URL:     https://platform.claude.com/buy_credits?returnUrl=/oauth/code/success%3Fapp%3Dclaude-code
CLAUDEAI_SUCCESS_URL:    https://platform.claude.com/oauth/code/success?app=claude-code
MANUAL_REDIRECT_URL:     https://platform.claude.com/oauth/code/callback
CLIENT_ID:               9d1c250a-e61b-44d9-88ed-5944d1962f5e
MCP_PROXY_URL:           https://mcp-proxy.anthropic.com
MCP_PROXY_PATH:          /v1/mcp/{server_id}
```

### Scopes (lines 42534–42553)

| Set | Scopes |
|-----|--------|
| Console (`JHA`) | `org:create_api_key`, `user:profile` |
| Claude.ai (`a61`) | `user:profile`, `user:inference`, `user:sessions:claude_code`, `user:mcp_servers` |
| All (`BU1`) | Union of both |
| Inference-only (`dS`) | `user:inference` |

Beta header (`BZ`): `"oauth-2025-04-20"` (line 42536)

### Custom OAuth Endpoints (lines 42511–42528)

Override via `CLAUDE_CODE_CUSTOM_OAUTH_URL`. Must be in approved list:
```
https://beacon.claude-ai.staging.ant.dev
https://claude.fedstart.com
https://claude-staging.fedstart.com
```

Uses `OAUTH_FILE_SUFFIX = "-custom-oauth"` for isolated credential storage.

---

## PKCE Flow

### Code Verifier (`ev4` — line 337716)

```js
base64url(crypto.randomBytes(32))  // 43 chars
```

### Code Challenge (`Ak4` — lines 337719–337721)

```js
base64url(sha256(codeVerifier))
// code_challenge_method = "S256"
```

### Base64url Encoding (`YL8` — lines 337710–337714)

```js
buf.toString("base64")
  .replace(/\+/g, "-")
  .replace(/\//g, "_")
  .replace(/=/g, "")
```

### State Parameter (`qk4` — line 337723)

```js
base64url(crypto.randomBytes(32))
```

---

## Full OAuth Flow

### Orchestrator: `$Y6` class (lines 337727–337816)

1. **Generate code_verifier** — 32 random bytes, base64url
2. **Start local HTTP server** (`KL8`, lines 337594–337702) on random port
3. **Compute code_challenge** — SHA-256 of verifier, base64url
4. **Generate state** — 32 random bytes, base64url
5. **Build authorize URL** (`Z_1`, lines 196464–196495):
   ```
   https://claude.ai/oauth/authorize?
     code=true&
     client_id=9d1c250a-...&
     response_type=code&
     redirect_uri=http://localhost:<port>/callback&
     scope=user:profile+user:inference+user:sessions:claude_code+user:mcp_servers&
     code_challenge=<challenge>&
     code_challenge_method=S256&
     state=<state>
   ```
6. **Open browser** with authorize URL
7. **Wait for callback** — server handles `GET /callback?code=<code>&state=<state>`
8. **Validate state** matches expected
9. **Exchange code for tokens** via `F$8()`
10. **Fetch profile** via `f_1()`
11. **Return** `{ accessToken, refreshToken, expiresAt, scopes, subscriptionType, rateLimitTier, profile, tokenAccount }`

---

## Token Exchange (`F$8` — lines 196497–196518)

```
POST https://platform.claude.com/v1/oauth/token
Content-Type: application/json

{
  "grant_type": "authorization_code",
  "code": "<code>",
  "redirect_uri": "http://localhost:<port>/callback",
  "client_id": "9d1c250a-...",
  "code_verifier": "<verifier>",
  "state": "<state>",
  "expires_in": <optional>
}
```

Response: `{ access_token, refresh_token, expires_in, scope, account, organization }`

---

## Token Refresh (`$u6` — lines 196520–196584)

```
POST https://platform.claude.com/v1/oauth/token
Content-Type: application/json

{
  "grant_type": "refresh_token",
  "refresh_token": "<refresh_token>",
  "client_id": "9d1c250a-...",
  "scope": "user:profile user:inference user:sessions:claude_code user:mcp_servers"
}
```

Response: same as token exchange. `expiresAt = Date.now() + expires_in * 1000`.

### Proactive Refresh (`Pl8` — lines 539512–539581)

- File-system lock (`Xfq.lock`) prevents concurrent refresh across processes
- Retries up to 5 times with 1000–2000ms jitter if lock held
- 5-minute buffer: refreshes when `Date.now() + 300000 >= expiresAt`
- After refresh, saves via `If6()` and clears caches

### 401 Recovery (`xk` — lines 539494–539501)

- Re-reads tokens from disk (another process may have refreshed)
- If stored token differs, uses new one
- Otherwise forces refresh

---

## Token Expiry Check (`KB` — lines 196631–196634)

```js
function KB(expiresAt) {
  if (expiresAt === null) return false;
  return Date.now() + 300000 >= expiresAt;  // 5 min buffer
}
```

---

## Token Storage

### Backends

**macOS**: Keychain with plaintext fallback (line 279602)
- Keychain service: `"Claude Code-credentials"`
- Account: `$USER`
- Read: `security find-generic-password -a "<user>" -w -s "<service>"`
- Write: `security -i` → `add-generic-password -U -a "<user>" -s "<service>" -X "<hex-json>"`
- In-memory cache invalidated by `OV()`

**All platforms**: Plaintext fallback (lines 279755–279801)
- Path: `~/.claude/.credentials.json`
- Permissions: `chmod 0600` after write

### Credential Format

```js
credentials.claudeAiOauth = {
  accessToken: "<token>",
  refreshToken: "<token>",
  expiresAt: <timestamp_ms>,
  scopes: ["user:profile", "user:inference", ...],
  subscriptionType: "pro" | "max" | "team" | "enterprise" | null,
  rateLimitTier: <number>
}
```

Only saved if scopes include `user:inference`.

### API Key Storage

- macOS Keychain: service `"Claude Code"` (no `-credentials` suffix)
- Config file: `primaryApiKey` field
- Key fingerprint (last 20 chars) stored in `customApiKeyResponses.approved[]`

---

## Session Key Auth (line 196386)

```js
function gM6() {
  let token = _G();  // CLAUDE_CODE_SESSION_ACCESS_TOKEN or file descriptor
  if (!token) return {};
  if (token.startsWith("sk-ant-sid")) {
    return {
      Cookie: `sessionKey=${token}`,
      "X-Organization-Uuid": process.env.CLAUDE_CODE_ORGANIZATION_UUID
    };
  }
  return { Authorization: `Bearer ${token}` };
}
```

Token source priority:
1. `CLAUDE_CODE_SESSION_ACCESS_TOKEN` env var
2. File descriptor: `CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR` → `/dev/fd/<N>` (macOS) or `/proc/self/fd/<N>` (Linux)

---

## Auth Source Priority (`z4()` — lines 539830–539857)

1. `CLAUDE_CODE_OAUTH_TOKEN` env var → `{ scopes: ["user:inference"] }`, no refresh
2. `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` → same format
3. Credential store → `kO().read()?.claudeAiOauth`

### Request Header Construction (`u_()` — lines 197263–197278)

- Claude.ai OAuth: `Authorization: Bearer <access_token>` + `anthropic-beta: oauth-2025-04-20`
- API key: `x-api-key: <api_key>`

---

## Organization UUID (`ny` — lines 196669–196676)

1. Cached in config: `k1().oauthAccount?.organizationUuid`
2. Fetch via `GET /api/oauth/profile`:
   ```json
   {
     "account": { "uuid": "...", "email": "...", "display_name": "..." },
     "organization": { "uuid": "...", "organization_type": "...", "rate_limit_tier": "..." }
   }
   ```
3. Override: `CLAUDE_CODE_ORGANIZATION_UUID` env var

---

## Headless / CI Login (lines 395088–395118)

```sh
export CLAUDE_CODE_OAUTH_REFRESH_TOKEN="<refresh_token>"
export CLAUDE_CODE_OAUTH_SCOPES="user:profile user:inference user:sessions:claude_code"
claude auth login
```

Calls `$u6(refreshToken, { scopes })` → stores tokens → fetches roles → creates API key if needed.

---

## Setup Token Flow (line 395415)

When `mode === "setup-token"`:
- Requests `inferenceOnly: true` → only `user:inference` scope
- Requests `expiresIn: 31536000` → 1-year token (365 days)
- Returns raw access token (does NOT persist)
- Used for `CLAUDE_CODE_OAUTH_TOKEN` in CI/CD

---

## `.well-known/oauth-authorization-server` (lines 276460–276541)

MCP SDK discovery tries in order:
1. `/.well-known/oauth-authorization-server`
2. `/.well-known/openid-configuration`

For path-based servers (e.g. `/api/v1`):
1. `/.well-known/oauth-authorization-server/api/v1`
2. `/.well-known/openid-configuration/api/v1`
3. `/api/v1/.well-known/openid-configuration`

Expected metadata fields:
```
issuer (required), authorization_endpoint (required), token_endpoint (required),
registration_endpoint, scopes_supported, response_types_supported (required),
grant_types_supported, token_endpoint_auth_methods_supported,
code_challenge_methods_supported, client_id_metadata_document_supported
```

---

## All Auth Environment Variables

| Variable | Purpose |
|----------|---------|
| `CLAUDE_CODE_OAUTH_TOKEN` | Direct OAuth access token |
| `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` | FD to read OAuth token |
| `CLAUDE_CODE_OAUTH_REFRESH_TOKEN` | Headless login via refresh token |
| `CLAUDE_CODE_OAUTH_SCOPES` | Scopes for headless refresh |
| `CLAUDE_CODE_OAUTH_CLIENT_ID` | Override OAuth client ID |
| `CLAUDE_CODE_CUSTOM_OAUTH_URL` | Custom OAuth base URL |
| `CLAUDE_CODE_SESSION_ACCESS_TOKEN` | WebSocket session token |
| `CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR` | FD to read WS auth token |
| `CLAUDE_CODE_ORGANIZATION_UUID` | Org UUID override |
| `CLAUDE_CODE_ACCOUNT_UUID` | Account UUID override |
| `CLAUDE_CODE_USER_EMAIL` | User email override |
| `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR` | FD to read API key |
| `ANTHROPIC_API_KEY` | Direct API key |
| `ANTHROPIC_AUTH_TOKEN` | Bearer auth token |
| `CLAUDE_CONFIG_DIR` | Override config directory |
