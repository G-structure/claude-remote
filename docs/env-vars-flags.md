# Environment Variables, Feature Flags, and Configuration Reference

Extracted from `cli.js` (v2.1.63, build 2026-02-28T02:42:20Z).

---

## Table of Contents

1. [Environment Variables - Remote / Sessions / Bridge](#environment-variables---remote--sessions--bridge)
2. [Environment Variables - Authentication / OAuth](#environment-variables---authentication--oauth)
3. [Environment Variables - API Provider Configuration](#environment-variables---api-provider-configuration)
4. [Environment Variables - MCP](#environment-variables---mcp)
5. [Environment Variables - Telemetry / Observability](#environment-variables---telemetry--observability)
6. [Environment Variables - General Configuration](#environment-variables---general-configuration)
7. [Feature Flags (tengu_*)](#feature-flags-tengu_)
8. [Policy Flags](#policy-flags)
9. [API Endpoints](#api-endpoints)
10. [WebSocket Endpoints](#websocket-endpoints)
11. [Beta Headers](#beta-headers)

---

## Environment Variables - Remote / Sessions / Bridge

### `CLAUDE_CODE_REMOTE`
- **Lines:** 162816, 245424, 287048, 287053, 292017, 292477, 411847, 427870, 428379, 515485, 535809, 539169, 558850, 563947, 598035, 600363
- **Type:** Boolean (checked with `X1()`)
- **Controls:** Master flag that indicates the process is running in a remote environment (cloud container). When `"true"`, increases Node heap to 8192 MB, disables local-only features (IDE detection, file watchers), enables keepalive sending, and changes auth flow to require `CLAUDE_CODE_OAUTH_TOKEN` or `CLAUDE_CODE_SESSION_ACCESS_TOKEN`.
- **Default:** `undefined` (not remote)

### `CLAUDE_CODE_REMOTE_SESSION_ID`
- **Lines:** 236593, 457998, 458089, 535820-535821, 598571
- **Type:** String (UUID)
- **Controls:** The session ID for this remote environment. Sent to API as `claudeCodeRemoteSessionId` in telemetry. Used when constructing file download URLs and for session lifecycle management.
- **Default:** Falls back to `d1()` (generated UUID)

### `CLAUDE_CODE_REMOTE_SEND_KEEPALIVES`
- **Lines:** 296217, 296239
- **Type:** Boolean
- **Controls:** Whether to send periodic keepalive signals to the remote session transport to prevent connection timeouts.
- **Default:** `false`

### `CLAUDE_CODE_REMOTE_MEMORY_DIR`
- **Lines:** 162817, 162825-162826, 287601-287604, 287629-287633
- **Type:** String (directory path)
- **Controls:** Overrides the directory used for storing CLAUDE.md project memory files in remote environments. When set, auto-memory is NOT disabled even in remote mode (normally it is). Also used for project-level memory path resolution.
- **Default:** `undefined` (auto-memory disabled in remote mode unless this is set)

### `CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE`
- **Lines:** 535812-535814
- **Type:** String
- **Controls:** Recorded in telemetry as `claudeCodeRemoteEnvironmentType`. Describes the kind of remote environment (e.g., "fireworks", "modal", etc.).
- **Default:** `undefined`

### `CLAUDE_CODE_SESSION_ACCESS_TOKEN`
- **Lines:** 196382, 196391, 196398, 540814, 540960, 598033, 598567
- **Type:** String (token)
- **Controls:** The access token for authenticating to the sessions API. If it starts with `"sk-ant-sid"`, it is treated as a legacy session key (sent via Cookie header); otherwise it is sent as a Bearer token. Set by the bridge when spawning child processes.
- **Default:** `undefined`

### `CLAUDE_CODE_ORGANIZATION_UUID`
- **Lines:** 196391, 196681
- **Type:** String (UUID)
- **Controls:** The organization UUID used when making session API calls. Sent as `X-Organization-Uuid` header when using session key auth.
- **Default:** `undefined`

### `CLAUDE_CODE_ACCOUNT_UUID`
- **Lines:** 196679
- **Type:** String (UUID)
- **Controls:** Pre-populates the OAuth account UUID if known, avoiding an extra profile lookup call.
- **Default:** `undefined`

### `CLAUDE_CODE_USER_EMAIL`
- **Lines:** 196680
- **Type:** String
- **Controls:** Pre-populates the user email for account identity, alongside `CLAUDE_CODE_ACCOUNT_UUID` and `CLAUDE_CODE_ORGANIZATION_UUID`.
- **Default:** `undefined`

### `CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR`
- **Lines:** 196336, 196340, 196350
- **Type:** String (integer, file descriptor number)
- **Controls:** File descriptor from which to read a session auth token. Used when the token is passed via a file descriptor rather than an env var (security measure to avoid token in process listing). Read as UTF-8 from `/dev/fd/{N}` (macOS) or `/proc/self/fd/{N}` (Linux).
- **Default:** `undefined`

### `CLAUDE_CODE_CONTAINER_ID`
- **Lines:** 236592, 411848, 535817-535818
- **Type:** String
- **Controls:** Identifies the container this instance runs in. Used in telemetry (`claudeCodeContainerId`). Also used in API client headers for additional context.
- **Default:** `undefined`

### `CLAUDE_CODE_ENVIRONMENT_KIND`
- **Lines:** 272395, 540812, 559663, 598038
- **Type:** String (e.g., `"bridge"`)
- **Controls:** Determines the execution context. When `"bridge"`, the process is running as a bridge-spawned child session, which affects I/O routing and debug logging.
- **Default:** `undefined`

### `CLAUDE_CODE_ENVIRONMENT_RUNNER_VERSION`
- **Lines:** 559651, 559657
- **Type:** String (semver)
- **Controls:** Sent as `x-environment-runner-version` header in remote I/O transport connections. Identifies the runner/container image version.
- **Default:** `undefined`

### `CLAUDE_CODE_WORKER_EPOCH`
- **Lines:** 559415, 559419
- **Type:** String (integer)
- **Controls:** Required by CCRClient (Cloud Code Runner v2). Identifies the worker epoch for session lifecycle management. Must be a valid integer; CCRClient initialization fails if missing/invalid.
- **Default:** `undefined` (required for CCR v2)

### `CLAUDE_CODE_USE_CCR_V2`
- **Lines:** 559377, 559680, 565340, 565344
- **Type:** Boolean
- **Controls:** Enables Cloud Code Runner v2 protocol. Changes transport to HTTP-based SSE instead of raw WebSocket. Uses `/worker/events/stream` path suffix. Creates a `CCRClient` for reporting state and heartbeats.
- **Default:** `false`

### `CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2`
- **Lines:** 540815, 559387
- **Type:** Boolean
- **Controls:** Selects the v2 POST-based ingress transport (`Ir6`) instead of the default WebSocket-based transport (`Sr6`) for session event streaming. Set to `"1"` automatically by the bridge when spawning sessions.
- **Default:** `false`

### `CLAUDE_CODE_EAGER_FLUSH`
- **Lines:** 561248, 561352, 561421, 561451, 561482
- **Type:** Boolean
- **Controls:** Forces immediate flushing of output to the transport layer rather than buffering. Used in remote/cowork contexts for lower latency streaming.
- **Default:** `false`

### `CLAUDE_CODE_IS_COWORK`
- **Lines:** 561249, 561353, 561422, 561452, 561483
- **Type:** Boolean
- **Controls:** Indicates this instance is part of a cowork (collaborative) session. Like `CLAUDE_CODE_EAGER_FLUSH`, triggers immediate output flushing.
- **Default:** `false`

### `CLAUDE_CODE_EXIT_AFTER_STOP_DELAY`
- **Lines:** 561649
- **Type:** String (integer, milliseconds)
- **Controls:** Delay before the process exits after receiving a stop signal. Allows final cleanup/flush of data.
- **Default:** `undefined`

### `CLAUDE_CODE_EXIT_AFTER_FIRST_RENDER`
- **Lines:** 597916
- **Type:** Boolean
- **Controls:** Exits the process immediately after the first UI render. Used for testing/benchmarking startup time.
- **Default:** `false`

### `CLAUDE_CODE_INCLUDE_PARTIAL_MESSAGES`
- **Lines:** 598529
- **Type:** Boolean
- **Controls:** Includes partial (in-progress) messages in output. Used by SDK consumers that need streaming partial results.
- **Default:** `false`

### `CLAUDE_CODE_RESUME_INTERRUPTED_TURN`
- **Lines:** 563757
- **Type:** String
- **Controls:** Resumes an interrupted turn from a previous session. The value specifies the turn/message to resume from.
- **Default:** `undefined`

### `CLAUDE_CODE_FORCE_SANDBOX`
- **Lines:** 540813
- **Type:** Boolean
- **Controls:** Forces sandbox mode for the spawned child session. Set by the bridge when `sandbox` option is enabled in session config.
- **Default:** `false`

### `CLAUDE_CODE_ADDITIONAL_PROTECTION`
- **Lines:** 236608
- **Type:** Boolean
- **Controls:** Enables additional security protections in the API client configuration.
- **Default:** `false`

### `CLAUDE_CODE_HOST_HTTP_PROXY_PORT`
- **Lines:** 160663
- **Type:** String (integer, port)
- **Controls:** Passed into bubblewrap sandbox via `--setenv`. Configures the HTTP proxy port on the host for sandboxed processes.
- **Default:** `undefined`

### `CLAUDE_CODE_HOST_SOCKS_PROXY_PORT`
- **Lines:** 160665
- **Type:** String (integer, port)
- **Controls:** Passed into bubblewrap sandbox via `--setenv`. Configures the SOCKS proxy port on the host for sandboxed processes.
- **Default:** `undefined`

### `CLAUDE_CODE_TAGS`
- **Lines:** 535823-535824
- **Type:** String
- **Controls:** Arbitrary tags string attached to telemetry context for categorizing/filtering sessions.
- **Default:** `undefined`

### `CLAUDE_CODE_ACTION`
- **Lines:** 535827, 597996-597997
- **Type:** Boolean
- **Controls:** Indicates the process is running as a GitHub Action. Sets entrypoint to `"claude-code-github-action"`.
- **Default:** `false`

---

## Environment Variables - Authentication / OAuth

### `ANTHROPIC_API_KEY`
- **Lines:** 157260, 395151, 395161, 461620-461659, 488085, 528724, 539194-539213, 548316-548317, 597848-597849
- **Type:** String (API key)
- **Controls:** Primary API key for authenticating to the Anthropic API. Used when OAuth is not available. Checked as auth source after OAuth methods. Key is validated/masked in UI display.
- **Default:** `undefined`

### `ANTHROPIC_AUTH_TOKEN`
- **Lines:** 157261, 236714, 539161, 539173-539174
- **Type:** String (Bearer token)
- **Controls:** Alternative Bearer token for Anthropic API auth. Takes precedence over API key when present. Source identified as `"ANTHROPIC_AUTH_TOKEN"`.
- **Default:** `undefined`

### `CLAUDE_CODE_OAUTH_TOKEN`
- **Lines:** 539175-539176, 539201, 539503, 539727, 539831-539833, 540811
- **Type:** String (OAuth access token)
- **Controls:** OAuth access token for Claude Code. When present, used as the primary auth credential. Cleared (`void 0`) in bridge-spawned children (replaced with `CLAUDE_CODE_SESSION_ACCESS_TOKEN`).
- **Default:** `undefined`

### `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR`
- **Lines:** 538975, 538981, 539178, 539202, 539728
- **Type:** String (integer, file descriptor)
- **Controls:** File descriptor from which to read the OAuth token. Security measure to avoid token in env var (visible in `/proc`). Must be a valid integer.
- **Default:** `undefined`

### `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR`
- **Lines:** 539019, 539025, 539163
- **Type:** String (integer, file descriptor)
- **Controls:** File descriptor from which to read the API key, similar security measure to the token FD variants.
- **Default:** `undefined`

### `CLAUDE_CODE_OAUTH_REFRESH_TOKEN`
- **Lines:** 395089
- **Type:** String
- **Controls:** OAuth refresh token for automated token refresh. Requires `CLAUDE_CODE_OAUTH_SCOPES` to also be set.
- **Default:** `undefined`

### `CLAUDE_CODE_OAUTH_SCOPES`
- **Lines:** 395091, 395094
- **Type:** String (space-separated scope list)
- **Controls:** Required when using `CLAUDE_CODE_OAUTH_REFRESH_TOKEN`. Specifies the OAuth scopes for token refresh (e.g., `"user:profile user:inference user:sessions:claude_code user:mcp_servers"`).
- **Default:** `undefined`

### `CLAUDE_CODE_OAUTH_CLIENT_ID`
- **Lines:** 42530
- **Type:** String (UUID)
- **Controls:** Overrides the default OAuth client ID used during the OAuth flow.
- **Default:** `"9d1c250a-e61b-44d9-88ed-5944d1962f5e"` (production)

### `CLAUDE_CODE_CUSTOM_OAUTH_URL`
- **Lines:** 42490, 42511, 42515
- **Type:** String (URL)
- **Controls:** Custom OAuth provider URL. Must be an "approved endpoint" or throws error. When set, uses `"-custom-oauth"` suffix for the OAuth config file.
- **Default:** `undefined`

### `CLAUDE_CODE_API_KEY_HELPER_TTL_MS`
- **Lines:** 349744, 539255, 539260
- **Type:** String (integer, milliseconds)
- **Controls:** TTL (time-to-live) for cached API keys from the API key helper. Must be a valid number.
- **Default:** `undefined` (uses internal default)

---

## Environment Variables - API Provider Configuration

### `ANTHROPIC_BASE_URL`
- **Lines:** 69288, 157259, 394934, 415795, 454410-454411, 536531, 544603, 598575
- **Type:** String (URL)
- **Controls:** Base URL for the Anthropic API. Used for all API requests, file uploads, sessions, settings, etc.
- **Default:** `"https://api.anthropic.com"`

### `CLAUDE_CODE_API_BASE_URL`
- **Lines:** 544604
- **Type:** String (URL)
- **Controls:** Secondary override for the API base URL (checked after `ANTHROPIC_BASE_URL`). Used specifically in the files-api module.
- **Default:** `"https://api.anthropic.com"`

### `ANTHROPIC_MODEL`
- **Lines:** 349734, 454413-454414, 535339, 599145
- **Type:** String (model ID)
- **Controls:** Overrides the default model used for conversations.
- **Default:** Determined by provider

### `ANTHROPIC_SMALL_FAST_MODEL`
- **Lines:** 349736, 454416-454417, 535323
- **Type:** String (model ID)
- **Controls:** Overrides the small/fast model used for auxiliary tasks (tool preflight, etc.).
- **Default:** `uT6()` (internal default)

### `ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION`
- **Lines:** 236631-236632, 349735
- **Type:** String (AWS region)
- **Controls:** Separate AWS region for the small/fast model when using Bedrock (allows routing auxiliary calls to a different region).
- **Default:** Uses main region

### `ANTHROPIC_DEFAULT_SONNET_MODEL`
- **Lines:** 349732, 449428, 535359-535360
- **Type:** String (model ID)
- **Controls:** Overrides the model returned when the "sonnet" model class is requested.
- **Default:** Internal mapping

### `ANTHROPIC_DEFAULT_OPUS_MODEL`
- **Lines:** 349731, 449449, 535353-535354
- **Type:** String (model ID)
- **Controls:** Overrides the model returned when the "opus" model class is requested.
- **Default:** Internal mapping

### `ANTHROPIC_DEFAULT_HAIKU_MODEL`
- **Lines:** 349730, 449495, 535365-535366
- **Type:** String (model ID)
- **Controls:** Overrides the model returned when the "haiku" model class is requested.
- **Default:** Internal mapping

### `ANTHROPIC_CUSTOM_HEADERS`
- **Lines:** 236606, 236719, 349729
- **Type:** String (serialized headers)
- **Controls:** Additional custom headers to include in API requests.
- **Default:** `undefined`

### `ANTHROPIC_BETAS`
- **Lines:** 69472-69474
- **Type:** String (comma-separated beta IDs)
- **Controls:** Additional beta feature IDs to include in API requests (appended to the built-in betas list). Only applied for non-haiku models.
- **Default:** `undefined`

### `CLAUDE_CODE_USE_BEDROCK`
- **Lines:** 54354, 62412, 69276, 236626, 237591, 237711, 240357, 295283, 337828, 349756, 415792, 455835, 539156, 539588, 539665, 597922
- **Type:** Boolean
- **Controls:** Routes all API calls through Amazon Bedrock instead of the direct Anthropic API.
- **Default:** `false`

### `CLAUDE_CODE_USE_VERTEX`
- **Lines:** 54355, 62413, 69278, 236675, 295282, 337829, 349758, 415793, 455836, 539157, 539589, 539666
- **Type:** Boolean
- **Controls:** Routes all API calls through Google Vertex AI.
- **Default:** `false`

### `CLAUDE_CODE_USE_FOUNDRY`
- **Lines:** 54356, 62414, 69280, 236655, 337830, 349757, 415794, 455837, 539158, 539590, 539667
- **Type:** Boolean
- **Controls:** Routes all API calls through Azure AI Foundry.
- **Default:** `false`

### `CLAUDE_CODE_SKIP_BEDROCK_AUTH`
- **Lines:** 124047, 124086, 236637, 236646, 349752, 394941
- **Type:** Boolean
- **Controls:** Skips AWS authentication when using Bedrock (useful for custom proxy setups that handle auth).
- **Default:** `false`

### `CLAUDE_CODE_SKIP_VERTEX_AUTH`
- **Lines:** 236688, 349754, 394951
- **Type:** Boolean
- **Controls:** Skips GCP authentication when using Vertex AI.
- **Default:** `false`

### `CLAUDE_CODE_SKIP_FOUNDRY_AUTH`
- **Lines:** 236661, 349753, 394959
- **Type:** Boolean
- **Controls:** Skips Azure authentication when using AI Foundry.
- **Default:** `false`

### `ANTHROPIC_BEDROCK_BASE_URL`
- **Lines:** 124050-124051, 124089-124090, 206900
- **Type:** String (URL)
- **Controls:** Custom endpoint for the Bedrock API.
- **Default:** `undefined` (uses AWS SDK default)

### `ANTHROPIC_VERTEX_BASE_URL`
- **Lines:** 236494
- **Type:** String (URL)
- **Controls:** Custom base URL for the Vertex AI API.
- **Default:** `undefined`

### `ANTHROPIC_VERTEX_PROJECT_ID`
- **Lines:** 236496, 236548, 236565, 236694, 394947
- **Type:** String
- **Controls:** GCP project ID for Vertex AI. Required when using Vertex.
- **Default:** Resolved from credentials if possible

### `ANTHROPIC_FOUNDRY_BASE_URL`
- **Lines:** 207064, 394955
- **Type:** String (URL)
- **Controls:** Custom base URL for the Azure AI Foundry API.
- **Default:** `undefined`

### `ANTHROPIC_FOUNDRY_API_KEY`
- **Lines:** 207065, 236660, 349733
- **Type:** String (API key)
- **Controls:** API key for Azure AI Foundry.
- **Default:** `undefined`

### `ANTHROPIC_FOUNDRY_RESOURCE`
- **Lines:** 207066, 394957
- **Type:** String
- **Controls:** Azure resource name for AI Foundry. Alternative to providing `baseURL`.
- **Default:** `undefined`

### `AWS_REGION` / `AWS_DEFAULT_REGION`
- **Lines:** 3793, 349737
- **Type:** String (AWS region)
- **Controls:** Default AWS region for Bedrock calls.
- **Default:** `"us-east-1"`

### `CLOUD_ML_REGION`
- **Lines:** 3797
- **Type:** String (GCP region)
- **Controls:** Region for Vertex AI / Cloud ML.
- **Default:** `"us-east5"`

### `BEDROCK_BASE_URL`
- **Lines:** 394937
- **Type:** String (URL)
- **Controls:** Alternative env var name for Bedrock base URL (used in status/diagnostics display).
- **Default:** `undefined`

### `VERTEX_BASE_URL`
- **Lines:** 394945
- **Type:** String (URL)
- **Controls:** Alternative env var name for Vertex base URL (used in status/diagnostics display).
- **Default:** `undefined`

### `CLAUDE_CODE_CLIENT_CERT`
- **Lines:** 84541, 84543, 394971, 394974, 597884
- **Type:** String (file path)
- **Controls:** Path to client certificate for mTLS authentication.
- **Default:** `undefined`

### `CLAUDE_CODE_CLIENT_KEY`
- **Lines:** 84550, 84552, 394976, 394979
- **Type:** String (file path)
- **Controls:** Path to client key for mTLS authentication.
- **Default:** `undefined`

### `CLAUDE_CODE_CLIENT_KEY_PASSPHRASE`
- **Lines:** 84559-84560
- **Type:** String
- **Controls:** Passphrase for the client key file (mTLS).
- **Default:** `undefined`

### `CLAUDE_CODE_PROXY_RESOLVES_HOSTS`
- **Lines:** 111185
- **Type:** Boolean
- **Controls:** Indicates the configured proxy handles DNS resolution (disables local DNS lookup).
- **Default:** `false`

---

## Environment Variables - MCP

### `MCP_TIMEOUT`
- **Lines:** 349768
- **Type:** String (integer, milliseconds)
- **Controls:** Timeout for MCP server connection/initialization (in managed env allowlist).
- **Default:** Internal default

### `MCP_TOOL_TIMEOUT`
- **Lines:** 349769
- **Type:** String (integer, milliseconds)
- **Controls:** Timeout for individual MCP tool calls (in managed env allowlist).
- **Default:** Internal default

### `MAX_MCP_OUTPUT_TOKENS`
- **Lines:** 349766
- **Type:** String (integer)
- **Controls:** Maximum output tokens allowed from MCP tool calls (in managed env allowlist).
- **Default:** Internal default

### `CLAUDE_CODE_SSE_PORT`
- **Lines:** 284957
- **Type:** String (integer, port)
- **Controls:** Port number for the IDE SSE (Server-Sent Events) server that enables IDE integration (VS Code, JetBrains).
- **Default:** Auto-assigned

### `VOICE_STREAM_BASE_URL`
- **Lines:** 515175-515180
- **Type:** String (URL, wss:// or ws://)
- **Controls:** Override for the voice stream WebSocket URL. Normally derived from `CLAUDE_AI_AUTHORIZE_URL` origin.
- **Default:** Derived from Claude AI URL (wss://claude.ai or similar)

---

## Environment Variables - Telemetry / Observability

### `CLAUDE_CODE_ENABLE_TELEMETRY`
- **Lines:** 349748, 392007, 392067
- **Type:** Boolean
- **Controls:** Enables OpenTelemetry-based third-party telemetry export.
- **Default:** `false`

### `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA` / `ENABLE_ENHANCED_TELEMETRY_BETA`
- **Lines:** 298627-298628
- **Type:** Boolean
- **Controls:** Enables enhanced telemetry (more detailed event data). Either env var works; also gated behind `enhanced_telemetry_beta` feature flag.
- **Default:** `false`

### `CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS`
- **Lines:** 392106, 392199
- **Type:** String (integer, milliseconds)
- **Controls:** Timeout for OpenTelemetry shutdown flush.
- **Default:** `"2000"`

### `CLAUDE_CODE_OTEL_FLUSH_TIMEOUT_MS`
- **Lines:** 392249
- **Type:** String (integer, milliseconds)
- **Controls:** Timeout for OpenTelemetry periodic flush.
- **Default:** `"5000"`

### `CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS`
- **Lines:** 539684
- **Type:** String (integer, milliseconds)
- **Controls:** Debounce interval for the OTEL headers helper subprocess.
- **Default:** `IMz.toString()` (internal constant)

### `CLAUDE_CODE_DATADOG_FLUSH_INTERVAL_MS`
- **Lines:** 180678
- **Type:** String (integer, milliseconds)
- **Controls:** Interval for flushing Datadog telemetry events.
- **Default:** `Q69` (internal constant)

### `CLAUDE_CODE_DIAGNOSTICS_FILE`
- **Lines:** 125308
- **Type:** String (file path)
- **Controls:** Path to write diagnostic information.
- **Default:** `undefined`

### `CLAUDE_CODE_PERFETTO_TRACE`
- **Lines:** 298225
- **Type:** String (file path)
- **Controls:** Path to write Perfetto trace for startup profiling.
- **Default:** `undefined`

### `CLAUDE_CODE_DEBUG_LOGS_DIR`
- **Lines:** 3926
- **Type:** String (directory path)
- **Controls:** Directory for debug log files.
- **Default:** Falls back to internal default

### `CLAUDE_CODE_PROFILE_STARTUP`
- **Lines:** 4120, 298021
- **Type:** String (`"1"` to enable)
- **Controls:** Enables startup profiling/performance measurement.
- **Default:** `undefined`

### `ANTHROPIC_LOG`
- **Lines:** 157287, 522591
- **Type:** String (e.g., `"debug"`)
- **Controls:** Logging level for the Anthropic SDK client.
- **Default:** `undefined`

---

## Environment Variables - General Configuration

### `CLAUDE_CONFIG_DIR`
- **Lines:** 3753, 415796
- **Type:** String (directory path)
- **Controls:** Overrides the default `~/.claude` config directory.
- **Default:** `~/.claude`

### `CLAUDE_CODE_ENTRYPOINT`
- **Lines:** 162753, 197247, 197251-197252, 247458-247460, 298004-298005, 457523, 535640-535641, 556397, 597989-598000, 598022-598035
- **Type:** String (`"cli"`, `"mcp"`, `"sdk-ts"`, `"sdk-py"`, `"sdk-cli"`, `"claude-vscode"`, `"local-agent"`, `"claude-desktop"`, `"remote"`, `"claude-code-github-action"`)
- **Controls:** Identifies how Claude Code was launched. Affects feature availability (e.g., SDK entrypoints skip certain UI features) and is included in the User-Agent string.
- **Default:** Auto-detected; `"cli"` for direct invocation

### `CLAUDE_CODE_HOST_PLATFORM`
- **Lines:** 53974
- **Type:** String
- **Controls:** Overrides the detected host platform identifier.
- **Default:** Auto-detected

### `CLAUDE_CODE_SHELL`
- **Lines:** 270590, 270596
- **Type:** String (path to shell binary)
- **Controls:** Overrides the shell used for command execution. Must be a valid bash/zsh path.
- **Default:** Auto-detected

### `CLAUDE_CODE_SHELL_PREFIX`
- **Lines:** 270431, 270487-270488, 283221-283222, 532089-532090
- **Type:** String (command prefix)
- **Controls:** Command prefix prepended to all shell commands (e.g., for entering specific environments).
- **Default:** `undefined`

### `CLAUDE_CODE_TMPDIR`
- **Lines:** 178959, 270505, 270632, 537404
- **Type:** String (directory path)
- **Controls:** Temporary directory for Claude Code operations. Set as `CLAUDE_CODE_TMPDIR` in child process environments.
- **Default:** `/tmp` (Unix) or `cXz()` (Windows)

### `CLAUDE_CODE_MAX_OUTPUT_TOKENS`
- **Lines:** 349751, 466090, 521932, 522478-522479
- **Type:** String (integer)
- **Controls:** Maximum output tokens per model response. Configurable per model.
- **Default:** Model-dependent

### `CLAUDE_CODE_MAX_RETRIES`
- **Lines:** 240388-240389
- **Type:** String (integer)
- **Controls:** Maximum number of API call retries on transient errors.
- **Default:** Provider-dependent

### `CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY`
- **Lines:** 411690
- **Type:** String (integer)
- **Controls:** Maximum number of tool uses executed concurrently.
- **Default:** `10`

### `CLAUDE_CODE_SUBAGENT_MODEL`
- **Lines:** 246802-246803, 349755
- **Type:** String (model ID)
- **Controls:** Model used for subagent (Agent tool) calls.
- **Default:** Uses main model

### `CLAUDE_CODE_EFFORT_LEVEL`
- **Lines:** 162719
- **Type:** String
- **Controls:** Controls the thinking effort level for model responses.
- **Default:** `undefined` (uses default effort)

### `CLAUDE_CODE_EXTRA_BODY`
- **Lines:** 521160, 521168, 521173
- **Type:** String (JSON object)
- **Controls:** Additional JSON body fields merged into every API request. Must be a valid JSON object.
- **Default:** `undefined`

### `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`
- **Lines:** 54358, 62416, 337850, 455840, 487063, 538749-538750, 349746
- **Type:** Boolean (truthy string)
- **Controls:** Disables all non-essential network traffic (telemetry, update checks, feedback, settings sync). Does NOT affect core API calls.
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`
- **Lines:** 69426, 349745
- **Type:** Boolean
- **Controls:** Disables experimental beta features from being sent in API requests.
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_1M_CONTEXT`
- **Lines:** 69301
- **Type:** Boolean
- **Controls:** Disables the 1M token context window beta.
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_THINKING`
- **Lines:** 521602
- **Type:** Boolean
- **Controls:** Disables extended thinking in model responses.
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING`
- **Lines:** 521607
- **Type:** Boolean
- **Controls:** Disables adaptive thinking budget adjustments.
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_FAST_MODE`
- **Lines:** 453766, 534704
- **Type:** Boolean
- **Controls:** Disables fast mode (faster output from same model).
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_AUTO_MEMORY`
- **Lines:** 162812, 244769, 244771
- **Type:** Boolean
- **Controls:** Disables automatic memory extraction and CLAUDE.md management.
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_COMMAND_INJECTION_CHECK`
- **Lines:** 528268, 528444, 528500
- **Type:** Boolean
- **Controls:** Disables the command injection security check on shell commands.
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS`
- **Lines:** 299019, 414141, 420329, 523279, 523994, 588272
- **Type:** Boolean
- **Controls:** Disables all background tasks (auto-compaction, caching, pre-flight checks, etc.).
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING`
- **Lines:** 418561, 418566, 461174
- **Type:** Boolean
- **Controls:** Disables git-based file checkpointing (the shadow git repo that tracks file changes).
- **Default:** `false`

### `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING`
- **Lines:** 418566
- **Type:** Boolean
- **Controls:** Enables file checkpointing specifically for SDK entrypoints (normally disabled for SDK).
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_ATTACHMENTS`
- **Lines:** 289951
- **Type:** Boolean
- **Controls:** Disables file attachments in the UI.
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_TERMINAL_TITLE`
- **Lines:** 349747, 592384
- **Type:** Boolean
- **Controls:** Prevents Claude Code from setting the terminal title.
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY`
- **Lines:** 588748, 588881
- **Type:** Boolean
- **Controls:** Disables the feedback survey prompt.
- **Default:** `false`

### `CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL`
- **Lines:** 563053
- **Type:** Boolean
- **Controls:** Disables automatic installation of official marketplace MCP servers.
- **Default:** `false`

### `CLAUDE_CODE_SIMPLE`
- **Lines:** 245440, 245492, 246537, 294485, 293994, 451806, 451825, 532523, 533176, 556395, 600191
- **Type:** Boolean
- **Controls:** Simplified/minimal mode. Disables CLAUDE.md loading, rich UI elements, file suggestions, and various interactive features.
- **Default:** `false`

### `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS`
- **Lines:** 162856, 349749, 415779
- **Type:** Boolean
- **Controls:** Enables the experimental agent teams feature (multi-agent coordination).
- **Default:** `false`

### `CLAUDE_CODE_TEAM_NAME`
- **Lines:** 451316
- **Type:** String
- **Controls:** Team name for agent teams. Required for team broadcast operations.
- **Default:** `undefined`

### `CLAUDE_CODE_AGENT_NAME`
- **Lines:** 451323
- **Type:** String
- **Controls:** Agent name within a team. Required for broadcast sender identification.
- **Default:** `undefined`

### `CLAUDE_CODE_TEAMMATE_COMMAND`
- **Lines:** 287704
- **Type:** String (constant `"CLAUDE_CODE_TEAMMATE_COMMAND"`)
- **Controls:** Env var name used to pass teammate command configuration.
- **Default:** N/A (constant)

### `CLAUDE_CODE_ENABLE_TASKS`
- **Lines:** 245846
- **Type:** Boolean
- **Controls:** Enables the tasks/todo feature.
- **Default:** `false`

### `CLAUDE_CODE_TASK_LIST_ID`
- **Lines:** 245879-245880
- **Type:** String
- **Controls:** Pre-selects a specific task list by ID.
- **Default:** `undefined`

### `CLAUDE_CODE_PLAN_MODE_REQUIRED`
- **Lines:** 245753
- **Type:** String (`"true"`)
- **Controls:** Forces plan mode to be required for all operations.
- **Default:** `undefined`

### `CLAUDE_CODE_PLAN_V2_AGENT_COUNT`
- **Lines:** 448834-448835
- **Type:** String (integer)
- **Controls:** Number of agents to use in plan v2 execution.
- **Default:** Internal default

### `CLAUDE_CODE_PLAN_V2_EXPLORE_AGENT_COUNT`
- **Lines:** 448845-448846
- **Type:** String (integer)
- **Controls:** Number of exploration agents in plan v2.
- **Default:** Internal default

### `CLAUDE_CODE_PLAN_MODE_INTERVIEW_PHASE`
- **Lines:** 448852
- **Type:** String
- **Controls:** Overrides the plan mode interview phase behavior.
- **Default:** Falls back to `tengu_plan_mode_interview_phase` flag

### `CLAUDE_CODE_ENABLE_CFC`
- **Lines:** 507415-507416
- **Type:** Boolean
- **Controls:** Enables/disables CFC (Chrome for Claude) feature.
- **Default:** Feature-flag dependent

### `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION`
- **Lines:** 412023, 453592, 564189
- **Type:** String (`"false"` to disable)
- **Controls:** Controls prompt suggestion feature in the UI.
- **Default:** Enabled (not `"false"`)

### `CLAUDE_CODE_ENABLE_TOKEN_USAGE_ATTACHMENT`
- **Lines:** 290924
- **Type:** Boolean
- **Controls:** Enables token usage information as a message attachment.
- **Default:** `false`

### `CLAUDE_CODE_STREAMING_TEXT`
- **Lines:** 594229
- **Type:** Boolean
- **Controls:** Enables streaming text display mode.
- **Default:** `false`

### `CLAUDE_CODE_SYNTAX_HIGHLIGHT`
- **Lines:** 426535, 459797
- **Type:** Boolean (also `Qw()` for false-check)
- **Controls:** Enables/disables syntax highlighting in output.
- **Default:** `true`

### `CLAUDE_CODE_ACCESSIBILITY`
- **Lines:** 148549, 148647, 179565
- **Type:** Boolean
- **Controls:** Enables accessibility mode (disables animations, changes rendering).
- **Default:** `false`

### `CLAUDE_CODE_BASE_REF`
- **Lines:** 427521
- **Type:** String (git ref)
- **Controls:** Overrides the base git reference for diff operations.
- **Default:** Auto-detected from git

### `CLAUDE_CODE_GLOB_TIMEOUT_SECONDS`
- **Lines:** 58586
- **Type:** String (integer, seconds)
- **Controls:** Timeout for glob file search operations.
- **Default:** `0` (unlimited)

### `CLAUDE_CODE_GLOB_NO_IGNORE`
- **Lines:** 538017
- **Type:** Boolean
- **Controls:** Whether glob search respects .gitignore rules.
- **Default:** `"true"` (does NOT ignore .gitignore -- searches all files)

### `CLAUDE_CODE_GLOB_HIDDEN`
- **Lines:** 538018
- **Type:** Boolean
- **Controls:** Whether glob search includes hidden files.
- **Default:** `"true"` (includes hidden files)

### `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS`
- **Lines:** 274054
- **Type:** String (integer)
- **Controls:** Maximum output tokens for file read tool results.
- **Default:** Internal default

### `CLAUDE_CODE_USE_NATIVE_FILE_SEARCH`
- **Lines:** 518293
- **Type:** Boolean
- **Controls:** Uses native file search implementation instead of ripgrep-based search.
- **Default:** `false`

### `CLAUDE_CODE_FORCE_GLOBAL_CACHE`
- **Lines:** 246576, 520853, 521483
- **Type:** Boolean
- **Controls:** Forces the system prompt global cache to be enabled.
- **Default:** `false`

### `CLAUDE_CODE_BUBBLEWRAP`
- **Lines:** 69210, 556426
- **Type:** String (`"1"`)
- **Controls:** Indicates the process is running inside a bubblewrap sandbox (Linux).
- **Default:** `undefined`

### `CLAUDE_CODE_BASH_SANDBOX_SHOW_INDICATOR`
- **Lines:** 524154
- **Type:** Boolean
- **Controls:** Shows a visual indicator when commands run in a sandboxed bash.
- **Default:** `false`

### `CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE`
- **Lines:** 297815
- **Type:** String (integer)
- **Controls:** Overrides the blocking limit threshold for API calls.
- **Default:** Internal default

### `CLAUDE_CODE_DONT_INHERIT_ENV`
- **Lines:** 270305
- **Type:** Boolean
- **Controls:** Prevents child processes from inheriting the parent's environment variables.
- **Default:** `false`

### `CLAUDE_CODE_GIT_BASH_PATH`
- **Lines:** 56928-56932, 56942
- **Type:** String (file path)
- **Controls:** Path to git-bash on Windows. Required when git-bash is not in PATH.
- **Default:** Auto-detected from PATH

### `CLAUDE_CODE_PLUGIN_CACHE_DIR`
- **Lines:** 247482-247483, 269461, 587477, 587490
- **Type:** String (directory path)
- **Controls:** Directory for caching MCP plugin installations.
- **Default:** Internal default

### `CLAUDE_CODE_PLUGIN_SEED_DIR`
- **Lines:** 247487
- **Type:** String (directory path)
- **Controls:** Seed directory containing pre-installed plugins.
- **Default:** `undefined`

### `CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS`
- **Lines:** 291259, 291307, 291448
- **Type:** String (integer, milliseconds)
- **Controls:** Timeout for git operations when installing MCP plugins (clone, pull).
- **Default:** Internal default

### `CLAUDE_CODE_PLUGIN_USE_ZIP_CACHE`
- **Lines:** 269457
- **Type:** Boolean
- **Controls:** Uses zip-based caching for plugin distribution.
- **Default:** `false`

### `CLAUDE_CODE_USE_COWORK_PLUGINS`
- **Lines:** 247478, 534404
- **Type:** Boolean
- **Controls:** Enables cowork plugin loading mode.
- **Default:** `false`

### `CLAUDE_CODE_SYNC_PLUGIN_INSTALL`
- **Lines:** 556404, 563978
- **Type:** Boolean
- **Controls:** Installs plugins synchronously at startup instead of in the background.
- **Default:** `false`

### `CLAUDE_CODE_SYNC_PLUGIN_INSTALL_TIMEOUT_MS`
- **Lines:** 564011
- **Type:** String (integer, milliseconds)
- **Controls:** Timeout for synchronous plugin installation.
- **Default:** Internal default

### `CLAUDE_CODE_AUTO_CONNECT_IDE`
- **Lines:** 588218-588219
- **Type:** Boolean
- **Controls:** Automatically connects to the IDE SSE server.
- **Default:** `undefined`

### `CLAUDE_CODE_IDE_SKIP_VALID_CHECK`
- **Lines:** 284970
- **Type:** String (`"true"`)
- **Controls:** Skips validation of the IDE SSE connection.
- **Default:** `undefined`

### `CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL`
- **Lines:** 285261, 349750
- **Type:** String (`"true"`)
- **Controls:** Skips automatic IDE extension installation.
- **Default:** `undefined`

### `CLAUDE_CODE_IDE_HOST_OVERRIDE`
- **Lines:** 285471-285472
- **Type:** String (host:port)
- **Controls:** Overrides the host address for the IDE SSE server.
- **Default:** `undefined`

### `CLAUDE_CODE_FORCE_FULL_LOGO`
- **Lines:** 489318
- **Type:** Boolean
- **Controls:** Forces display of the full Claude logo in the terminal header.
- **Default:** `false`

### `CLAUDE_CODE_TMUX_SESSION`
- **Lines:** 418430, 489338, 489346, 489667, 489675
- **Type:** String (tmux session name)
- **Controls:** Tmux session name when running in tmux mode. Used in UI to show detach instructions.
- **Default:** `undefined`

### `CLAUDE_CODE_TMUX_PREFIX`
- **Lines:** 418431, 489352-489353, 489681-489682
- **Type:** String (key combo)
- **Controls:** Tmux prefix key when running in tmux mode. Displayed in detach instructions.
- **Default:** `undefined`

### `CLAUDE_CODE_TMUX_PREFIX_CONFLICTS`
- **Lines:** 418432, 489351, 489680
- **Type:** Boolean
- **Controls:** Indicates the tmux prefix conflicts with the default, so double-press instructions are shown.
- **Default:** `""`

### `CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES`
- **Lines:** 453764
- **Type:** Boolean
- **Controls:** Emits tool use summaries in output (useful for SDK consumers).
- **Default:** `false`

### `CLAUDE_CODE_SAVE_HOOK_ADDITIONAL_CONTEXT`
- **Lines:** 517411
- **Type:** Boolean
- **Controls:** Saves additional context data alongside hook execution results.
- **Default:** `false`

### `CLAUDE_CODE_SKIP_PRECOMPACT_LOAD`
- **Lines:** 517107
- **Type:** Boolean
- **Controls:** Skips loading pre-compacted conversation data.
- **Default:** `false`

### `CLAUDE_CODE_SKIP_PROMPT_HISTORY`
- **Lines:** 171912
- **Type:** Boolean
- **Controls:** Skips loading prompt history from previous sessions.
- **Default:** `false`

### `CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING`
- **Lines:** 520836
- **Type:** Boolean
- **Controls:** Enables fine-grained streaming for tool outputs.
- **Default:** `false`

### `CLAUDE_CODE_ATTRIBUTION_HEADER`
- **Lines:** 162747
- **Type:** Boolean (also `Qw()` for false-check)
- **Controls:** When explicitly set to false, disables the attribution header. Otherwise controlled by `tengu_attribution_header` flag.
- **Default:** Feature-flag dependent

### `CLAUDE_CODE_DISABLE_CLAUDE_MDS`
- **Lines:** 245439
- **Type:** Boolean (truthy string check)
- **Controls:** Disables loading of CLAUDE.md files entirely.
- **Default:** `false`

### `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD`
- **Lines:** 245294
- **Type:** Boolean
- **Controls:** Enables loading CLAUDE.md from additional configured directories.
- **Default:** `false`

### `CLAUDE_CODE_TST_NAMES_IN_MESSAGES`
- **Lines:** 247307-247308
- **Type:** Boolean
- **Controls:** Includes tool/step names in messages (debugging aid).
- **Default:** Feature-flag dependent

### `ENABLE_CLAUDE_CODE_SM_COMPACT` / `DISABLE_CLAUDE_CODE_SM_COMPACT`
- **Lines:** 297359-297360
- **Type:** Boolean
- **Controls:** Enables/disables session memory compaction.
- **Default:** Feature-flag dependent

### `CLAUDE_CODE_SLOW_OPERATION_THRESHOLD_MS`
- **Lines:** 3282
- **Type:** String (integer, milliseconds)
- **Controls:** Threshold for logging slow operations.
- **Default:** Internal default

### `CLAUDECODE`
- **Lines:** 415779
- **Type:** Always set to `"1"` in child processes
- **Controls:** Marker env var indicating a process is running inside Claude Code.
- **Default:** `"1"` (in spawned children)

### `CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR`
- **Lines:** 3800, 349743
- **Type:** Boolean
- **Controls:** Maintains the project working directory between bash commands.
- **Default:** `false`

### `USE_LOCAL_OAUTH`
- **Lines:** 539921, 539928
- **Type:** Boolean
- **Controls:** Uses local OAuth provider (localhost:3000) for development. Selects local bridge URL (`ws://localhost:8765`).
- **Default:** `false`

### `USE_STAGING_OAUTH`
- **Lines:** 539923
- **Type:** Boolean
- **Controls:** Uses staging OAuth provider. Selects staging bridge URL (`wss://bridge-staging.claudeusercontent.com`).
- **Default:** `false`

### `LOCAL_BRIDGE`
- **Lines:** 539921, 539928
- **Type:** Boolean
- **Controls:** Forces local bridge WebSocket URL for development.
- **Default:** `false`

### `DISABLE_INTERLEAVED_THINKING`
- **Lines:** 69462
- **Type:** Boolean
- **Controls:** Disables the interleaved thinking beta feature.
- **Default:** `false`

### `USE_API_CONTEXT_MANAGEMENT`
- **Lines:** 69463, 294189
- **Type:** Boolean
- **Controls:** Enables API-side context management beta. Currently hardcoded to `&& !1` (always false).
- **Default:** `false` (forced off)

### `DISABLE_MICROCOMPACT`
- **Lines:** 294186
- **Type:** Boolean
- **Controls:** Disables micro-compaction of conversation context.
- **Default:** `false`

### `CLAUDE_AFTER_LAST_COMPACT`
- **Lines:** 197139
- **Type:** Boolean
- **Controls:** When fetching session logs, passes `after_last_compact=true` query param to get only logs after the last compaction.
- **Default:** `false`

### `COREPACK_ENABLE_AUTO_PIN`
- **Lines:** 600362
- **Type:** Always set to `"0"`
- **Controls:** Disables corepack auto-pinning. Set unconditionally at startup.
- **Default:** `"0"` (always set)

---

## Feature Flags (tengu_*)

Feature flags are checked via `jA(name, default)` (boolean/value check) or `Jw(name)` (variant/value). They are remotely controlled and cached.

### Remote / Bridge / Sessions

| Flag | Default | Line(s) | Description |
|------|---------|---------|-------------|
| `tengu_ccr_bridge` | `false` | 459564, 459567 | Master gate for the bridge (remote control) system. Must be enabled for bridge REPL to start. |
| `tengu_copper_bridge` | `false` | 539920 | Gates the bridge WebSocket URL resolution. If disabled, no bridge URL is returned. |
| `tengu_bridge_min_version` | `{minVersion:"0.0.0"}` | 459571 | Config object specifying the minimum CLI version required for bridge operation. |
| `tengu_remote_backend` | `false` | 599386 | Enables the new remote backend for teleport sessions. Without this, teleport requires an explicit session ID. |
| `tengu_bridge_poll_interval_ms` | varies | 541725, 562422 | Telemetry/config: polling interval for bridge work items (clamped 1000-300000ms). |
| `tengu_bridge_initial_history_cap` | varies | 562102 | Max initial history events to send when a bridge REPL WebSocket connects (clamped 200-300000). |
| `tengu_session_memory` | `false` | 297361, 549080 | Enables session memory (cross-session learning). |
| `tengu_sm_compact` | `false` | 297362 | Enables session memory compaction. |

### Model / API Behavior

| Flag | Default | Line(s) | Description |
|------|---------|---------|-------------|
| `tengu_marble_anvil` | `false` | 69464, 162679 | Enables API-side context management beta for supported models. |
| `tengu_scarf_coffee` | `false` | 69468 | Enables tool-examples beta header for first-party/foundry providers. |
| `tengu_tool_pear` | variant | 69466, 520813 | Variant flag for structured outputs beta. Checked via `Jw()`. |
| `tengu_attribution_header` | `true` | 162748 | Controls whether the attribution header is sent with API requests. |
| `tengu_amber_flint` | `true` | 162858 | Unknown gating function (returns false disables some feature). |
| `tengu_swann_brevity` | `null` | 246486 | Controls prompt brevity/verbosity level. |
| `tengu_bergotte_lantern` | `false` | 246527 | System prompt caching variant. |
| `tengu_system_prompt_global_cache` | `false` | 246577, 520854, 521484 | Enables global caching for system prompts. |
| `tengu_summarize_tool_results` | `false` | 246725 | Enables summarization of tool call results before sending to the model. |
| `tengu_compact_cache_prefix` | `false` | 296434, 296690 | Enables cache prefix optimization for compaction. |
| `tengu_compact_streaming_retry` | `false` | 296741 | Enables streaming retry logic during compaction. |
| `tengu_cache_plum_violet` | `false` | 294186 | Controls micro-compaction behavior (alongside `DISABLE_MICROCOMPACT` env var). |
| `tengu_prompt_cache_1h_config` | `{}` | 521214 | Config object with `allowlist` for 1-hour prompt cache eligibility. |
| `tengu_disable_streaming_to_non_streaming_fallback` | `false` | 521999 | Disables fallback from streaming to non-streaming API calls. |
| `tengu_cork_m4q` | `false` | 522600 | Unknown model/API behavior flag. |
| `tengu_effort_level` | N/A | (via env var) | Effort level override (accessed via `CLAUDE_CODE_EFFORT_LEVEL`). |

### Tool System

| Flag | Default | Line(s) | Description |
|------|---------|---------|-------------|
| `tengu_coral_fern` | `false` | 244536, 244643, 244742 | Enables an alternative tool configuration/loading mode. |
| `tengu_mulberry_fog` | `false` | 244762, 287669 | Changes memory/tool loading strategy. |
| `tengu_coral_whistle` | `true`/`false` | 247260, 247302 | Controls deferred tool execution behavior. Default varies by call site. |
| `tengu_tst_names_in_messages` | `false` | 247309 | Includes tool/step names in messages. |
| `tengu_kv7_prompt_sort` | `false` | 247324 | Controls prompt sorting order. |
| `tengu_mcp_tool_search` | `true` | 294972 | Enables MCP tool search capability. When false, falls back to "standard" mode. |
| `tengu_tool_search_unsupported_models` | `null` | 294978 | Config listing models that don't support tool search. |
| `tengu_tst_kx7` | `false` | 295076 | Unknown tool system configuration. |
| `tengu_tool_input_aliasing` | `false` | 452354 | Enables input parameter aliasing for tools. |
| `tengu_mcp_elicitation` | `false` | 277259 | Enables MCP elicitation (interactive prompts from MCP tools). |
| `tengu_fgts` | `false` | 520835 | Enables fine-grained tool streaming. |
| `tengu_pebble_leaf_prune` | `false` | 517151 | Enables pruning of conversation data during loading. |
| `tengu_amber_prism` | `false` | 518608 | Appends additional context to tool results for supported models. |
| `tengu_scratch` | variant | 537396 | Variant flag for scratch/temp files feature. Checked via `Jw()`. |

### UI / UX

| Flag | Default | Line(s) | Description |
|------|---------|---------|-------------|
| `tengu_marble_lantern_disabled` | `false` | 337424, 337430 | When true, disables the "marble lantern" feature (likely prompt caching visual indicator). |
| `tengu_marble_sandcastle` | `true` | 534726 | Controls fast mode model selection behavior. |
| `tengu_penguins_off` | `null` | 534728 | Config for disabling certain model selections. |
| `tengu_chomp_inflection` | `true` | 412034, 461275 | Controls prompt suggestion and CLI inflection behavior. |
| `tengu_keybinding_customization_release` | `false` | 271715 | Enables keybinding customization feature. |
| `tengu_permission_explainer` | `false` | 568514 | Enables permission explanation UI when tools request permissions. |
| `tengu_destructive_command_warning` | `false` | 569544 | Enables warnings for destructive commands. |
| `tengu_crystal_beam` | `null` | 453807 | Unknown UI configuration. |
| `tengu_immediate_model_command` | `false` | 498027 | Enables immediate model command execution. |
| `tengu_streaming_text` | `false` | 594230 | Enables streaming text display (alongside env var). |
| `tengu_streaming_tool_execution2` | variant | 453763 | Variant flag for streaming tool execution. Checked via `Jw()`. |
| `tengu_pr_status_cli` | `false` | 461457, 580794 | Enables PR status footer in CLI output. |
| `tengu_plum_vx3` | `false` | 446843 | Unknown UI flag. |

### Background / Auto Features

| Flag | Default | Line(s) | Description |
|------|---------|---------|-------------|
| `tengu_auto_background_agents` | `false` | 420200 | Enables automatic spawning of background agents. |
| `tengu_quartz_lantern` | `false` | 427871, 428380 | Enables quartz lantern feature for remote diff operations. |
| `tengu_amber_quartz` | `false` | 449789 | Unknown auto-feature flag. |
| `tengu_chrome_auto_enable` | `false` | 507424 | Auto-enables Chrome integration when conditions are met. |
| `tengu_moth_copse` | `false` | 290456 | Unknown background feature. |

### IDE / Extension

| Flag | Default | Line(s) | Description |
|------|---------|---------|-------------|
| `tengu_quiet_fern` | `false` | 418524 | Passed to tmux session config. |
| `tengu_slate_ridge` | `false` | 418525 | Passed to tmux session config. |
| `tengu_slate_nexus` | `false` | 556177 | Enables a feature (name suggests a networking/connection feature). |
| `tengu_vscode_review_upsell` | variant | 418522 | VS Code review upsell configuration. Checked via `Jw()`. |
| `tengu_vscode_onboarding` | variant | 418523 | VS Code onboarding configuration. Checked via `Jw()`. |
| `tengu_thinkback` | variant | 496444, 496498 | Thinking-back feature for IDE. Checked via `Jw()`. |
| `tengu_disable_bypass_permissions_mode` | variant | 518000, 518088, 518133 | Disables bypass permissions mode. Checked via `Jw()`. |

### Version / Rollout

| Flag | Default | Line(s) | Description |
|------|---------|---------|-------------|
| `tengu_pid_based_version_locking` | `false` | 393546 | Enables PID-based version locking for update management. |
| `tengu_plan_mode_interview_phase` | `false` | 448855 | Controls plan mode interview phase behavior. |
| `tengu_claudeai_mcp_connectors` | N/A | 277964 | Event name constant for Claude AI MCP connector telemetry. |

---

## Policy Flags

Policy flags are checked via `ZH(name)`. They are organization-level settings fetched from the server.

| Policy | Line(s) | Description |
|--------|---------|-------------|
| `allow_remote_sessions` | 419614, 419807, 509562, 509564, 515139, 561749, 561751, 565312, 599377, 600432 | **Primary gate for all remote features.** Controls whether remote control, teleport, bridge REPL, and remote-env configuration are enabled. Checked at every remote entry point. When disabled, remote sessions are blocked with "disabled by your organization's policy" error. |
| `allow_product_feedback` | 455842, 588750 | Controls whether the product feedback/survey feature is available. |

---

## API Endpoints

### Sessions API

| Method | Path | Line(s) | Description |
|--------|------|---------|-------------|
| GET | `/v1/sessions` | 196820 | List all code sessions |
| POST | `/v1/sessions` | 419875, 487409 | Create a new remote session |
| GET | `/v1/sessions/{id}` | 196941 | Get session details |
| GET | `/v1/sessions/{id}/events` | 196899, 419778, 540582 | Get session events |
| POST | `/v1/sessions/{id}/events` | 540582 | Send events to a session (permission responses, etc.) |
| POST | `/v1/sessions/{id}/archive` | 540571 | Archive a session |
| WS | `/v1/sessions/ws/{id}/subscribe` | 546713 | WebSocket subscription for session events |

### Session Ingress

| Method | Path | Line(s) | Description |
|--------|------|---------|-------------|
| GET | `/v1/session_ingress/session/{id}` | 197128 | Fetch session logs from ingress endpoint |

### Environment Providers

| Method | Path | Line(s) | Description |
|--------|------|---------|-------------|
| GET | `/v1/environment_providers` | 419294 | List available remote environment providers |

### Messages / Core API

| Method | Path | Line(s) | Description |
|--------|------|---------|-------------|
| POST | `/v1/messages` | 157166 | Create a message (main API) |
| POST | `/v1/messages?beta=true` | 156275 | Create a message (beta API) |
| POST | `/v1/messages/count_tokens` | 157185 | Count tokens |
| POST | `/v1/messages/count_tokens?beta=true` | 156316 | Count tokens (beta) |
| POST | `/v1/messages/batches` | 157104 | Create message batch |
| GET | `/v1/messages/batches` | 157110 | List message batches |

### Files API

| Various | `/v1/files` | 154875, 154927 | File upload/management |

### Models

| GET | `/v1/models` | 157228 | List available models |
| GET | `/v1/models?beta=true` | 154971 | List models (beta) |

### MCP Proxy

| Various | `/v1/mcp/{server_id}` | 42570 | Production MCP proxy path |
| Various | `/v1/toolbox/shttp/mcp/{server_id}` | 42588 | Local/dev MCP proxy path |
| GET | `/v1/mcp_servers?limit=1000` | 278009 | List MCP servers for account |

### Skills

| Various | `/v1/skills?beta=true` | 156422, 156454 | Skills API (beta) |

### OAuth / Auth

| POST | `/v1/oauth/token` | 42558 | OAuth token exchange |
| POST | `/v1/token` | 109015 | Token endpoint |
| GET | `/api/oauth/profile` | 196422 | Get OAuth user profile |
| GET | `/api/oauth/claude_cli/client_data` | 240664 | Get CLI client data |
| GET | `/api/oauth/account/settings` | 348430 | Get account settings |
| POST | `/api/oauth/account/grove_notice_viewed` | 348446 | Mark grove notice as viewed |
| POST | `/api/oauth/account/settings` | 348461 | Update account settings |
| GET | `/api/oauth/organizations/{id}/admin_requests` | 395994 | Get admin requests |
| GET | `/api/oauth/organizations/{id}/admin_requests/me` | 396000 | Get own admin requests |
| GET | `/api/oauth/organizations/{id}/admin_requests/eligibility` | 396007 | Check admin request eligibility |

### Claude Code Settings / Profile

| GET | `/api/claude_code/settings` | 350383 | Get Claude Code org settings |
| GET | `/api/claude_code/policy_limits` | 350692 | Get policy limits |
| GET | `/api/claude_cli_profile` | 196409 | Get CLI profile (legacy) |
| GET | `/api/organization/claude_code_first_token_date` | 395024 | Get first token date |
| GET | `/api/claude_code_grove` | 348527 | Get grove configuration |

### CCR Worker

| POST | `{sessionBaseUrl}/worker/events/stream` | 559382 | CCR v2 worker event stream (SSE) |

### Voice

| WS | `/api/ws/speech_to_text/voice_stream` | 515348 | Voice stream WebSocket path |

### Batch

| POST | `/v1/batch` | 182303 | Batch API endpoint |

---

## WebSocket Endpoints

| URL | Line(s) | Description |
|-----|---------|-------------|
| `wss://bridge.claudeusercontent.com` | 539925 | **Production bridge WebSocket** for remote control sessions |
| `wss://bridge-staging.claudeusercontent.com` | 539924 | **Staging bridge WebSocket** (when `USE_STAGING_OAUTH=1`) |
| `ws://localhost:8765` | 539922 | **Local bridge WebSocket** (when `USE_LOCAL_OAUTH=1` or `LOCAL_BRIDGE=1`) |
| `wss://{BASE_API_URL}/v1/sessions/ws/{id}/subscribe` | 546713 | **Session subscription WebSocket** (derived from BASE_API_URL) |
| `wss://{VOICE_STREAM_BASE_URL}/api/ws/speech_to_text/voice_stream` | 515175-515177, 515348 | **Voice stream WebSocket** (derived from Claude AI URL or `VOICE_STREAM_BASE_URL`) |

---

## Beta Headers

Beta headers are sent via the `anthropic-beta` HTTP header. Multiple betas are comma-joined.

### Beta Header Constants

| Variable | Value | Line(s) | Description |
|----------|-------|---------|-------------|
| `BZ` | `"oauth-2025-04-20"` | 42536 | OAuth beta. Used in all authenticated requests (settings, sessions, profile). |
| `mfq` | `"environments-2025-11-01"` | 540672 | Environments/bridge beta. Used in all bridge API calls. |
| `UPz` | `"files-api-2025-04-14"` | 544753 | Files API beta. Used in file upload/download operations. |
| `Q6Y` | `"mcp-servers-2025-12-04"` | 277966 | MCP servers beta. Used when fetching/managing MCP server configs. |
| `kA1` | `"claude-code-20250219"` | 69247 | Core Claude Code beta. Added to all non-haiku API requests. |
| `TbA` | `"interleaved-thinking-2025-05-14"` | 69248, 69264 | Interleaved thinking beta. Added when model supports it and not disabled. |
| `Do` | `"context-1m-2025-08-07"` | 69249, 69265 | 1M context window beta. Added for models that support extended context. |
| `EA1` | `"context-management-2025-06-27"` | 69250 | API-side context management beta. Gated by `tengu_marble_anvil`. |
| `Xo` | `"structured-outputs-2025-12-15"` | 69251 | Structured outputs beta. Gated by `tengu_tool_pear`. |
| `yn1` | `"web-search-2025-03-05"` | 69252 | Web search beta. Added for Vertex and Foundry providers. |
| `LA1` | `"tool-examples-2025-10-29"` | 69253 | Tool examples beta. Gated by `tengu_scarf_coffee`. |
| `NbA` | `"advanced-tool-use-2025-11-20"` | 69254 | Advanced tool use beta. Default for first-party. |
| `VbA` | `"tool-search-tool-2025-10-19"` | 69255, 69266 | Tool search beta. Used for Vertex/Bedrock. |
| `Rn1` | `"effort-2025-11-24"` | 69256 | Effort level beta. |
| `vbA` | `"adaptive-thinking-2026-01-28"` | 69257 | Adaptive thinking beta. |
| `RR6` | `"prompt-caching-scope-2026-01-05"` | 69258 | Prompt caching scope beta. Added for first-party/foundry. |
| `kbA` | `"fast-mode-2026-02-01"` | 69259 | Fast mode beta. |
| N/A | `"ccr-byoc-2025-07-29"` | 196824, 196875, 196902, 196944, 419782, 419878, 487406, 487461, 487501 | CCR BYOC (Bring Your Own Compute) beta. Used in all sessions API calls. |
| N/A | `"token-counting-2024-11-01"` | 156323 | Token counting beta. |
| N/A | `"skills-2025-10-02"` | 156355-156468 | Skills API beta. |

### Dynamic Beta Assembly

Betas are assembled per-request at line 69454-69478 based on:
1. Model capabilities (haiku gets fewer betas)
2. Provider type (first-party, vertex, bedrock, foundry)
3. Feature flags (`tengu_marble_anvil`, `tengu_tool_pear`, `tengu_scarf_coffee`)
4. Environment variables (`DISABLE_INTERLEAVED_THINKING`, `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`)
5. User-specified `ANTHROPIC_BETAS` (appended last)

---

## OAuth Configuration Constants

### Production

| Key | Value |
|-----|-------|
| `BASE_API_URL` | `https://api.anthropic.com` |
| `CONSOLE_AUTHORIZE_URL` | `https://platform.claude.com/oauth/authorize` |
| `CLAUDE_AI_AUTHORIZE_URL` | `https://claude.ai/oauth/authorize` |
| `TOKEN_URL` | `https://platform.claude.com/v1/oauth/token` |
| `CLIENT_ID` | `9d1c250a-e61b-44d9-88ed-5944d1962f5e` |
| `MCP_PROXY_URL` | `https://mcp-proxy.anthropic.com` |
| `MCP_PROXY_PATH` | `/v1/mcp/{server_id}` |

### Local Development (USE_LOCAL_OAUTH=1)

| Key | Value |
|-----|-------|
| `BASE_API_URL` | `http://localhost:3000` |
| `CONSOLE_AUTHORIZE_URL` | `http://localhost:3000/oauth/authorize` |
| `CLAUDE_AI_AUTHORIZE_URL` | `http://localhost:4000/oauth/authorize` |
| `TOKEN_URL` | `http://localhost:3000/v1/oauth/token` |
| `CLIENT_ID` | `22422756-60c9-4084-8eb7-27705fd5cf9a` |
| `MCP_PROXY_URL` | `http://localhost:8205` |
| `MCP_PROXY_PATH` | `/v1/toolbox/shttp/mcp/{server_id}` |

---

## Managed Environment Allowlist

These env vars are in the "settings-manageable" allowlist (line 349728-349777), meaning they can be set by organization admins:

```
ANTHROPIC_CUSTOM_HEADERS
ANTHROPIC_DEFAULT_HAIKU_MODEL
ANTHROPIC_DEFAULT_OPUS_MODEL
ANTHROPIC_DEFAULT_SONNET_MODEL
ANTHROPIC_FOUNDRY_API_KEY
ANTHROPIC_MODEL
ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION
ANTHROPIC_SMALL_FAST_MODEL
AWS_DEFAULT_REGION
AWS_PROFILE
AWS_REGION
BASH_DEFAULT_TIMEOUT_MS
BASH_MAX_OUTPUT_LENGTH
BASH_MAX_TIMEOUT_MS
CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR
CLAUDE_CODE_API_KEY_HELPER_TTL_MS
CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
CLAUDE_CODE_DISABLE_TERMINAL_TITLE
CLAUDE_CODE_ENABLE_TELEMETRY
CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS
CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL
CLAUDE_CODE_MAX_OUTPUT_TOKENS
CLAUDE_CODE_SKIP_BEDROCK_AUTH
CLAUDE_CODE_SKIP_FOUNDRY_AUTH
CLAUDE_CODE_SKIP_VERTEX_AUTH
CLAUDE_CODE_SUBAGENT_MODEL
CLAUDE_CODE_USE_BEDROCK
CLAUDE_CODE_USE_FOUNDRY
CLAUDE_CODE_USE_VERTEX
DISABLE_AUTOUPDATER
DISABLE_BUG_COMMAND
DISABLE_COST_WARNINGS
DISABLE_ERROR_REPORTING
DISABLE_FEEDBACK_COMMAND
DISABLE_TELEMETRY
ENABLE_TOOL_SEARCH
MAX_MCP_OUTPUT_TOKENS
MAX_THINKING_TOKENS
MCP_TIMEOUT
MCP_TOOL_TIMEOUT
OTEL_EXPORTER_OTLP_HEADERS
OTEL_EXPORTER_OTLP_LOGS_HEADERS
OTEL_EXPORTER_OTLP_LOGS_PROTOCOL
OTEL_EXPORTER_OTLP_METRICS_CLIENT_CERTIFICATE
OTEL_EXPORTER_OTLP_METRICS_CLIENT_KEY
OTEL_EXPORTER_OTLP_METRICS_HEADERS
OTEL_EXPORTER_OTLP_METRICS_PROTOCOL
OTEL_EXPORTER_OTLP_PROTOCOL
```

---

## Propagated Env Vars (to child processes)

These env vars are explicitly propagated when spawning teammate/child processes (line 415791-415797):

```
CLAUDE_CODE_USE_BEDROCK
CLAUDE_CODE_USE_VERTEX
CLAUDE_CODE_USE_FOUNDRY
ANTHROPIC_BASE_URL
CLAUDE_CONFIG_DIR
```

## Bridge-Spawned Child Process Environment

When the bridge spawns a child session (line 540810-540816):

```
CLAUDE_CODE_OAUTH_TOKEN=undefined          # cleared
CLAUDE_CODE_ENVIRONMENT_KIND="bridge"
CLAUDE_CODE_FORCE_SANDBOX="1"              # if sandbox enabled
CLAUDE_CODE_SESSION_ACCESS_TOKEN={token}
CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2="1"
```
