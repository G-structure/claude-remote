/**
 * Session Bridge — Claude Code Remote Control
 *
 * Deobfuscated from cli.js (v2.1.63, build 2026-02-28T02:42:20Z).
 *
 * This module implements the "Remote Control" feature that lets a user control
 * a local Claude Code CLI instance from claude.ai/code.  The flow is:
 *
 *   1. Register a *bridge environment* with the Anthropic API.
 *   2. Poll `/v1/environments/:id/work/poll` in a tight loop.
 *   3. When a "session" work item arrives, spawn a local `claude --print`
 *      child process connected to the cloud via a WebSocket ingress URL.
 *   4. Keep the session alive (token refresh, activity tracking, timeout).
 *   5. On shutdown, archive sessions & deregister the environment.
 *
 * Key types referenced but defined elsewhere:
 *   - `axios`            — HTTP client (`g8` in the original)
 *   - `JSON.parse`       — aliased as `_8` in the bundle
 *   - `JSON.stringify`   — aliased as `p6` in the bundle
 *   - `log()`            — debug logger (`y` in the original)
 *   - `telemetry()`      — event emitter (`n` in the original)
 *   - `logEvent()`       — structured log writer (`w8` in the original)
 *   - `reportError()`    — error reporter (`$6` in the original)
 *   - `qrcode.toString`  — QR code library (`RC` in the original)
 */

import { spawn as spawnProcess } from "child_process";
import { createInterface as createReadlineInterface } from "readline";
import { createWriteStream } from "fs";
import { tmpdir } from "os";
import { join as pathJoin, dirname, basename, resolve as pathResolve, hostname } from "path";
import { randomUUID } from "crypto";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Anthropic API beta header for the environments feature. */
const ENVIRONMENTS_BETA_HEADER = "environments-2025-11-01";

/** Regex for validating IDs (environment, session, work). Only alphanumeric, dash, underscore. */
const SAFE_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;

/** Maximum bridge runtime in ms (24 hours). */
const MAX_RUNTIME_MS = 86_400_000;

/** Default per-session timeout in ms (24 hours). */
const DEFAULT_SESSION_TIMEOUT_MS = 86_400_000;

/** How often (ms) to refresh the status line while a session is active. */
const STATUS_REFRESH_INTERVAL_MS = 1000;

/** Maximum number of activity entries retained per session. */
const MAX_ACTIVITY_ENTRIES = 10;

/** Maximum number of stderr lines retained per session. */
const MAX_STDERR_LINES = 10;

/** Maximum characters in a debug log line before truncation. */
const MAX_LOG_LINE_CHARS = 2000;

/** Minimum length of a secret field value before it gets partially redacted. */
const REDACT_MIN_LENGTH = 16;

/** Default poll interval if no feature flag is set (ms). */
const DEFAULT_POLL_INTERVAL_MS = 1000;

/** Max poll interval (ms) — 5 minutes. */
const MAX_POLL_INTERVAL_MS = 300_000;

/** Wait time when at session capacity (ms). */
const AT_CAPACITY_WAIT_MS = 30_000;

/** How long to wait after session ends before showing QR code hint (ms). */
const QR_HINT_TIMEOUT_MS = 30_000;

/** Auth-required message shown when no OAuth token is present. */
const AUTH_REQUIRED_MESSAGE =
  "Remote Control is only available with claude.ai subscriptions. " +
  "Please use `/login` to sign in with your claude.ai account.";

/**
 * Names of JSON fields whose values are considered secrets and should be
 * partially redacted in debug logs.
 */
const SECRET_FIELD_NAMES = [
  "session_ingress_token",
  "environment_secret",
  "access_token",
  "secret",
  "token",
];
const SECRET_FIELD_REGEX = new RegExp(
  `"(${SECRET_FIELD_NAMES.join("|")})"\\s*:\\s*"([^"]*)"`,
  "g",
);

/**
 * Friendly display names for tool types, used when summarising session
 * activity in the status bar.
 */
const TOOL_DISPLAY_NAMES = {
  Read: "Reading",
  Write: "Writing",
  Edit: "Editing",
  MultiEdit: "Editing",
  Bash: "Running",
  Glob: "Searching",
  Grep: "Searching",
  WebFetch: "Fetching",
  WebSearch: "Searching",
  Task: "Running task",
  FileReadTool: "Reading",
  FileWriteTool: "Writing",
  FileEditTool: "Editing",
  GlobTool: "Searching",
  GrepTool: "Searching",
  BashTool: "Running",
  NotebookEditTool: "Editing notebook",
  LSP: "LSP",
};

/** Network-level error codes that indicate a connectivity problem (transient). */
const CONNECTION_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);

/**
 * @typedef {Object} BackoffConfig
 * @property {number} connInitialMs      - First backoff after a connection error (2 s).
 * @property {number} connCapMs          - Max backoff for connection errors (2 min).
 * @property {number} connGiveUpMs       - Total wall-clock time before giving up on connection errors (10 min).
 * @property {number} generalInitialMs   - First backoff after a general (non-connection) error (500 ms).
 * @property {number} generalCapMs       - Max backoff for general errors (30 s).
 * @property {number} generalGiveUpMs    - Total wall-clock time before giving up on general errors (10 min).
 */

/** Default backoff / retry configuration. */
const DEFAULT_BACKOFF_CONFIG = {
  connInitialMs: 2_000,
  connCapMs: 120_000,
  connGiveUpMs: 600_000,
  generalInitialMs: 500,
  generalCapMs: 30_000,
  generalGiveUpMs: 600_000,
};

/** Token refresh scheduler constants. */
const TOKEN_REFRESH_BUFFER_MS = 300_000;       // 5 min before expiry
const TOKEN_FOLLOW_UP_REFRESH_MS = 1_800_000;  // re-check every 30 min
const TOKEN_MAX_REFRESH_FAILURES = 3;
const TOKEN_RETRY_DELAY_MS = 60_000;           // 1 min between retry on failure

/** QR code config for the terminal. */
const QR_CODE_OPTIONS = { type: "utf8", errorCorrectionLevel: "L", small: true };

// ---------------------------------------------------------------------------
// URL Builders
// ---------------------------------------------------------------------------

/**
 * Determine the base Claude AI web URL (production vs. staging).
 *
 * @param {string} [sessionId]       - Session ID (checked for "_staging_" substring).
 * @param {string} [ingressUrl]      - Ingress URL (checked for "staging" substring).
 * @returns {string} The base URL, e.g. "https://claude.ai".
 */
function getClaudeBaseUrl(sessionId, ingressUrl) {
  const isStaging =
    sessionId?.includes("_staging_") === true ||
    ingressUrl?.includes("staging") === true;
  return isStaging
    ? "https://claude-ai.staging.ant.dev"
    : "https://claude.ai";
}

/**
 * Build a URL for the bridge landing page (no active session yet).
 * Example: `https://claude.ai/code?bridge=<environmentId>`
 *
 * @param {string} environmentId
 * @param {string} [ingressUrl]
 * @returns {string}
 */
function buildBridgeUrl(environmentId, ingressUrl) {
  return `${getClaudeBaseUrl(undefined, ingressUrl)}/code?bridge=${environmentId}`;
}

/**
 * Build a URL for a specific session on the bridge.
 * Example: `https://claude.ai/code/<sessionId>?bridge=<environmentId>`
 *
 * @param {string} sessionId
 * @param {string} environmentId
 * @param {string} [ingressUrl]
 * @returns {string}
 */
function buildSessionUrl(sessionId, environmentId, ingressUrl) {
  return `${getClaudeBaseUrl(sessionId, ingressUrl)}/code/${sessionId}?bridge=${environmentId}`;
}

/**
 * Build the WebSocket ingress URL that the spawned session will connect to.
 *
 * Localhost URLs use `ws://` and v2 path; remote URLs use `wss://` and v1 path.
 *
 * @param {string} baseIngressUrl - e.g. "https://api.anthropic.com"
 * @param {string} sessionId
 * @returns {string} e.g. "wss://api.anthropic.com/v1/session_ingress/ws/<sessionId>"
 */
function buildSessionIngressUrl(baseIngressUrl, sessionId) {
  const isLocalhost =
    baseIngressUrl.includes("localhost") || baseIngressUrl.includes("127.0.0.1");
  const wsScheme = isLocalhost ? "ws" : "wss";
  const apiVersion = isLocalhost ? "v2" : "v1";
  const host = baseIngressUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return `${wsScheme}://${host}/${apiVersion}/session_ingress/ws/${sessionId}`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Validate that `value` contains only safe characters (alphanumeric, dash,
 * underscore).  Throws if the value is missing or contains unsafe chars.
 *
 * @param {string} value
 * @param {string} label - Human-readable label for the error message.
 * @returns {string} The validated value.
 */
function validateSafeId(value, label) {
  if (!value || !SAFE_ID_PATTERN.test(value)) {
    throw new Error(`Invalid ${label}: contains unsafe characters`);
  }
  return value;
}

/**
 * Sanitise a string for use as a filename component (replace non-safe chars
 * with underscores).
 *
 * @param {string} str
 * @returns {string}
 */
function sanitizeForFilename(str) {
  return str.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Format a duration in milliseconds as a compact human-readable string.
 * e.g. "5s", "3m 12s", "1h 30m 0s".
 *
 * @param {number} ms
 * @returns {string}
 */
function formatDuration(ms) {
  if (ms < 60_000) {
    if (ms === 0) return "0s";
    if (ms < 1) return `${(ms / 1000).toFixed(1)}s`;
    return `${Math.round(ms / 1000)}s`;
  }
  let days = Math.floor(ms / 86_400_000);
  let hours = Math.floor((ms % 86_400_000) / 3_600_000);
  let minutes = Math.floor((ms % 3_600_000) / 60_000);
  let seconds = Math.round((ms % 60_000) / 1000);
  if (seconds === 60) { seconds = 0; minutes++; }
  if (minutes === 60) { minutes = 0; hours++; }
  if (hours === 24) { hours = 0; days++; }
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

/**
 * Format a duration for the short "retrying in ..." messages.
 *
 * @param {number} ms
 * @returns {string} e.g. "2.0s" or "450ms"
 */
function formatRetryDelay(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

/**
 * Add +/- 25 % jitter to a backoff value.
 *
 * @param {number} baseMs
 * @returns {number}
 */
function addJitter(baseMs) {
  return Math.max(0, baseMs + baseMs * 0.25 * (2 * Math.random() - 1));
}

/**
 * Cancellable sleep that resolves immediately if the signal is already aborted.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    if (!signal) {
      setTimeout(resolve, ms);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Redact secret field values in a JSON string for safe logging.
 * Fields shorter than REDACT_MIN_LENGTH are fully redacted;
 * longer ones keep the first 8 and last 4 characters.
 *
 * @param {string} jsonString
 * @returns {string}
 */
function redactSecrets(jsonString) {
  return jsonString.replace(SECRET_FIELD_REGEX, (_match, key, value) => {
    if (value.length < REDACT_MIN_LENGTH) return `"${key}":"[REDACTED]"`;
    const truncated = `${value.slice(0, 8)}...${value.slice(-4)}`;
    return `"${key}":"${truncated}"`;
  });
}

/**
 * Truncate a log line, escaping newlines and capping at MAX_LOG_LINE_CHARS.
 *
 * @param {string} line
 * @returns {string}
 */
function truncateLogLine(line) {
  const escaped = line.replace(/\n/g, "\\n");
  if (escaped.length <= MAX_LOG_LINE_CHARS) return escaped;
  return escaped.slice(0, MAX_LOG_LINE_CHARS) + `... (${escaped.length} chars)`;
}

/**
 * Safely stringify and redact a value for debug logging.
 *
 * @param {*} value
 * @returns {string}
 */
function safeStringify(value) {
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  const redacted = redactSecrets(raw);
  if (redacted.length <= MAX_LOG_LINE_CHARS) return redacted;
  return redacted.slice(0, MAX_LOG_LINE_CHARS) + `... (${redacted.length} chars)`;
}

/**
 * Extract a human-readable error message from an axios-style error.
 * Tries the response body's `.message` or `.error.message` field.
 *
 * @param {*} error
 * @returns {string}
 */
function extractErrorMessage(error) {
  const base = error instanceof Error ? error.message : String(error);
  if (error && typeof error === "object" && "response" in error) {
    const response = error.response;
    if (response?.data && typeof response.data === "object") {
      const data = response.data;
      const detail =
        typeof data.message === "string"
          ? data.message
          : typeof data.error === "object" &&
              data.error &&
              "message" in data.error &&
              typeof data.error.message === "string"
            ? data.error.message
            : undefined;
      if (detail) return `${base}: ${detail}`;
    }
  }
  return base;
}

/**
 * Determine whether an error looks like a connection-level failure.
 *
 * @param {*} error
 * @returns {boolean}
 */
function isConnectionError(error) {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    CONNECTION_ERROR_CODES.has(error.code)
  ) {
    return true;
  }
  return false;
}

/**
 * Determine whether an error is a server-side (5xx) response error.
 *
 * @param {*} error
 * @returns {boolean}
 */
function isServerError(error) {
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code === "ERR_BAD_RESPONSE"
  );
}

/**
 * Compute the "sleep detection" threshold from the backoff config.
 * If the gap between two consecutive poll iterations is larger than this,
 * the machine probably went to sleep (e.g. laptop lid closed), and error
 * budgets should be reset.
 *
 * @param {BackoffConfig} config
 * @returns {number} milliseconds
 */
function getSleepDetectionThreshold(config) {
  return config.connCapMs * 2;
}

/**
 * Format current time as HH:MM:SS for log prefixes.
 * @returns {string}
 */
function formatTimestamp() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

// ---------------------------------------------------------------------------
// BridgeFatalError
// ---------------------------------------------------------------------------

/**
 * Thrown when the bridge encounters an unrecoverable API error (401, 403, 404,
 * 410). The `status` and `errorType` fields are used to decide whether the
 * bridge should display a "session expired" message or a generic error.
 */
class BridgeFatalError extends Error {
  /** @type {number} HTTP status code */
  status;
  /** @type {string|undefined} Anthropic error type string */
  errorType;

  /**
   * @param {string} message
   * @param {number} status
   * @param {string} [errorType]
   */
  constructor(message, status, errorType) {
    super(message);
    this.name = "BridgeFatalError";
    this.status = status;
    this.errorType = errorType;
  }
}

/**
 * Check if an error type string indicates the session/environment has expired
 * (used to show a friendlier message instead of a raw error).
 *
 * @param {string|undefined} errorType
 * @returns {boolean}
 */
function isExpiredError(errorType) {
  if (!errorType) return false;
  return errorType.includes("expired") || errorType.includes("lifetime");
}

// ---------------------------------------------------------------------------
// API Response Helpers
// ---------------------------------------------------------------------------

/**
 * Extract the `.error.type` string from an API error response body.
 *
 * @param {*} responseData
 * @returns {string|undefined}
 */
function extractErrorType(responseData) {
  if (responseData && typeof responseData === "object") {
    if (
      "error" in responseData &&
      responseData.error &&
      typeof responseData.error === "object" &&
      "type" in responseData.error &&
      typeof responseData.error.type === "string"
    ) {
      return responseData.error.type;
    }
  }
  return undefined;
}

/**
 * Extract a human-readable message from an API error response body.
 * Checks both `data.message` and `data.error.message`.
 *
 * @param {*} responseData
 * @returns {string|undefined}
 */
function extractResponseMessage(responseData) {
  if (responseData && typeof responseData === "object") {
    if ("message" in responseData && typeof responseData.message === "string") {
      return responseData.message;
    }
    if (
      "error" in responseData &&
      responseData.error &&
      typeof responseData.error === "object" &&
      "message" in responseData.error &&
      typeof responseData.error.message === "string"
    ) {
      return responseData.error.message;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// handleApiStatus — centralised HTTP status error handler
// ---------------------------------------------------------------------------

/**
 * Throw a {@link BridgeFatalError} for non-200 API responses.
 * Status 200 is a no-op (returns silently).
 *
 * @param {number} status        - HTTP status code.
 * @param {*}      responseData  - The parsed response body.
 * @param {string} operationName - Human label like "Registration", "Poll", etc.
 * @throws {BridgeFatalError|Error}
 */
function handleApiStatus(status, responseData, operationName) {
  if (status === 200) return;

  const message = extractResponseMessage(responseData);
  const errorType = extractErrorType(responseData);

  switch (status) {
    case 401:
      throw new BridgeFatalError(
        `${operationName}: Authentication failed (401)${message ? `: ${message}` : ""}. ${AUTH_REQUIRED_MESSAGE}`,
        401,
        errorType,
      );
    case 403:
      throw new BridgeFatalError(
        isExpiredError(errorType)
          ? "Remote Control session has expired. Please restart with `claude remote-control` or /remote-control."
          : `${operationName}: Access denied (403)${message ? `: ${message}` : ""}. Check your organization permissions.`,
        403,
        errorType,
      );
    case 404:
      throw new BridgeFatalError(
        message ??
          `${operationName}: Not found (404). Remote Control may not be available for this organization.`,
        404,
        errorType,
      );
    case 410:
      throw new BridgeFatalError(
        message ??
          "Remote Control session has expired. Please restart with `claude remote-control` or /remote-control.",
        410,
        errorType ?? "environment_expired",
      );
    case 429:
      throw new Error(
        `${operationName}: Rate limited (429). Polling too frequently.`,
      );
    default:
      throw new Error(
        `${operationName}: Failed with status ${status}${message ? `: ${message}` : ""}`,
      );
  }
}

// ---------------------------------------------------------------------------
// Bridge Status Message (for the interactive TUI)
// ---------------------------------------------------------------------------

/**
 * Create a system message object indicating that Remote Control is active.
 * This is injected into the conversation message list so the model knows
 * it is being controlled remotely.
 *
 * @param {string} bridgeUrl - The URL to access the bridge (e.g. claude.ai/code?bridge=...).
 * @returns {Object} A system message object.
 */
function createBridgeStatusMessage(bridgeUrl) {
  return {
    type: "system",
    subtype: "bridge_status",
    content: `/remote-control is active. Code in CLI or at ${bridgeUrl}`,
    url: bridgeUrl,
    isMeta: false,
    timestamp: new Date().toISOString(),
    uuid: randomUUID(),
  };
}

/**
 * Status indicator for IDE / sidebar integration.
 *
 * @param {Object} params
 * @param {string} [params.error]
 * @param {boolean} [params.connected]
 * @param {boolean} [params.sessionActive]
 * @param {boolean} [params.reconnecting]
 * @returns {{ label: string, color: string }}
 */
function getBridgeStatusIndicator({ error, connected, sessionActive, reconnecting }) {
  if (error) return { label: "Remote Control failed", color: "error" };
  if (reconnecting) return { label: "Remote Control reconnecting", color: "warning" };
  if (sessionActive) return { label: "Remote Control active", color: "ide" };
  if (connected) return { label: "Remote Control active", color: "success" };
  return { label: "Remote Control connecting\u2026", color: "warning" };
}

// ---------------------------------------------------------------------------
// Work Secret Decoder
// ---------------------------------------------------------------------------

/**
 * Decode the base64url-encoded work secret attached to each work item.
 *
 * The secret is a JWT-like envelope:
 * ```json
 * {
 *   "version": 1,
 *   "session_ingress_token": "<bearer token for the session WebSocket>",
 *   "api_base_url": "https://api.anthropic.com"
 * }
 * ```
 *
 * @param {string} encodedSecret - Base64url-encoded JSON string.
 * @returns {{ version: number, session_ingress_token: string, api_base_url: string }}
 * @throws {Error} If the secret cannot be decoded or has an unsupported version.
 */
function decodeWorkSecret(encodedSecret) {
  const jsonString = Buffer.from(encodedSecret, "base64url").toString("utf-8");
  const parsed = JSON.parse(jsonString);

  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("version" in parsed) ||
    parsed.version !== 1
  ) {
    throw new Error(
      `Unsupported work secret version: ${
        parsed && typeof parsed === "object" && "version" in parsed
          ? parsed.version
          : "unknown"
      }`,
    );
  }

  if (
    typeof parsed.session_ingress_token !== "string" ||
    parsed.session_ingress_token.length === 0
  ) {
    throw new Error("Invalid work secret: missing or empty session_ingress_token");
  }

  if (typeof parsed.api_base_url !== "string") {
    throw new Error("Invalid work secret: missing api_base_url");
  }

  return parsed;
}

// ---------------------------------------------------------------------------
// JWT Expiry Decoder (for token refresh scheduling)
// ---------------------------------------------------------------------------

/**
 * Decode the expiry timestamp from a session ingress token (JWT-like).
 * The token format is `sk-ant-si-<header>.<payload>.<signature>`.
 *
 * @param {string} token
 * @returns {number|null} Unix epoch seconds, or null if unparseable.
 */
function decodeTokenExpiry(token) {
  const parts = (token.startsWith("sk-ant-si-") ? token.slice(10) : token).split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (typeof payload.exp === "number") return payload.exp;
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Token Refresh Scheduler
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} TokenRefreshScheduler
 * @property {(sessionId: string, currentToken: string) => void} schedule
 *   Schedule a token refresh for the given session. Decodes the JWT expiry
 *   and sets a timer to refresh TOKEN_REFRESH_BUFFER_MS before it expires.
 * @property {(sessionId: string) => void} cancel
 *   Cancel any pending refresh for a session.
 * @property {() => void} cancelAll
 *   Cancel all pending refreshes (used during shutdown).
 */

/**
 * Create a token refresh scheduler that automatically refreshes session
 * ingress tokens before they expire, and pushes the new tokens to running
 * child processes.
 *
 * @param {Object} params
 * @param {() => Promise<string|null>} params.getAccessToken
 *   Async function that returns a fresh OAuth access token (or null on failure).
 * @param {(sessionId: string, newToken: string) => void} params.onRefresh
 *   Callback invoked with the new token so the bridge loop can forward it to
 *   the child process.
 * @param {string} params.label
 *   Label for debug log messages (e.g. "bridge").
 * @returns {TokenRefreshScheduler}
 */
function createTokenRefreshScheduler({ getAccessToken, onRefresh, label }) {
  /** @type {Map<string, ReturnType<typeof setTimeout>>} — sessionId -> timer */
  const timers = new Map();
  /** @type {Map<string, number>} — sessionId -> consecutive failure count */
  const failureCounts = new Map();
  /** @type {Map<string, number>} — sessionId -> generation counter (guards stale callbacks) */
  const generations = new Map();

  /**
   * Bump and return the generation counter for a session.
   * Used to prevent stale refresh callbacks from running after a cancel/re-schedule.
   */
  function bumpGeneration(sessionId) {
    const next = (generations.get(sessionId) ?? 0) + 1;
    generations.set(sessionId, next);
    return next;
  }

  /**
   * Schedule a token refresh based on the JWT expiry of `currentToken`.
   */
  function schedule(sessionId, currentToken) {
    const expiryEpochSec = decodeTokenExpiry(currentToken);
    if (!expiryEpochSec) {
      console.debug(
        `[${label}:token] Could not decode JWT expiry for sessionId=${sessionId}, ` +
          `token prefix=${currentToken.slice(0, 15)}..., keeping existing timer`,
      );
      return;
    }

    // Clear any existing timer for this session.
    const existingTimer = timers.get(sessionId);
    if (existingTimer) clearTimeout(existingTimer);

    const generation = bumpGeneration(sessionId);
    const expiryIso = new Date(expiryEpochSec * 1000).toISOString();
    const delayMs = expiryEpochSec * 1000 - Date.now() - TOKEN_REFRESH_BUFFER_MS;

    if (delayMs <= 0) {
      // Token is already expired or within the buffer — refresh immediately.
      console.debug(
        `[${label}:token] Token for sessionId=${sessionId} expires=${expiryIso} ` +
          `(past or within buffer), refreshing immediately`,
      );
      doRefresh(sessionId, generation);
      return;
    }

    console.debug(
      `[${label}:token] Scheduled token refresh for sessionId=${sessionId} ` +
        `in ${formatDuration(delayMs)} (expires=${expiryIso}, buffer=${TOKEN_REFRESH_BUFFER_MS / 1000}s)`,
    );

    const timer = setTimeout(() => {
      doRefresh(sessionId, generation);
    }, delayMs);
    timers.set(sessionId, timer);
  }

  /**
   * Perform the actual token refresh.
   *
   * @param {string} sessionId
   * @param {number} expectedGeneration — if the generation has changed since this
   *   callback was scheduled, bail out (the session was re-scheduled or cancelled).
   */
  async function doRefresh(sessionId, expectedGeneration) {
    let newToken;
    try {
      newToken = await getAccessToken();
    } catch (err) {
      console.debug(
        `[${label}:token] getAccessToken threw for sessionId=${sessionId}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Guard: if the generation has moved on, this callback is stale.
    if (generations.get(sessionId) !== expectedGeneration) {
      console.debug(
        `[${label}:token] doRefresh for sessionId=${sessionId} stale ` +
          `(gen ${expectedGeneration} vs ${generations.get(sessionId)}), skipping`,
      );
      return;
    }

    if (!newToken) {
      const failures = (failureCounts.get(sessionId) ?? 0) + 1;
      failureCounts.set(sessionId, failures);
      console.debug(
        `[${label}:token] No OAuth token available for refresh, sessionId=${sessionId} ` +
          `(failure ${failures}/${TOKEN_MAX_REFRESH_FAILURES})`,
      );
      if (failures < TOKEN_MAX_REFRESH_FAILURES) {
        const retryTimer = setTimeout(() => {
          doRefresh(sessionId, expectedGeneration);
        }, TOKEN_RETRY_DELAY_MS);
        timers.set(sessionId, retryTimer);
      }
      return;
    }

    // Success — deliver the token and schedule a follow-up.
    failureCounts.delete(sessionId);
    console.debug(
      `[${label}:token] Refreshing token for sessionId=${sessionId}: ` +
        `new token prefix=${newToken.slice(0, 15)}...`,
    );
    onRefresh(sessionId, newToken);

    const followUpTimer = setTimeout(() => {
      doRefresh(sessionId, expectedGeneration);
    }, TOKEN_FOLLOW_UP_REFRESH_MS);
    timers.set(sessionId, followUpTimer);
    console.debug(
      `[${label}:token] Scheduled follow-up refresh for sessionId=${sessionId} ` +
        `in ${formatDuration(TOKEN_FOLLOW_UP_REFRESH_MS)}`,
    );
  }

  /**
   * Cancel a pending refresh for one session.
   */
  function cancel(sessionId) {
    bumpGeneration(sessionId); // invalidate any in-flight callback
    const timer = timers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      timers.delete(sessionId);
    }
    failureCounts.delete(sessionId);
  }

  /**
   * Cancel all pending refreshes.
   */
  function cancelAll() {
    for (const sid of generations.keys()) bumpGeneration(sid);
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    failureCounts.clear();
  }

  return { schedule, cancel, cancelAll };
}

// ---------------------------------------------------------------------------
// Bridge API Client
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} BridgeApiClientConfig
 * @property {string}   baseUrl             - Anthropic API base URL.
 * @property {() => string|null} getAccessToken - Returns the current OAuth access token.
 * @property {string}   runnerVersion       - The CLI version string (e.g. "2.1.63").
 * @property {(msg: string) => void} onDebug - Debug log callback.
 */

/**
 * Create a Bridge API client — a thin wrapper around the Anthropic
 * `/v1/environments/*` REST endpoints.
 *
 * All methods handle 401 by attempting a single token refresh + retry.
 *
 * @param {BridgeApiClientConfig} config
 * @returns {Object} The client with methods: registerBridgeEnvironment,
 *   pollForWork, acknowledgeWork, stopWork, deregisterEnvironment,
 *   getSession, archiveSession, sendPermissionResponseEvent.
 */
function createBridgeApiClient(config) {
  function debug(msg) {
    config.onDebug?.(msg);
  }

  /** Consecutive empty poll counter — for throttled logging. */
  let consecutiveEmptyPolls = 0;
  /** Log every Nth empty poll to avoid flooding. */
  const emptyPollLogInterval = 100;

  /**
   * Build the standard Authorization + Content-Type headers.
   * @param {string} accessToken
   * @returns {Object}
   */
  function buildHeaders(accessToken) {
    return {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": ENVIRONMENTS_BETA_HEADER,
      "x-environment-runner-version": config.runnerVersion,
    };
  }

  /**
   * Get the current access token or throw.
   * @returns {string}
   */
  function requireAccessToken() {
    const token = config.getAccessToken();
    if (!token) throw new Error(AUTH_REQUIRED_MESSAGE);
    return token;
  }

  /**
   * Execute `requestFn(token)`, and if it returns 401, attempt a token
   * refresh and retry once.
   *
   * @param {(token: string) => Promise<AxiosResponse>} requestFn
   * @param {string} operationName
   * @returns {Promise<AxiosResponse>}
   */
  async function withTokenRefresh(requestFn, operationName) {
    const token = requireAccessToken();
    const response = await requestFn(token);
    if (response.status !== 401) return response;

    debug(`[bridge:api] ${operationName}: 401 received, attempting token refresh`);

    // `refreshOAuthTokenIfStale` is an external function (bound at init time)
    // that returns true if the token was successfully refreshed.
    const refreshed = await refreshOAuthTokenIfStale(token);
    if (refreshed) {
      debug(`[bridge:api] ${operationName}: Token refreshed, retrying request`);
      const newToken = requireAccessToken();
      const retryResponse = await requestFn(newToken);
      if (retryResponse.status !== 401) return retryResponse;
      debug(`[bridge:api] ${operationName}: Retry after refresh also got 401`);
    } else {
      debug(`[bridge:api] ${operationName}: Token refresh failed`);
    }

    return response;
  }

  return {
    /**
     * Register this machine as a bridge environment.
     *
     * POST /v1/environments/bridge
     *
     * @param {Object} params
     * @param {string} params.bridgeId     - Client-generated UUID for this bridge instance.
     * @param {string} params.machineName  - Hostname of the machine.
     * @param {string} params.dir          - Absolute working directory path.
     * @param {string} [params.branch]     - Current git branch.
     * @param {string} [params.gitRepoUrl] - Git remote URL.
     * @returns {Promise<{ environment_id: string, environment_secret: string }>}
     */
    async registerBridgeEnvironment(params) {
      debug(
        `[bridge:api] POST /v1/environments/bridge bridgeId=${params.bridgeId}`,
      );
      const response = await withTokenRefresh(
        (token) =>
          axios.post(
            `${config.baseUrl}/v1/environments/bridge`,
            {
              machine_name: params.machineName,
              directory: params.dir,
              branch: params.branch,
              git_repo_url: params.gitRepoUrl,
            },
            {
              headers: buildHeaders(token),
              timeout: 15_000,
              validateStatus: (s) => s < 500,
            },
          ),
        "Registration",
      );

      handleApiStatus(response.status, response.data, "Registration");
      debug(
        `[bridge:api] POST /v1/environments/bridge -> ${response.status} ` +
          `environment_id=${response.data.environment_id}`,
      );
      debug(`[bridge:api] >>> ${safeStringify({
        machine_name: params.machineName,
        directory: params.dir,
        branch: params.branch,
        git_repo_url: params.gitRepoUrl,
      })}`);
      debug(`[bridge:api] <<< ${safeStringify(response.data)}`);
      return response.data;
    },

    /**
     * Long-poll for new work items (sessions, healthchecks).
     *
     * GET /v1/environments/:environmentId/work/poll?ack=true
     *
     * Returns `null` if there is no pending work.
     *
     * @param {string} environmentId
     * @param {string} accessToken  - The environment secret (not the OAuth token).
     * @param {AbortSignal} signal
     * @returns {Promise<WorkItem|null>}
     */
    async pollForWork(environmentId, accessToken, signal) {
      validateSafeId(environmentId, "environmentId");

      const previousEmpty = consecutiveEmptyPolls;
      consecutiveEmptyPolls = 0;

      const response = await axios.get(
        `${config.baseUrl}/v1/environments/${environmentId}/work/poll`,
        {
          headers: buildHeaders(accessToken),
          params: { ack: true },
          timeout: 10_000,
          signal,
          validateStatus: (s) => s < 500,
        },
      );

      handleApiStatus(response.status, response.data, "Poll");

      if (!response.data) {
        consecutiveEmptyPolls = previousEmpty + 1;
        if (
          consecutiveEmptyPolls === 1 ||
          consecutiveEmptyPolls % emptyPollLogInterval === 0
        ) {
          debug(
            `[bridge:api] GET .../work/poll -> ${response.status} ` +
              `(no work, ${consecutiveEmptyPolls} consecutive empty polls)`,
          );
        }
        return null;
      }

      debug(
        `[bridge:api] GET .../work/poll -> ${response.status} ` +
          `workId=${response.data.id} type=${response.data.data?.type}` +
          `${response.data.data?.id ? ` sessionId=${response.data.data.id}` : ""}`,
      );
      debug(`[bridge:api] <<< ${safeStringify(response.data)}`);
      return response.data;
    },

    /**
     * Acknowledge receipt of a work item.
     *
     * POST /v1/environments/:environmentId/work/:workId/ack
     *
     * @param {string} environmentId
     * @param {string} workId
     * @param {string} accessToken
     */
    async acknowledgeWork(environmentId, workId, accessToken) {
      validateSafeId(environmentId, "environmentId");
      validateSafeId(workId, "workId");
      debug(`[bridge:api] POST .../work/${workId}/ack`);

      const response = await axios.post(
        `${config.baseUrl}/v1/environments/${environmentId}/work/${workId}/ack`,
        {},
        {
          headers: buildHeaders(accessToken),
          timeout: 10_000,
          validateStatus: (s) => s < 500,
        },
      );

      handleApiStatus(response.status, response.data, "Acknowledge");
      debug(`[bridge:api] POST .../work/${workId}/ack -> ${response.status}`);
    },

    /**
     * Signal that a work item should be stopped.
     *
     * POST /v1/environments/:environmentId/work/:workId/stop
     *
     * @param {string} environmentId
     * @param {string} workId
     * @param {boolean} force - If true, the server should forcefully terminate.
     */
    async stopWork(environmentId, workId, force) {
      validateSafeId(environmentId, "environmentId");
      validateSafeId(workId, "workId");
      debug(`[bridge:api] POST .../work/${workId}/stop force=${force}`);

      const response = await withTokenRefresh(
        (token) =>
          axios.post(
            `${config.baseUrl}/v1/environments/${environmentId}/work/${workId}/stop`,
            { force },
            {
              headers: buildHeaders(token),
              timeout: 10_000,
              validateStatus: (s) => s < 500,
            },
          ),
        "StopWork",
      );

      handleApiStatus(response.status, response.data, "StopWork");
      debug(`[bridge:api] POST .../work/${workId}/stop -> ${response.status}`);
    },

    /**
     * Deregister the bridge environment (called during shutdown).
     *
     * DELETE /v1/environments/bridge/:environmentId
     *
     * @param {string} environmentId
     */
    async deregisterEnvironment(environmentId) {
      validateSafeId(environmentId, "environmentId");
      debug(`[bridge:api] DELETE /v1/environments/bridge/${environmentId}`);

      const response = await withTokenRefresh(
        (token) =>
          axios.delete(
            `${config.baseUrl}/v1/environments/bridge/${environmentId}`,
            {
              headers: buildHeaders(token),
              timeout: 10_000,
              validateStatus: (s) => s < 500,
            },
          ),
        "Deregister",
      );

      handleApiStatus(response.status, response.data, "Deregister");
      debug(
        `[bridge:api] DELETE /v1/environments/bridge/${environmentId} -> ${response.status}`,
      );
    },

    /**
     * Get session metadata (e.g. title) from the API.
     *
     * GET /v1/sessions/:sessionId
     *
     * @param {string} sessionId
     * @returns {Promise<Object>}
     */
    async getSession(sessionId) {
      validateSafeId(sessionId, "sessionId");
      debug(`[bridge:api] GET /v1/sessions/${sessionId}`);

      const response = await withTokenRefresh(
        (token) =>
          axios.get(`${config.baseUrl}/v1/sessions/${sessionId}`, {
            headers: buildHeaders(token),
            timeout: 10_000,
            validateStatus: (s) => s < 500,
          }),
        "GetSession",
      );

      handleApiStatus(response.status, response.data, "GetSession");
      debug(`[bridge:api] GET /v1/sessions/${sessionId} -> ${response.status}`);
      return response.data;
    },

    /**
     * Archive a completed session.
     *
     * POST /v1/sessions/:sessionId/archive
     *
     * @param {string} sessionId
     */
    async archiveSession(sessionId) {
      validateSafeId(sessionId, "sessionId");
      debug(`[bridge:api] POST /v1/sessions/${sessionId}/archive`);

      const response = await withTokenRefresh(
        (token) =>
          axios.post(
            `${config.baseUrl}/v1/sessions/${sessionId}/archive`,
            {},
            {
              headers: buildHeaders(token),
              timeout: 10_000,
              validateStatus: (s) => s < 500,
            },
          ),
        "ArchiveSession",
      );

      // 409 = already archived — not an error.
      if (response.status === 409) {
        debug(
          `[bridge:api] POST /v1/sessions/${sessionId}/archive -> 409 (already archived)`,
        );
        return;
      }

      handleApiStatus(response.status, response.data, "ArchiveSession");
      debug(
        `[bridge:api] POST /v1/sessions/${sessionId}/archive -> ${response.status}`,
      );
    },

    /**
     * Send a permission response event to a session (e.g. tool approval).
     *
     * POST /v1/sessions/:sessionId/events
     *
     * @param {string} sessionId
     * @param {Object} event - The event payload (must have a `.type` field).
     * @param {string} accessToken
     */
    async sendPermissionResponseEvent(sessionId, event, accessToken) {
      validateSafeId(sessionId, "sessionId");
      debug(
        `[bridge:api] POST /v1/sessions/${sessionId}/events type=${event.type}`,
      );

      const response = await axios.post(
        `${config.baseUrl}/v1/sessions/${sessionId}/events`,
        { events: [event] },
        {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            "anthropic-version": "2023-06-01",
            "anthropic-beta": ENVIRONMENTS_BETA_HEADER,
          },
          timeout: 10_000,
          validateStatus: (s) => s < 500,
        },
      );

      handleApiStatus(response.status, response.data, "SendPermissionResponseEvent");
      debug(
        `[bridge:api] POST /v1/sessions/${sessionId}/events -> ${response.status}`,
      );
      debug(`[bridge:api] >>> ${safeStringify({ events: [event] })}`);
      debug(`[bridge:api] <<< ${safeStringify(response.data)}`);
    },
  };
}

// ---------------------------------------------------------------------------
// Activity Parser — translates child process stdout (stream-json) into
// activity summaries for the status bar
// ---------------------------------------------------------------------------

/**
 * Build a one-line summary of a tool invocation.
 *
 * @param {string} toolName
 * @param {Object} input
 * @returns {string} e.g. "Searching *.ts"
 */
function summarizeTool(toolName, input) {
  const displayName = TOOL_DISPLAY_NAMES[toolName] ?? toolName;
  const detail =
    input.file_path ??
    input.filePath ??
    input.pattern ??
    input.command?.slice(0, 60) ??
    input.url ??
    input.query ??
    "";
  return detail ? `${displayName} ${detail}` : displayName;
}

/**
 * Format a tool input object for debug logging (first 3 string fields, max 100 chars each).
 *
 * @param {Object} input
 * @returns {string}
 */
function formatToolInput(input) {
  const parts = [];
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") parts.push(`${key}="${value.slice(0, 100)}"`);
    if (parts.length >= 3) break;
  }
  return parts.join(" ");
}

/**
 * Parse a JSON line from the child process stdout and return zero or more
 * activity entries. Each entry has `{ type, summary, timestamp }`.
 *
 * @param {string} jsonLine   - A single line of stream-json output.
 * @param {string} sessionId  - For debug logging.
 * @param {(msg: string) => void} debug
 * @returns {Array<{ type: string, summary: string, timestamp: number }>}
 */
function parseActivityFromLine(jsonLine, sessionId, debug) {
  let parsed;
  try {
    parsed = JSON.parse(jsonLine);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];

  const activities = [];
  const now = Date.now();

  switch (parsed.type) {
    case "assistant": {
      const message = parsed.message;
      if (!message) break;
      const content = message.content;
      if (!Array.isArray(content)) break;

      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        if (block.type === "tool_use") {
          const name = block.name ?? "Tool";
          const input = block.input ?? {};
          const summary = summarizeTool(name, input);
          activities.push({ type: "tool_start", summary, timestamp: now });
          debug(
            `[bridge:activity] sessionId=${sessionId} tool_use name=${name} ${formatToolInput(input)}`,
          );
        } else if (block.type === "text") {
          const text = block.text ?? "";
          if (text.length > 0) {
            activities.push({ type: "text", summary: text.slice(0, 80), timestamp: now });
            debug(
              `[bridge:activity] sessionId=${sessionId} text "${text.slice(0, 100)}"`,
            );
          }
        }
      }
      break;
    }
    case "result": {
      const subtype = parsed.subtype;
      if (subtype === "success") {
        activities.push({ type: "result", summary: "Session completed", timestamp: now });
        debug(`[bridge:activity] sessionId=${sessionId} result subtype=success`);
      } else if (subtype) {
        const errorMsg = parsed.errors?.[0] ?? `Error: ${subtype}`;
        activities.push({ type: "error", summary: errorMsg, timestamp: now });
        debug(
          `[bridge:activity] sessionId=${sessionId} result subtype=${subtype} error="${errorMsg}"`,
        );
      } else {
        debug(`[bridge:activity] sessionId=${sessionId} result subtype=undefined`);
      }
      break;
    }
    default:
      break;
  }

  return activities;
}

// ---------------------------------------------------------------------------
// Session Spawner — spawns `claude --print` child processes
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} SpawnedSession
 * @property {string}  sessionId
 * @property {Promise<"completed"|"failed"|"interrupted">} done
 *   Resolves when the child process exits.
 * @property {Array<Object>} activities
 *   Circular buffer of the last MAX_ACTIVITY_ENTRIES activity entries.
 * @property {string}  accessToken
 *   The current session ingress token (updated on refresh).
 * @property {string[]} lastStderr
 *   Circular buffer of the last MAX_STDERR_LINES of stderr output.
 * @property {Object|null} currentActivity
 *   The most recent activity entry, or null.
 * @property {() => void} kill
 *   Send SIGTERM to the child process.
 * @property {() => void} forceKill
 *   Send SIGKILL to the child process.
 * @property {(data: string) => void} writeStdin
 *   Write data to the child's stdin.
 * @property {(newToken: string) => void} updateAccessToken
 *   Push a new access token to the child process via stdin.
 */

/**
 * Create a session spawner factory.
 *
 * The spawner uses `child_process.spawn` to run the CLI in `--print` mode
 * with `--sdk-url` pointing at the WebSocket ingress. Communication with the
 * child is via newline-delimited JSON on stdin/stdout.
 *
 * @param {Object} opts
 * @param {string}   opts.execPath         - Path to the `claude` executable.
 * @param {Object}   opts.env              - Environment variables to inherit.
 * @param {boolean}  opts.verbose          - Whether to pipe stderr to the parent terminal.
 * @param {boolean}  opts.sandbox          - Whether to enable sandboxing.
 * @param {string}   [opts.debugFile]      - Path for debug log output.
 * @param {string}   [opts.permissionMode] - Permission mode for the child session.
 * @param {(msg: string) => void} opts.onDebug
 * @param {(sessionId: string, activity: Object) => void} [opts.onActivity]
 * @param {(sessionId: string, request: Object, token: string) => void} [opts.onPermissionRequest]
 * @returns {{ spawn: (params: Object, cwd: string) => SpawnedSession }}
 */
function createSessionSpawner(opts) {
  return {
    /**
     * Spawn a new Claude session child process.
     *
     * @param {Object} params
     * @param {string} params.sessionId
     * @param {string} params.sdkUrl      - WebSocket ingress URL.
     * @param {string} params.accessToken - Initial session ingress bearer token.
     * @param {string} cwd                - Working directory for the child.
     * @returns {SpawnedSession}
     */
    spawn(params, cwd) {
      const safeSessionId = sanitizeForFilename(params.sessionId);

      // Determine debug log path for this session.
      let sessionDebugFile;
      if (opts.debugFile) {
        const dotIdx = opts.debugFile.lastIndexOf(".");
        if (dotIdx > 0) {
          sessionDebugFile = `${opts.debugFile.slice(0, dotIdx)}-${safeSessionId}${opts.debugFile.slice(dotIdx)}`;
        } else {
          sessionDebugFile = `${opts.debugFile}-${safeSessionId}`;
        }
      } else if (opts.verbose) {
        sessionDebugFile = pathJoin(tmpdir(), "claude", `bridge-session-${safeSessionId}.log`);
      }

      // Optional transcript log (JSONL of all stdout lines).
      let transcriptStream = null;
      let transcriptPath;
      if (opts.debugFile) {
        transcriptPath = pathJoin(
          dirname(opts.debugFile),
          `bridge-transcript-${safeSessionId}.jsonl`,
        );
        transcriptStream = createWriteStream(transcriptPath, { flags: "a" });
        transcriptStream.on("error", (err) => {
          opts.onDebug(`[bridge:session] Transcript write error: ${err.message}`);
          transcriptStream = null;
        });
        opts.onDebug(`[bridge:session] Transcript log: ${transcriptPath}`);
      }

      // Build child process arguments.
      const childArgs = [
        "--print",
        "--sdk-url",     params.sdkUrl,
        "--session-id",  params.sessionId,
        "--input-format",  "stream-json",
        "--output-format", "stream-json",
        "--replay-user-messages",
        ...(opts.verbose ? ["--verbose"] : []),
        ...(sessionDebugFile ? ["--debug-file", sessionDebugFile] : []),
        ...(opts.permissionMode ? ["--permission-mode", opts.permissionMode] : []),
      ];

      // Build child environment variables.
      const childEnv = {
        ...opts.env,
        CLAUDE_CODE_OAUTH_TOKEN: undefined,            // Clear — child uses session token instead.
        CLAUDE_CODE_ENVIRONMENT_KIND: "bridge",
        ...(opts.sandbox && { CLAUDE_CODE_FORCE_SANDBOX: "1" }),
        CLAUDE_CODE_SESSION_ACCESS_TOKEN: params.accessToken,
        CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2: "1",
      };

      opts.onDebug(
        `[bridge:session] Spawning sessionId=${params.sessionId} ` +
          `sdkUrl=${params.sdkUrl} accessToken=${params.accessToken ? "present" : "MISSING"}`,
      );
      opts.onDebug(`[bridge:session] Child args: ${childArgs.join(" ")}`);
      if (sessionDebugFile) {
        opts.onDebug(`[bridge:session] Debug log: ${sessionDebugFile}`);
      }

      // Spawn the child process.
      const child = spawnProcess(opts.execPath, childArgs, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: childEnv,
        windowsHide: true,
      });
      opts.onDebug(`[bridge:session] sessionId=${params.sessionId} pid=${child.pid}`);

      // ---- Track activities and stderr ----

      /** @type {Array<Object>} Circular buffer of activity entries. */
      const activities = [];
      /** @type {Object|null} Most recent activity. */
      let currentActivity = null;
      /** @type {string[]} Circular buffer of recent stderr lines. */
      const lastStderr = [];
      /** Whether SIGKILL has already been sent. */
      let forceKilled = false;

      // Read stderr line-by-line.
      if (child.stderr) {
        createReadlineInterface({ input: child.stderr }).on("line", (line) => {
          if (opts.verbose) {
            process.stderr.write(line + "\n");
          }
          if (lastStderr.length >= MAX_STDERR_LINES) lastStderr.shift();
          lastStderr.push(line);
        });
      }

      // Read stdout line-by-line (stream-json protocol).
      if (child.stdout) {
        createReadlineInterface({ input: child.stdout }).on("line", (line) => {
          if (transcriptStream) {
            transcriptStream.write(line + "\n");
          }

          opts.onDebug(
            `[bridge:ws] sessionId=${params.sessionId} <<< ${truncateLogLine(line)}`,
          );

          if (opts.verbose) {
            process.stderr.write(line + "\n");
          }

          // Parse activity entries.
          const newActivities = parseActivityFromLine(line, params.sessionId, opts.onDebug);
          for (const activity of newActivities) {
            if (activities.length >= MAX_ACTIVITY_ENTRIES) activities.shift();
            activities.push(activity);
            currentActivity = activity;
            opts.onActivity?.(params.sessionId, activity);
          }

          // Handle control requests (permission prompts, interrupts).
          let controlMsg;
          try {
            controlMsg = JSON.parse(line);
          } catch { /* not valid JSON — ignore */ }

          if (
            controlMsg &&
            typeof controlMsg === "object" &&
            controlMsg.type === "control_request"
          ) {
            const request = controlMsg.request;
            if (request?.subtype === "can_use_tool" && opts.onPermissionRequest) {
              opts.onPermissionRequest(
                params.sessionId,
                controlMsg,
                params.accessToken,
              );
            } else if (request?.subtype === "interrupt") {
              if (!child.killed) {
                opts.onDebug(
                  `[bridge:session] Interrupt received for sessionId=${params.sessionId}, ` +
                    `killing child pid=${child.pid}`,
                );
                if (process.platform === "win32") {
                  child.kill();
                } else {
                  child.kill("SIGTERM");
                }
              }
            }
          }
        });
      }

      // ---- Promise that resolves when child exits ----

      const done = new Promise((resolve) => {
        child.on("close", (exitCode, signal) => {
          if (transcriptStream) {
            transcriptStream.end();
            transcriptStream = null;
          }
          if (signal === "SIGTERM" || signal === "SIGINT") {
            opts.onDebug(
              `[bridge:session] sessionId=${params.sessionId} interrupted signal=${signal} pid=${child.pid}`,
            );
            resolve("interrupted");
          } else if (exitCode === 0) {
            opts.onDebug(
              `[bridge:session] sessionId=${params.sessionId} completed exit_code=0 pid=${child.pid}`,
            );
            resolve("completed");
          } else {
            opts.onDebug(
              `[bridge:session] sessionId=${params.sessionId} failed exit_code=${exitCode} pid=${child.pid}`,
            );
            resolve("failed");
          }
        });
        child.on("error", (err) => {
          opts.onDebug(
            `[bridge:session] sessionId=${params.sessionId} spawn error: ${err.message}`,
          );
          resolve("failed");
        });
      });

      // ---- Build the session handle ----

      /** @type {SpawnedSession} */
      const session = {
        sessionId: params.sessionId,
        done,
        activities,
        accessToken: params.accessToken,
        lastStderr,

        get currentActivity() {
          return currentActivity;
        },

        kill() {
          if (!child.killed) {
            opts.onDebug(
              `[bridge:session] Sending SIGTERM to sessionId=${params.sessionId} pid=${child.pid}`,
            );
            if (process.platform === "win32") {
              child.kill();
            } else {
              child.kill("SIGTERM");
            }
          }
        },

        forceKill() {
          if (!forceKilled && child.pid) {
            forceKilled = true;
            opts.onDebug(
              `[bridge:session] Sending SIGKILL to sessionId=${params.sessionId} pid=${child.pid}`,
            );
            if (process.platform === "win32") {
              child.kill();
            } else {
              child.kill("SIGKILL");
            }
          }
        },

        writeStdin(data) {
          if (child.stdin && !child.stdin.destroyed) {
            opts.onDebug(
              `[bridge:ws] sessionId=${params.sessionId} >>> ${truncateLogLine(data)}`,
            );
            child.stdin.write(data);
          }
        },

        updateAccessToken(newToken) {
          session.accessToken = newToken;
          session.writeStdin(
            JSON.stringify({
              type: "update_environment_variables",
              variables: { CLAUDE_CODE_SESSION_ACCESS_TOKEN: newToken },
            }) + "\n",
          );
          opts.onDebug(
            `[bridge:session] Sent token refresh via stdin for sessionId=${params.sessionId}`,
          );
        },
      };

      return session;
    },
  };
}

// ---------------------------------------------------------------------------
// Graceful stopWork with retry
// ---------------------------------------------------------------------------

/**
 * Attempt to call `apiClient.stopWork()` up to 3 times with exponential
 * backoff. Fatal API errors (BridgeFatalError) abort immediately.
 *
 * @param {Object} apiClient
 * @param {string} environmentId
 * @param {string} workId
 * @param {Object} printer
 * @returns {Promise<void>}
 */
async function stopWorkWithRetry(apiClient, environmentId, workId, printer) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await apiClient.stopWork(environmentId, workId, false);
      console.debug(
        `[bridge:work] stopWork succeeded for workId=${workId} on attempt ${attempt}/3`,
      );
      return;
    } catch (err) {
      if (err instanceof BridgeFatalError) {
        printer.logError(`Failed to stop work ${workId}: ${err.message}`);
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt < 3) {
        const delay = addJitter(1000 * Math.pow(2, attempt - 1));
        printer.logVerbose(
          `Failed to stop work ${workId} (attempt ${attempt}/3), ` +
            `retrying in ${formatRetryDelay(delay)}: ${msg}`,
        );
        await new Promise((r) => setTimeout(r, delay));
      } else {
        printer.logError(
          `Failed to stop work ${workId} after 3 attempts: ${msg}`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Poll for session title (background)
// ---------------------------------------------------------------------------

/**
 * After a session is spawned, poll the API to fetch the session title
 * (set by the model) and update the status bar.
 *
 * Retries up to 15 times, 2 seconds apart.
 *
 * @param {Object} apiClient
 * @param {string} sessionId
 * @param {Object} printer
 * @param {Map<string, SpawnedSession>} activeSessions - Used to check the session is still alive.
 */
async function pollForSessionTitle(apiClient, sessionId, printer, activeSessions) {
  await new Promise((r) => setTimeout(r, 2000));

  const maxAttempts = 15;
  const retryDelay = 2000;

  for (let i = 0; i < maxAttempts; i++) {
    if (!activeSessions.has(sessionId)) return;

    try {
      const sessionData = await apiClient.getSession(sessionId);
      if (sessionData.title) {
        printer.updateSessionTitle(sessionData.title);
        return;
      }
    } catch { /* ignore — will retry */ }

    if (i < maxAttempts - 1) {
      await new Promise((r) => setTimeout(r, retryDelay));
    }
  }
}

// ---------------------------------------------------------------------------
// runBridgeLoop — the main poll + dispatch loop
// ---------------------------------------------------------------------------

/**
 * The core bridge loop. Polls the API for work, spawns sessions, handles
 * errors with exponential backoff, and tears everything down on shutdown.
 *
 * @param {Object}        bridgeConfig       - Bridge configuration.
 * @param {number}        bridgeConfig.maxSessions     - Max concurrent sessions (currently always 1).
 * @param {string}        bridgeConfig.dir             - Working directory.
 * @param {string}        bridgeConfig.sessionIngressUrl
 * @param {boolean}       bridgeConfig.verbose
 * @param {string}        [bridgeConfig.debugFile]
 * @param {number}        [bridgeConfig.sessionTimeoutMs]
 * @param {boolean}       [bridgeConfig.sandbox]
 *
 * @param {string}        environmentId      - Server-assigned environment ID.
 * @param {string}        environmentSecret  - Bearer token for polling.
 * @param {Object}        apiClient          - Bridge API client.
 * @param {Object}        sessionSpawner     - Session spawner (from createSessionSpawner).
 * @param {Object}        printer            - Terminal UI printer.
 * @param {AbortSignal}   abortSignal        - External abort signal (SIGINT/SIGTERM).
 * @param {BackoffConfig} [backoffConfig]    - Backoff/retry configuration.
 * @param {number}        [maxRuntimeMs]     - Maximum loop runtime (Infinity = no limit).
 * @param {string}        [attachedSessionId] - Pre-existing session to attach to.
 * @param {() => Promise<string|null>} [getAccessToken] - Token provider for refresh scheduler.
 */
async function runBridgeLoop(
  bridgeConfig,
  environmentId,
  environmentSecret,
  apiClient,
  sessionSpawner,
  printer,
  abortSignal,
  backoffConfig = DEFAULT_BACKOFF_CONFIG,
  maxRuntimeMs = MAX_RUNTIME_MS,
  attachedSessionId,
  getAccessToken,
) {
  // ---- Local abort controller (allows the loop to abort itself) ----

  const localAbort = new AbortController();
  if (abortSignal.aborted) {
    localAbort.abort();
  } else {
    abortSignal.addEventListener("abort", () => localAbort.abort(), { once: true });
  }
  const signal = localAbort.signal;

  // ---- Session tracking state ----

  /** @type {Map<string, SpawnedSession>} sessionId -> session handle */
  const activeSessions = new Map();
  /** @type {Map<string, number>} sessionId -> start timestamp (epoch ms) */
  const sessionStartTimes = new Map();
  /** @type {Map<string, string>} sessionId -> workId */
  const sessionWorkIds = new Map();
  /** @type {Map<string, ReturnType<typeof setTimeout>>} sessionId -> timeout timer */
  const sessionTimeouts = new Map();
  /** @type {Set<string>} workIds that have been completed (to skip re-delivery) */
  const completedWorkIds = new Set();

  // ---- Token refresh scheduler ----

  const tokenRefreshScheduler = getAccessToken
    ? createTokenRefreshScheduler({
        getAccessToken,
        onRefresh: (sessionId, newToken) => {
          const session = activeSessions.get(sessionId);
          if (!session) return;
          session.updateAccessToken(newToken);
        },
        label: "bridge",
      })
    : null;

  // ---- Timing / error tracking state ----

  const loopStartTime = Date.now();
  /** @type {Promise<void>|null} Pending stopWork call */
  let pendingStopWork = null;
  /** Connection error backoff (ms), 0 = not in backoff. */
  let connBackoffMs = 0;
  /** General error backoff (ms), 0 = not in backoff. */
  let generalBackoffMs = 0;
  /** Timestamp of first consecutive connection error, or null. */
  let connErrorStartTime = null;
  /** Timestamp of first consecutive general error, or null. */
  let generalErrorStartTime = null;
  /** Timestamp of the last poll iteration (for sleep detection). */
  let lastIterationTime = null;
  /** @type {ReturnType<typeof setInterval>|null} Status refresh timer. */
  let statusRefreshTimer = null;

  // ---- Logging and telemetry shorthands (placeholders for real implementations) ----

  function debug(msg) {
    // In the real code, this calls the global `y()` debug logger.
    console.debug(msg);
  }

  function telemetry(event, data) {
    // In the real code, this calls the global `n()` telemetry emitter.
  }

  function logEvent(level, event, data) {
    // In the real code, this calls the global `w8()` structured logger.
  }

  function reportError(err) {
    // In the real code, this calls the global `$6()` error reporter.
  }

  // ---- Status bar management ----

  debug(
    `[bridge:work] Starting poll loop maxSessions=${bridgeConfig.maxSessions} ` +
      `environmentId=${environmentId}`,
  );
  logEvent("info", "bridge_loop_started", {
    max_sessions: bridgeConfig.maxSessions,
  });

  printer.printBanner(bridgeConfig, environmentId);

  if (attachedSessionId) {
    printer.setAttached(attachedSessionId);
  }

  /**
   * Refresh the status bar with the latest session activity.
   * Called on a timer while a session is active.
   */
  function refreshStatusDisplay() {
    if (activeSessions.size === 0) {
      printer.updateIdleStatus();
      return;
    }

    // Show the most recently started session.
    const [sessionId, session] = [...activeSessions.entries()].pop();
    const startTime = sessionStartTimes.get(sessionId);
    if (!startTime) return;

    const activity = session.currentActivity;
    if (!activity || activity.type === "result" || activity.type === "error") return;

    const elapsed = formatDuration(Date.now() - startTime);
    const recentTools = session.activities
      .filter((a) => a.type === "tool_start")
      .slice(-5)
      .map((a) => a.summary);

    printer.updateSessionStatus(sessionId, elapsed, activity, recentTools);
  }

  /** Start the periodic status refresh timer. */
  function startStatusRefresh() {
    stopStatusRefresh();
    refreshStatusDisplay();
    statusRefreshTimer = setInterval(refreshStatusDisplay, STATUS_REFRESH_INTERVAL_MS);
  }

  /** Stop the periodic status refresh timer. */
  function stopStatusRefresh() {
    if (statusRefreshTimer) {
      clearInterval(statusRefreshTimer);
      statusRefreshTimer = null;
    }
  }

  // ---- Session exit handler factory ----

  /**
   * Create an exit handler for a spawned session. This is called when
   * `session.done` resolves (the child process has exited).
   *
   * @param {string} sessionId
   * @param {number} startTime  - Epoch ms when the session was spawned.
   * @param {SpawnedSession} session
   * @returns {(exitStatus: "completed"|"failed"|"interrupted") => void}
   */
  function createSessionExitHandler(sessionId, startTime, session) {
    return (exitStatus) => {
      const workId = sessionWorkIds.get(sessionId);

      // Remove from active tracking.
      activeSessions.delete(sessionId);
      sessionStartTimes.delete(sessionId);
      sessionWorkIds.delete(sessionId);

      // Clear any timeout timer.
      const timeoutTimer = sessionTimeouts.get(sessionId);
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        sessionTimeouts.delete(sessionId);
      }

      // Cancel token refresh.
      tokenRefreshScheduler?.cancel(sessionId);

      const durationMs = Date.now() - startTime;
      debug(
        `[bridge:session] sessionId=${sessionId} workId=${workId ?? "unknown"} ` +
          `exited status=${exitStatus} duration=${formatDuration(durationMs)}`,
      );
      telemetry("tengu_bridge_session_done", {
        status: exitStatus,
        duration_ms: durationMs,
      });
      logEvent("info", "bridge_session_done", {
        status: exitStatus,
        duration_ms: durationMs,
      });

      printer.clearStatus();
      stopStatusRefresh();

      // Build error message from stderr if available.
      const stderrSummary =
        session.lastStderr.length > 0
          ? session.lastStderr.join("\n")
          : undefined;

      let errorMessage;
      switch (exitStatus) {
        case "completed":
          printer.logSessionComplete(sessionId, durationMs);
          printer.logStatus(`To reconnect: claude --resume ${sessionId}`);
          break;
        case "failed":
          errorMessage = stderrSummary ?? "Process exited with error";
          printer.logSessionFailed(sessionId, errorMessage);
          printer.logStatus(`To reconnect: claude --resume ${sessionId}`);
          reportError(new Error(`Bridge session failed: ${errorMessage}`));
          break;
        case "interrupted":
          printer.logVerbose(`Session ${sessionId} interrupted`);
          break;
      }

      // Notify the server that the work is done (non-blocking, with retries).
      if (exitStatus !== "interrupted" && workId) {
        pendingStopWork = stopWorkWithRetry(
          apiClient,
          environmentId,
          workId,
          printer,
        );
        completedWorkIds.add(workId);
      }

      // If the session ended non-interruptedly, abort the poll loop so we
      // can tear down the environment cleanly.
      if (exitStatus !== "interrupted" && !signal.aborted) {
        debug(
          `[bridge:session] Session ${exitStatus}, aborting poll loop to tear down environment`,
        );
        localAbort.abort();
        return;
      }

      // If all sessions have finished and we haven't been aborted, go back to idle.
      if (activeSessions.size === 0 && !signal.aborted) {
        debug("[bridge:work] All sessions finished, transitioning to idle");
        startStatusRefresh();
      }
    };
  }

  // ---- Start idle status display (unless we are attaching to an existing session) ----

  if (!attachedSessionId) {
    startStatusRefresh();
  }

  // ===========================================================================
  // MAIN POLL LOOP
  // ===========================================================================

  while (!signal.aborted) {
    // ---- Check maximum runtime ----
    if (maxRuntimeMs !== Infinity && Date.now() - loopStartTime >= maxRuntimeMs) {
      printer.logStatus("Maximum runtime reached, shutting down\u2026");
      break;
    }

    const capacityWaitMs = AT_CAPACITY_WAIT_MS;

    try {
      // ---- Poll for work ----
      const workItem = await apiClient.pollForWork(
        environmentId,
        environmentSecret,
        signal,
      );

      // If we were in a reconnecting state, log the recovery.
      if (connErrorStartTime !== null || generalErrorStartTime !== null) {
        const disconnectedMs =
          Date.now() - (connErrorStartTime ?? generalErrorStartTime ?? Date.now());
        printer.logReconnected(disconnectedMs);
        debug(`[bridge:poll] Reconnected after ${formatDuration(disconnectedMs)}`);
        telemetry("tengu_bridge_reconnected", { disconnected_ms: disconnectedMs });
      }

      // Reset error state on success.
      connBackoffMs = 0;
      generalBackoffMs = 0;
      connErrorStartTime = null;
      generalErrorStartTime = null;
      lastIterationTime = null;

      // ---- No work available ----
      if (!workItem) {
        const pollInterval = Math.max(
          getFeatureFlag("tengu_bridge_poll_interval_ms", DEFAULT_POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS),
          100,
        );
        await sleep(
          activeSessions.size >= bridgeConfig.maxSessions
            ? capacityWaitMs
            : pollInterval,
          signal,
        );
        continue;
      }

      // ---- At capacity — skip this work item ----
      if (activeSessions.size >= bridgeConfig.maxSessions) {
        debug(
          `[bridge:work] At capacity (${activeSessions.size}/${bridgeConfig.maxSessions}), ` +
            `skipping workId=${workItem.id}`,
        );
        await sleep(capacityWaitMs, signal);
        continue;
      }

      // ---- Already completed — skip re-delivered work ----
      if (completedWorkIds.has(workItem.id)) {
        debug(`[bridge:work] Skipping already-completed workId=${workItem.id}`);
        await sleep(1000, signal);
        continue;
      }

      // ---- Decode the work secret ----
      let workSecret;
      try {
        workSecret = decodeWorkSecret(workItem.secret);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        printer.logError(
          `Failed to decode work secret for workId=${workItem.id}: ${msg}`,
        );
        telemetry("tengu_bridge_work_secret_failed", {});
        continue;
      }

      // ---- Dispatch by work type ----
      switch (workItem.data.type) {
        // ---- Healthcheck ----
        case "healthcheck":
          debug("[bridge:work] Healthcheck received");
          printer.logVerbose("Healthcheck received");
          break;

        // ---- Session ----
        case "session": {
          const sessionId = workItem.data.id;

          // Validate session ID.
          try {
            validateSafeId(sessionId, "session_id");
          } catch {
            printer.logError(`Invalid session_id received: ${sessionId}`);
            break;
          }

          // If this session already exists, just update its token.
          const existingSession = activeSessions.get(sessionId);
          if (existingSession) {
            existingSession.updateAccessToken(workSecret.session_ingress_token);
            tokenRefreshScheduler?.schedule(sessionId, workSecret.session_ingress_token);
            debug(
              `[bridge:work] Updated access token for existing sessionId=${sessionId}`,
            );
            break;
          }

          // Reject if there are already active sessions (single-session mode).
          if (activeSessions.size > 0) {
            const activeIds = [...activeSessions.keys()].join(", ");
            debug(
              `[bridge:work] Rejecting foreign sessionId=${sessionId} ` +
                `while active sessions=[${activeIds}]`,
            );
            break;
          }

          // ---- Spawn the session ----
          const sdkUrl = buildSessionIngressUrl(
            bridgeConfig.sessionIngressUrl,
            sessionId,
          );

          debug(`[bridge:session] Spawning sessionId=${sessionId} sdkUrl=${sdkUrl}`);
          telemetry("tengu_bridge_session_started", {
            active_sessions: activeSessions.size,
          });
          logEvent("info", "bridge_session_started");

          const spawnedSession = sessionSpawner.spawn(
            {
              sessionId,
              sdkUrl,
              accessToken: workSecret.session_ingress_token,
            },
            bridgeConfig.dir,
          );

          // Register in tracking maps.
          activeSessions.set(sessionId, spawnedSession);
          sessionWorkIds.set(sessionId, workItem.id);

          const sessionStartTime = Date.now();
          sessionStartTimes.set(sessionId, sessionStartTime);
          printer.logSessionStart(sessionId, `Session ${sessionId}`);

          // Set up debug log path for verbose logging.
          const safeId = sanitizeForFilename(sessionId);
          let sessionDebugFile;
          if (bridgeConfig.debugFile) {
            const dotIdx = bridgeConfig.debugFile.lastIndexOf(".");
            if (dotIdx > 0) {
              sessionDebugFile = `${bridgeConfig.debugFile.slice(0, dotIdx)}-${safeId}${bridgeConfig.debugFile.slice(dotIdx)}`;
            } else {
              sessionDebugFile = `${bridgeConfig.debugFile}-${safeId}`;
            }
          } else if (bridgeConfig.verbose) {
            sessionDebugFile = pathJoin(tmpdir(), "claude", `bridge-session-${safeId}.log`);
          }
          if (sessionDebugFile) {
            printer.logVerbose(`Debug log: ${sessionDebugFile}`);
          }

          // Start status display and poll for session title.
          startStatusRefresh();
          printer.setAttached(sessionId);
          pollForSessionTitle(apiClient, sessionId, printer, activeSessions);

          // Set per-session timeout.
          const sessionTimeoutMs =
            bridgeConfig.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS;
          if (sessionTimeoutMs > 0) {
            const timeoutTimer = setTimeout(() => {
              debug(
                `[bridge:session] sessionId=${sessionId} timed out after ${formatDuration(sessionTimeoutMs)}`,
              );
              telemetry("tengu_bridge_session_timeout", {
                timeout_ms: sessionTimeoutMs,
              });
              printer.logSessionFailed(
                sessionId,
                `Session timed out after ${formatDuration(sessionTimeoutMs)}`,
              );
              spawnedSession.kill();
            }, sessionTimeoutMs);
            sessionTimeouts.set(sessionId, timeoutTimer);
          }

          // Schedule token refresh & wire up exit handler.
          tokenRefreshScheduler?.schedule(
            sessionId,
            workSecret.session_ingress_token,
          );
          spawnedSession.done.then(
            createSessionExitHandler(sessionId, sessionStartTime, spawnedSession),
          );
          break;
        }

        default:
          debug(
            `[bridge:work] Unknown work type: ${workItem.data.type}, skipping`,
          );
          break;
      }
    } catch (err) {
      // ---- Error handling with backoff ----
      if (signal.aborted) break;

      // Fatal API errors — log and exit.
      if (err instanceof BridgeFatalError) {
        if (isExpiredError(err.errorType)) {
          printer.logStatus(err.message);
        } else {
          printer.logError(err.message);
          reportError(err);
        }
        telemetry("tengu_bridge_fatal_error", {
          status: err.status,
          error_type: err.errorType,
        });
        logEvent(
          isExpiredError(err.errorType) ? "info" : "error",
          "bridge_fatal_error",
          { status: err.status, error_type: err.errorType },
        );
        break;
      }

      const errorMsg = extractErrorMessage(err);

      // ---- Sleep detection ----
      // If the gap between iterations is much larger than the backoff cap,
      // the machine probably went to sleep. Reset error budgets.
      const now = Date.now();
      if (
        lastIterationTime !== null &&
        now - lastIterationTime > getSleepDetectionThreshold(backoffConfig)
      ) {
        debug(
          `[bridge:work] Detected system sleep ` +
            `(${Math.round((now - lastIterationTime) / 1000)}s gap), resetting error budget`,
        );
        logEvent("info", "bridge_poll_sleep_detected", {
          gapMs: now - lastIterationTime,
        });
        connErrorStartTime = null;
        connBackoffMs = 0;
        generalErrorStartTime = null;
        generalBackoffMs = 0;
      }
      lastIterationTime = now;

      // ---- Connection errors (ECONNREFUSED, ECONNRESET, etc.) ----
      if (isConnectionError(err) || isServerError(err)) {
        if (!connErrorStartTime) connErrorStartTime = now;
        const connElapsed = now - connErrorStartTime;

        if (connElapsed >= backoffConfig.connGiveUpMs) {
          printer.logError(
            `Server unreachable for ${Math.round(connElapsed / 60_000)} minutes, giving up.`,
          );
          telemetry("tengu_bridge_poll_give_up", {
            error_type: "connection",
            elapsed_ms: connElapsed,
          });
          logEvent("error", "bridge_poll_give_up", {
            error_type: "connection",
            elapsed_ms: connElapsed,
          });
          break;
        }

        // Reset general error state when in connection error mode.
        generalErrorStartTime = null;
        generalBackoffMs = 0;

        connBackoffMs = connBackoffMs
          ? Math.min(connBackoffMs * 2, backoffConfig.connCapMs)
          : backoffConfig.connInitialMs;

        const delay = addJitter(connBackoffMs);
        printer.logVerbose(
          `Connection error, retrying in ${formatRetryDelay(delay)} ` +
            `(${Math.round(connElapsed / 1000)}s elapsed): ${errorMsg}`,
        );
        printer.updateReconnectingStatus(
          formatRetryDelay(delay),
          formatDuration(connElapsed),
        );
        await sleep(delay, signal);
      }
      // ---- General errors (4xx, parse errors, etc.) ----
      else {
        if (!generalErrorStartTime) generalErrorStartTime = now;
        const generalElapsed = now - generalErrorStartTime;

        if (generalElapsed >= backoffConfig.generalGiveUpMs) {
          printer.logError(
            `Persistent errors for ${Math.round(generalElapsed / 60_000)} minutes, giving up.`,
          );
          telemetry("tengu_bridge_poll_give_up", {
            error_type: "general",
            elapsed_ms: generalElapsed,
          });
          logEvent("error", "bridge_poll_give_up", {
            error_type: "general",
            elapsed_ms: generalElapsed,
          });
          break;
        }

        // Reset connection error state when in general error mode.
        connErrorStartTime = null;
        connBackoffMs = 0;

        generalBackoffMs = generalBackoffMs
          ? Math.min(generalBackoffMs * 2, backoffConfig.generalCapMs)
          : backoffConfig.generalInitialMs;

        const delay = addJitter(generalBackoffMs);
        printer.logVerbose(
          `Poll failed, retrying in ${formatRetryDelay(delay)} ` +
            `(${Math.round(generalElapsed / 1000)}s elapsed): ${errorMsg}`,
        );
        printer.updateReconnectingStatus(
          formatRetryDelay(delay),
          formatDuration(generalElapsed),
        );
        await sleep(delay, signal);
      }
    }
  }

  // ===========================================================================
  // SHUTDOWN SEQUENCE
  // ===========================================================================

  stopStatusRefresh();
  printer.clearStatus();

  const totalLoopDuration = Date.now() - loopStartTime;
  telemetry("tengu_bridge_shutdown", {
    active_sessions: activeSessions.size,
    loop_duration_ms: totalLoopDuration,
  });
  logEvent("info", "bridge_shutdown", {
    active_sessions: activeSessions.size,
    loop_duration_ms: totalLoopDuration,
  });

  // Collect all session IDs that need archiving (active + the pre-attached one).
  const sessionsToArchive = new Set(activeSessions.keys());
  if (attachedSessionId) sessionsToArchive.add(attachedSessionId);

  // ---- Kill active sessions ----
  if (activeSessions.size > 0) {
    debug(`[bridge:shutdown] Shutting down ${activeSessions.size} active session(s)`);
    printer.logStatus(`Shutting down ${activeSessions.size} active session(s)\u2026`);

    // Snapshot workIds before we start killing — we need them for stopWork.
    const workIdSnapshot = new Map(sessionWorkIds);

    // Send SIGTERM to all.
    for (const [sid, session] of activeSessions.entries()) {
      debug(`[bridge:shutdown] Sending SIGTERM to sessionId=${sid}`);
      session.kill();
    }

    // Wait up to 30 s for all sessions to exit gracefully.
    const shutdownTimeout = new AbortController();
    await Promise.race([
      Promise.allSettled([...activeSessions.values()].map((s) => s.done)),
      sleep(30_000, shutdownTimeout.signal),
    ]);
    shutdownTimeout.abort();

    // Force-kill any stragglers.
    for (const [sid, session] of activeSessions.entries()) {
      debug(`[bridge:shutdown] Force-killing stuck sessionId=${sid}`);
      session.forceKill();
    }

    // Clear timeout timers.
    for (const timer of sessionTimeouts.values()) clearTimeout(timer);
    sessionTimeouts.clear();

    // Cancel all token refreshes.
    tokenRefreshScheduler?.cancelAll();

    // Tell the server to stop each work item (force=true).
    await Promise.allSettled(
      [...workIdSnapshot.entries()].map(([sid, wid]) =>
        apiClient.stopWork(environmentId, wid, true).catch((err) =>
          printer.logVerbose(
            `Failed to stop work ${wid} for session ${sid}: ` +
              `${err instanceof Error ? err.message : String(err)}`,
          ),
        ),
      ),
    );
  }

  // ---- Archive sessions ----
  if (sessionsToArchive.size > 0) {
    debug(`[bridge:shutdown] Archiving ${sessionsToArchive.size} session(s)`);
    await Promise.allSettled(
      [...sessionsToArchive].map((sid) =>
        apiClient.archiveSession(sid).catch((err) =>
          printer.logVerbose(
            `Failed to archive session ${sid}: ` +
              `${err instanceof Error ? err.message : String(err)}`,
          ),
        ),
      ),
    );
  }

  // ---- Wait for any pending stopWork call ----
  if (pendingStopWork) {
    await pendingStopWork.catch(() => {});
  }

  // ---- Deregister the environment ----
  try {
    await apiClient.deregisterEnvironment(environmentId);
    debug("[bridge:shutdown] Environment deregistered, bridge offline");
    printer.logVerbose("Environment deregistered.");
  } catch (err) {
    printer.logVerbose(
      `Failed to deregister environment: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  printer.logVerbose("Environment offline.");
}

// ---------------------------------------------------------------------------
// CLI Argument Parser
// ---------------------------------------------------------------------------

/**
 * Parse command-line arguments for `claude remote-control`.
 *
 * @param {string[]} argv
 * @returns {{ verbose: boolean, sandbox: boolean, debugFile?: string,
 *             sessionTimeoutMs?: number, permissionMode?: string, help: boolean }}
 */
function parseArgs(argv) {
  let verbose = false;
  let sandbox = false;
  let debugFile;
  let sessionTimeoutMs;
  let permissionMode;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--verbose" || arg === "-v") {
      verbose = true;
    } else if (arg === "--sandbox") {
      sandbox = true;
    } else if (arg === "--no-sandbox") {
      sandbox = false;
    } else if (arg === "--debug-file" && i + 1 < argv.length) {
      debugFile = pathResolve(argv[++i]);
    } else if (arg.startsWith("--debug-file=")) {
      debugFile = pathResolve(arg.slice(13));
    } else if (arg === "--session-timeout" && i + 1 < argv.length) {
      sessionTimeoutMs = parseInt(argv[++i], 10) * 1000;
    } else if (arg.startsWith("--session-timeout=")) {
      sessionTimeoutMs = parseInt(arg.slice(18), 10) * 1000;
    } else if (arg === "--permission-mode" && i + 1 < argv.length) {
      permissionMode = argv[++i];
    } else if (arg.startsWith("--permission-mode=")) {
      permissionMode = arg.slice(18);
    }
  }

  return { verbose, sandbox, debugFile, sessionTimeoutMs, permissionMode, help };
}

// ---------------------------------------------------------------------------
// bridgeMain — top-level entry point
// ---------------------------------------------------------------------------

/**
 * Top-level entry point for `claude remote-control`.
 *
 * This function:
 *   1. Parses CLI args.
 *   2. Checks workspace trust, OAuth tokens.
 *   3. Registers the bridge environment.
 *   4. Creates the API client, session spawner, and terminal UI printer.
 *   5. Runs the bridge loop until SIGINT/SIGTERM or an unrecoverable error.
 *   6. Tears down and exits.
 *
 * @param {string[]} argv - Raw CLI arguments.
 */
async function bridgeMain(argv) {
  const {
    verbose,
    sandbox,
    debugFile,
    sessionTimeoutMs,
    permissionMode,
    help,
  } = parseArgs(argv);

  if (help) {
    await printUsage();
    return;
  }

  // Validate permission mode.
  if (permissionMode !== undefined) {
    const { PERMISSION_MODES } = await import("./permissions.js");
    if (!PERMISSION_MODES.includes(permissionMode)) {
      console.error(
        `Error: Invalid permission mode '${permissionMode}'. ` +
          `Valid modes: ${PERMISSION_MODES.join(", ")}`,
      );
      process.exit(1);
    }
  }

  const cwd = pathResolve(".");

  // ---- Initialize subsystems ----

  // (In the real CLI, these are loaded via dynamic import() to keep startup fast.)
  // enableConfigs();
  // initializeErrorLogSink();
  // initializeAnalyticsSink();
  // setOriginalCwd(cwd);
  // setCwdState(cwd);

  // Check workspace trust.
  // if (!checkHasTrustDialogAccepted()) {
  //   console.error(`Error: Workspace not trusted. Please run \`claude\` in ${cwd} first.`);
  //   process.exit(1);
  // }

  // ---- OAuth setup ----

  const getAccessToken = () => getClaudeAIOAuthTokens()?.accessToken;
  if (!getAccessToken()) {
    console.error(
      "Error: You must be logged in to use Remote Control.\n\n" +
        "Remote Control is only available with claude.ai subscriptions. " +
        "Please use `/login` to sign in with your claude.ai account.",
    );
    process.exit(1);
  }

  // ---- First-run consent dialog ----

  const globalConfig = getGlobalConfig();
  if (!globalConfig.remoteDialogSeen) {
    const readline = await import("readline");
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    console.log(`
Remote Control lets you access this CLI session from the web (claude.ai/code)
or the Claude app, so you can pick up where you left off on any device.

You can disconnect remote access anytime by running /remote-control again.
`);

    const answer = await new Promise((resolve) => {
      rl.question("Enable Remote Control? (y/n) ", resolve);
    });
    rl.close();

    saveGlobalConfig((cfg) => {
      if (cfg.remoteDialogSeen) return cfg;
      return { ...cfg, remoteDialogSeen: true };
    });

    if (answer.toLowerCase() !== "y" && answer.toLowerCase() !== "yes") {
      process.exit(0);
    }
  }

  // ---- Validate API base URL ----

  const apiBaseUrl = getOauthConfig().BASE_API_URL;
  if (
    apiBaseUrl.startsWith("http://") &&
    !apiBaseUrl.includes("localhost") &&
    !apiBaseUrl.includes("127.0.0.1")
  ) {
    console.error(
      "Error: Remote Control base URL uses HTTP. Only HTTPS or localhost HTTP is allowed.",
    );
    process.exit(1);
  }
  const sessionIngressUrl = apiBaseUrl;

  // ---- Gather git & machine info ----

  const branch = await getBranch();
  const gitRepoUrl = await getRemoteUrl();
  const machineName = hostname();
  const bridgeId = randomUUID();

  /** Bridge configuration object. */
  const bridgeConfig = {
    dir: cwd,
    machineName,
    branch,
    gitRepoUrl,
    maxSessions: 1,
    verbose,
    sandbox,
    bridgeId,
    environmentId: randomUUID(),
    apiBaseUrl,
    sessionIngressUrl,
    debugFile,
    sessionTimeoutMs,
  };

  console.debug(
    `[bridge:init] bridgeId=${bridgeId} environmentId=${bridgeConfig.environmentId} ` +
      `dir=${cwd} branch=${branch} gitRepoUrl=${gitRepoUrl} machine=${machineName}`,
  );
  console.debug(`[bridge:init] apiBaseUrl=${apiBaseUrl} sessionIngressUrl=${sessionIngressUrl}`);
  console.debug(`[bridge:init] sandbox=${sandbox}${debugFile ? ` debugFile=${debugFile}` : ""}`);

  // ---- Create API client ----

  const apiClient = createBridgeApiClient({
    baseUrl: apiBaseUrl,
    getAccessToken,
    runnerVersion: "2.1.63",
    onDebug: console.debug,
  });

  // ---- Register the environment ----

  let environmentId, environmentSecret;
  try {
    const registration = await apiClient.registerBridgeEnvironment(bridgeConfig);
    environmentId = registration.environment_id;
    environmentSecret = registration.environment_secret;
  } catch (err) {
    telemetry("tengu_bridge_registration_failed", {
      status: err instanceof BridgeFatalError ? err.status : undefined,
    });
    console.error(
      err instanceof BridgeFatalError && err.status === 404
        ? "Remote Control environments are not available for your account."
        : `Error: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }

  console.debug(`[bridge:init] Registered, server environmentId=${environmentId}`);

  // ---- Create session spawner ----

  const sessionSpawner = createSessionSpawner({
    execPath: process.execPath,
    env: process.env,
    verbose,
    sandbox,
    debugFile,
    permissionMode,
    onDebug: console.debug,
    onActivity: (sessionId, activity) => {
      console.debug(
        `[bridge:activity] sessionId=${sessionId} ${activity.type} ${activity.summary}`,
      );
    },
    onPermissionRequest: (sessionId, request, token) => {
      console.debug(
        `[bridge:perm] sessionId=${sessionId} tool=${request.request.tool_name} ` +
          `request_id=${request.request_id} (not auto-approving)`,
      );
    },
  });

  // ---- Create terminal UI printer ----

  const printer = createBridgePrinter({ verbose });

  // Set repo info for the status bar.
  const parsedRepo = gitRepoUrl ? parseGitHubRepository(gitRepoUrl) : null;
  const repoName = parsedRepo ? parsedRepo.split("/").pop() : basename(cwd);
  printer.setRepoInfo(repoName, branch);

  // ---- Wire up stdin for QR toggle + Ctrl-C ----

  const onKeypress = (data) => {
    if (data[0] === 3 || data[0] === 4) {
      // Ctrl-C or Ctrl-D
      process.emit("SIGINT");
      return;
    }
    if (data[0] === 32) {
      // Space — toggle QR code
      printer.toggleQr();
    }
  };

  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("data", onKeypress);
  }

  // ---- Wire up SIGINT / SIGTERM ----

  const mainAbort = new AbortController();

  const onSigint = () => {
    console.debug("[bridge:shutdown] SIGINT received, shutting down");
    mainAbort.abort();
  };
  const onSigterm = () => {
    console.debug("[bridge:shutdown] SIGTERM received, shutting down");
    mainAbort.abort();
  };

  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  // ---- Optionally pre-create a session (for faster first connect) ----

  let initialSessionId = null;
  try {
    initialSessionId = await createBridgeSession({
      environmentId,
      title: "Remote Control session",
      events: [],
      gitRepoUrl,
      branch,
      signal: mainAbort.signal,
      baseUrl: apiBaseUrl,
      getAccessToken,
      permissionMode,
    });
    if (initialSessionId) {
      console.debug(`[bridge:init] Created initial session ${initialSessionId}`);
    }
  } catch (err) {
    console.debug(
      `[bridge:init] Session creation failed (non-fatal): ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // ---- Run the bridge loop ----

  try {
    await runBridgeLoop(
      bridgeConfig,
      environmentId,
      environmentSecret,
      apiClient,
      sessionSpawner,
      printer,
      mainAbort.signal,
      undefined,           // backoffConfig — use default
      Infinity,            // maxRuntimeMs — no limit unless in restricted namespace
      initialSessionId ?? undefined,
      async () => {
        clearOAuthTokenCache();
        await checkAndRefreshOAuthTokenIfNeeded();
        return getAccessToken();
      },
    );
  } finally {
    // Restore terminal state.
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.stdin.off("data", onKeypress);
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
    }
    process.stdin.pause();
  }

  process.exit(0);
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export {
  // URL builders
  getClaudeBaseUrl,
  buildBridgeUrl,
  buildSessionUrl,
  buildSessionIngressUrl,

  // Helpers
  validateSafeId,
  sanitizeForFilename,
  formatDuration,
  formatRetryDelay,
  addJitter,
  sleep,
  redactSecrets,
  truncateLogLine,
  safeStringify,
  extractErrorMessage,
  isConnectionError,
  isServerError,

  // Error handling
  BridgeFatalError,
  isExpiredError,
  handleApiStatus,
  extractErrorType,
  extractResponseMessage,

  // Bridge status
  createBridgeStatusMessage,
  getBridgeStatusIndicator,

  // Work secret
  decodeWorkSecret,

  // Token refresh
  decodeTokenExpiry,
  createTokenRefreshScheduler,

  // API client
  createBridgeApiClient,

  // Activity parser
  summarizeTool,
  parseActivityFromLine,

  // Session spawner
  createSessionSpawner,

  // Bridge loop
  runBridgeLoop,
  stopWorkWithRetry,
  pollForSessionTitle,

  // CLI entry point
  parseArgs,
  bridgeMain,

  // Constants
  ENVIRONMENTS_BETA_HEADER,
  DEFAULT_BACKOFF_CONFIG,
  MAX_RUNTIME_MS,
  DEFAULT_SESSION_TIMEOUT_MS,
  CONNECTION_ERROR_CODES,
  AUTH_REQUIRED_MESSAGE,
  TOOL_DISPLAY_NAMES,
  SECRET_FIELD_NAMES,
  TOKEN_REFRESH_BUFFER_MS,
  TOKEN_FOLLOW_UP_REFRESH_MS,
  TOKEN_MAX_REFRESH_FAILURES,
  TOKEN_RETRY_DELAY_MS,
  QR_CODE_OPTIONS,
};
