# Teleport, Remote Sessions & Remote-Env

Extracted from `cli.js` v2.1.63 with line number references.

---

## `--remote` Flag

### CLI Definition (lines 599748–599750)

```
--remote [description]    Create a remote session with the given description
```

Hidden from help. If no description: `_6 = ""`. If with description: `_6 = "<description>"`.

### Execution Flow (lines 599384–599471)

1. Check `tengu_remote_backend` feature flag (line 599386)
2. Emit `tengu_remote_create_session` telemetry
3. Get git branch via `Qj()`
4. Call `xb8()` — the remote session creation function

### Remote Session Creation: `xb8()` (lines 419806–419919)

1. Check `allow_remote_sessions` policy
2. Get OAuth token + org UUID
3. Detect git repo info via `rh6()` → `{ host, owner, name, branch }`
4. Generate title + branch via `Ps4()` (line 419438) — LLM call with `querySource: "teleport_generate_title"` → `{ title, branchName }`
5. Fetch environments via `tc6()` — `GET /v1/environment_providers` → `{ environments: [...] }`
6. Select environment: `remote.defaultEnvironmentId` from settings → first non-bridge → first any
7. `POST /v1/sessions`:
   ```json
   {
     "title": "<ai-generated>",
     "events": [{"type": "event", "data": {"uuid": "...", "type": "user", "message": {"role": "user", "content": "<description>"}}}],
     "session_context": {
       "sources": [{"type": "git_repository", "url": "https://github.com/owner/repo", "revision": "<branch>"}],
       "outcomes": [{"type": "git_repository", "git_info": {"type": "github", "repo": "owner/repo", "branches": ["claude/<branch>"]}}],
       "model": "<model>"
     },
     "environment_id": "<env_uuid>"
   }
   ```
8. Returns `{ id, title }`

### After Creation

If `tengu_remote_backend` OFF:
- Print session ID, URL (`https://claude.ai/code/{id}?m=0`), and `claude --teleport {id}`
- Exit

If `tengu_remote_backend` ON:
- Set remote mode: `bI1(true)`
- Create `remoteSessionConfig`: `{ sessionId, accessToken, orgUuid, hasInitialPrompt }`
- Render full TUI with remote session attached

---

## `--teleport` Flag

### CLI Definition (lines 599742–599744)

```
--teleport [session]    Resume a teleport session, optionally specify session ID
```

Hidden from help. Accepts optional session ID string or boolean `true`.

### Interactive Mode (`--teleport` with no session ID — lines 599473–599488)

1. Emit `tengu_teleport_interactive_mode` telemetry
2. Render `TeleportResumeWrapper` → session picker UI (`dxq`, line 594411)
3. Fetch all sessions: `GET /v1/sessions` (line 196818)
4. Filter sessions by current git repo (`owner/name`)
5. User picks session → checkout branch → reconstruct messages

### Direct Mode (`--teleport <session-id>` — lines 599489–599544)

1. Emit `tengu_teleport_resume_session` with `mode: "direct"`
2. Fetch session metadata: `GET /v1/sessions/{id}`
3. Validate repo via `Ib8()` (line 419578):
   - Extract `session_context.sources[type=git_repository].url`
   - Compare against local git remote
   - Status: `match`, `no_repo_required`, `not_in_repo`, `mismatch`
   - On mismatch: offer to navigate to known local checkout
4. Ensure clean working directory: `fV1()` (line 419489)
   - If dirty: offer to stash changes
5. Call `teleportWithProgress()` → `j16()`

### Core Teleport Function: `j16()` (lines 419613–419696)

1. Check `allow_remote_sessions` policy
2. Get access token + org UUID
3. Fetch session: `GET /v1/sessions/{id}`
4. Validate repo via `Ib8()`
5. Fetch session logs via `wUY()` (line 419733):
   - `GET /v1/session_ingress/session/{id}` → `{ loglines: [...] }`
   - Filter: only "message" events, exclude side-chain
   - Extract branch from `session.outcomes`
6. Checkout branch via `zT6()` (line 419563):
   ```sh
   git fetch origin <branch>:<branch>
   git checkout <branch>
   git branch --set-upstream-to origin/<branch>
   ```
7. Reconstruct messages via `XV1()` (line 419024):
   - Normalize log entries
   - Construct message chain (`MV1`)
   - Apply session compaction (`sc6`)
   - Detect interrupted turns → append "Continue from where you left off"
   - Append system message: "This session is being continued from another machine"

### Teleport Progress UI (lines 595071–595185)

4 steps:
1. `validating` — "Validating session"
2. `fetching_logs` — "Fetching session logs"
3. `fetching_branch` — "Getting branch info"
4. `checking_out` — "Checking out branch"

### Teleported Session State (lines 2564–2576)

```js
teleportedSessionInfo = {
  isTeleported: true,
  hasLoggedFirstMessage: false,
  sessionId: "<uuid>"
}
```

First API response emits either `tengu_teleport_first_message_success` or `tengu_teleport_first_message_error`.

---

## `/remote-env` Command (lines 509554–509567)

```js
{
  name: "remote-env",
  description: "Configure the default remote environment for teleport sessions",
  isEnabled: () => hasClaudeAiAuth() && allowRemoteSessions()
}
```

### UI Flow (`RMq` — lines 509225–509371)

1. Fetch environments: `GET /v1/environment_providers`
2. Read `remote.defaultEnvironmentId` from local settings
3. If 1 environment → show confirmation
4. If multiple → show selection menu
5. On selection → write to local settings:
   ```js
   localSettings.remote.defaultEnvironmentId = selected.environment_id
   ```

---

## Environment Providers API

```
GET /v1/environment_providers
→ { environments: [{ environment_id, name, kind, ... }] }
```

Known `kind` values:
- `"bridge"` — local machine bridge (non-bridge environments preferred for remote session creation)

---

## `/session` (alias `/remote`) Slash Command (lines 493176–493193)

Shows QR code + clickable link for active remote session URL.

Only enabled when `isRemoteMode === true`.

---

## `CLAUDE_CODE_REMOTE` Environment Variable

Marks the process as running in cloud/remote execution (server side).

### Behavior Changes

| Area | Effect | Lines |
|------|--------|-------|
| Memory | `NODE_OPTIONS = "--max-old-space-size=8192"` (8GB heap) | 600363 |
| Auto-memory | Disabled unless `CLAUDE_CODE_REMOTE_MEMORY_DIR` set | 162816 |
| Memory dir | Uses `CLAUDE_CODE_REMOTE_MEMORY_DIR` instead of `~/.claude` | 162825 |
| Client type | `nn()` returns `"remote"` | 598035 |
| Attribution | URL-based format from session ID (not "Co-Authored-By") | 457997 |
| Hooks | Progress reported to remote session | 287047 |
| IDE detection | Skipped entirely | 245424 |
| Keepalives | Sent at 30s intervals when `CLAUDE_CODE_REMOTE_SEND_KEEPALIVES` set | 296217 |
| WS keepalives | Skipped (infra handles it) | 558849 |
| Notifications | Desktop notifications suppressed | 411847 |

### Related Env Vars

| Variable | Purpose |
|----------|---------|
| `CLAUDE_CODE_REMOTE` | Enables remote mode |
| `CLAUDE_CODE_REMOTE_MEMORY_DIR` | Custom memory directory |
| `CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE` | Telemetry: environment type |
| `CLAUDE_CODE_REMOTE_SESSION_ID` | Remote session ID |
| `CLAUDE_CODE_REMOTE_SEND_KEEPALIVES` | Enable keepalive sending |
| `CLAUDE_CODE_ENVIRONMENT_KIND` | `"bridge"` when spawned by bridge |
| `CLAUDE_CODE_ENTRYPOINT` | `"remote"` for remote entry |
| `CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2` | v2 session ingress protocol |

---

## Penguin Mode (Fast Mode)

Internal codename for "Fast Mode" — faster Opus 4.6 output.

### API Endpoint (line 534868)

```
GET /api/claude_code_penguin_mode
Auth: Bearer token or API key
→ { enabled: boolean, disabled_reason?: string }
```

### Disable Reasons (lines 534813–534831)

| Reason | Message |
|--------|---------|
| `out_of_credits` | Extra usage credits exhausted |
| `org_level_disabled` | Extra usage disabled by your organization |
| `org_level_disabled_until` | Extra usage spending cap reached |
| `member_level_disabled` | Extra usage disabled for your account |
| `seat_tier_level_disabled` | Extra usage not available for your plan |
| `overage_not_provisioned` | Fast mode requires extra usage billing |
| `no_limits_configured` | Fast mode requires extra usage billing |

### Cooldown System (lines 534773–534792)

When rate limited:
- Emits `tengu_fast_mode_fallback_triggered`
- Sets cooldown state with `resetAt` timestamp
- On cooldown expiry, notifies callbacks
- 30-second cooldown check interval (`eDz = 30000`)

### State

```js
// Fast mode status
{ status: "enabled" | "disabled" | "pending", reason?: string }

// Cooldown status
{ status: "active" | "cooldown", resetAt?, reason? }

// Model when active
model: "opus", displayName: "Opus 4.6"
```

---

## Policy Gating

`allow_remote_sessions` checked at:
- Teleport resume (419614)
- Remote session creation (419807)
- `/remote-env` visibility (509562)
- Remote-control feature (515139)
- Bridge REPL (561749)
- Print mode teleport (565312)
- Main flow (599377)
- Bridge CLI entry (600432)

---

## Complete Teleport Protocol: Cloud → Local

```
1. CLI: claude --teleport <session-id>
2. Policy: check allow_remote_sessions
3. Auth: get accessToken + orgUUID
4. Fetch: GET /v1/sessions/{id} → session metadata
5. Validate: compare session git repo vs local repo
6. Clean: ensure no uncommitted changes (offer stash)
7. Logs: GET /v1/session_ingress/session/{id} → { loglines }
8. Filter: only "message" events, exclude side-chain
9. Branch: extract from session.outcomes, git fetch + checkout
10. Reconstruct: normalize logs → message chain → compaction
11. State: mark session as teleported
12. Resume: inject reconstructed messages as conversation history
```
