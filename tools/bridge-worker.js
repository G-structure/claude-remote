#!/usr/bin/env node
/**
 * Bridge Worker — Environment Bridge Execution Backend
 *
 * A standalone Node.js process that registers as a bridge environment,
 * polls for work, and can either log session events or spawn real
 * claude processes to handle sessions.
 *
 * This effectively replaces the CLI as the execution backend for
 * remote sessions.
 *
 * Usage:
 *   node tools/bridge-worker.js                    # register + poll (log-only mode)
 *   node tools/bridge-worker.js --spawn            # register + poll + spawn claude
 *   node tools/bridge-worker.js --dir /path        # specify working directory
 *   node tools/bridge-worker.js --branch main      # specify git branch
 *   node tools/bridge-worker.js --repo-url URL     # specify git repo URL
 *   node tools/bridge-worker.js --verbose          # verbose logging
 *
 * Reads auth tokens from macOS Keychain ("Claude Code-credentials") or
 * ~/.claude/.credentials.json plaintext fallback.
 *
 * Dependencies: ws (already in package.json)
 */

"use strict";

const { execSync, spawn: spawnProcess } = require("child_process");
const { createInterface: createReadlineInterface } = require("readline");
const { readFileSync } = require("fs");
const { join, resolve: pathResolve } = require("path");
const { hostname, homedir } = require("os");
const { randomUUID } = require("crypto");
const WebSocket = require("ws");

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const ENVIRONMENTS_BETA_HEADER = "environments-2025-11-01";
const RUNNER_VERSION = "2.1.63";
const BASE_API_URL = "https://api.anthropic.com";
const DEFAULT_POLL_INTERVAL_MS = 1000;

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

const LOG_PREFIX = {
  info: "\x1b[36m[bridge]\x1b[0m",
  warn: "\x1b[33m[bridge]\x1b[0m",
  error: "\x1b[31m[bridge]\x1b[0m",
  debug: "\x1b[90m[bridge]\x1b[0m",
  ok: "\x1b[32m[bridge]\x1b[0m",
};

function log(level, msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`${LOG_PREFIX[level] || LOG_PREFIX.info} ${ts} ${msg}`);
}

function logInfo(msg)  { log("info", msg); }
function logWarn(msg)  { log("warn", msg); }
function logError(msg) { log("error", msg); }
function logDebug(msg) { if (CONFIG.verbose) log("debug", msg); }
function logOk(msg)    { log("ok", msg); }

// ---------------------------------------------------------------------------
// Configuration (parsed from CLI args)
// ---------------------------------------------------------------------------

const CONFIG = {
  spawn: false,
  dir: pathResolve("."),
  branch: null,
  repoUrl: null,
  verbose: false,
  machineName: hostname(),
};

function parseArgs() {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case "--spawn":
        CONFIG.spawn = true;
        break;
      case "--dir":
        CONFIG.dir = pathResolve(args[++i]);
        break;
      case "--branch":
        CONFIG.branch = args[++i];
        break;
      case "--repo-url":
        CONFIG.repoUrl = args[++i];
        break;
      case "--verbose":
      case "-v":
        CONFIG.verbose = true;
        break;
      case "--machine":
        CONFIG.machineName = args[++i];
        break;
      case "--help":
      case "-h":
        printUsage();
        process.exit(0);
        break;
      default:
        logWarn(`Unknown argument: ${arg}`);
        break;
    }
  }
}

function printUsage() {
  console.log(`
Bridge Worker — Environment Bridge Execution Backend

Usage:
  node tools/bridge-worker.js [options]

Options:
  --spawn            Spawn real claude process for sessions (default: log-only)
  --dir <path>       Working directory (default: cwd)
  --branch <name>    Git branch name
  --repo-url <url>   Git repository URL
  --machine <name>   Machine name (default: hostname)
  --verbose, -v      Verbose logging
  --help, -h         Show this help

Modes:
  Log-only (default):
    Registers as a bridge environment, polls for work, connects to
    session ingress WebSocket, and logs all events. Useful for
    observing/debugging sessions without running claude.

  Spawn (--spawn):
    Same as log-only but also spawns a real 'claude --print' child
    process for each session, connected via the session ingress
    WebSocket. This is the full execution backend.
`);
}

// ---------------------------------------------------------------------------
// Auth — Read tokens from macOS Keychain or plaintext fallback
// ---------------------------------------------------------------------------

function getConfigDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

/**
 * Read OAuth tokens. Tries:
 * 1. CLAUDE_CODE_OAUTH_TOKEN env var
 * 2. macOS Keychain ("Claude Code-credentials")
 * 3. Plaintext file (~/.claude/.credentials.json)
 */
function readOAuthTokens() {
  // 1. Env var
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return {
      accessToken: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      refreshToken: null,
    };
  }

  // 2. macOS Keychain
  if (process.platform === "darwin") {
    try {
      const raw = execSync(
        'security find-generic-password -s "Claude Code-credentials" -w',
        { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
      ).trim();
      const data = JSON.parse(raw);
      if (data && data.claudeAiOauth && data.claudeAiOauth.accessToken) {
        logDebug("Read tokens from macOS Keychain");
        return data.claudeAiOauth;
      }
    } catch (_) {
      // Keychain not available or no entry — fall through
    }
  }

  // 3. Plaintext file
  const credPath = join(getConfigDir(), ".credentials.json");
  try {
    const raw = readFileSync(credPath, "utf8");
    const data = JSON.parse(raw);
    if (data && data.claudeAiOauth && data.claudeAiOauth.accessToken) {
      logDebug(`Read tokens from ${credPath}`);
      return data.claudeAiOauth;
    }
  } catch (_) {
    // No plaintext file
  }

  return null;
}

// ---------------------------------------------------------------------------
// HTTP helpers (using native fetch — Node 18+)
// ---------------------------------------------------------------------------

function buildHeaders(accessToken) {
  return {
    "Authorization": `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
    "anthropic-beta": ENVIRONMENTS_BETA_HEADER,
    "x-environment-runner-version": RUNNER_VERSION,
  };
}

/**
 * Make a JSON API request. Returns { status, data }.
 */
async function apiRequest(method, path, body, accessToken, opts) {
  opts = opts || {};
  const url = `${BASE_API_URL}${path}`;
  const headers = buildHeaders(accessToken);
  const controller = new AbortController();
  const timeout = opts.timeout || 15000;
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const fetchOpts = {
      method: method,
      headers: headers,
      signal: controller.signal,
    };

    if (body !== undefined && body !== null) {
      fetchOpts.body = JSON.stringify(body);
    }

    logDebug(`${method} ${path}`);
    const resp = await fetch(url, fetchOpts);
    clearTimeout(timer);

    let data = null;
    const text = await resp.text();
    if (text) {
      try { data = JSON.parse(text); } catch (_) { data = text; }
    }

    logDebug(`${method} ${path} -> ${resp.status}`);
    return { status: resp.status, data: data };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Work Secret Decoder
// ---------------------------------------------------------------------------

/**
 * Decode the base64url-encoded work secret.
 * Returns { version, session_ingress_token, api_base_url }
 */
function decodeWorkSecret(encodedSecret) {
  const jsonString = Buffer.from(encodedSecret, "base64url").toString("utf-8");
  const parsed = JSON.parse(jsonString);

  if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
    throw new Error("Unsupported work secret version: " + (parsed ? parsed.version : "unknown"));
  }
  if (typeof parsed.session_ingress_token !== "string" || !parsed.session_ingress_token) {
    throw new Error("Invalid work secret: missing session_ingress_token");
  }
  if (typeof parsed.api_base_url !== "string") {
    throw new Error("Invalid work secret: missing api_base_url");
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// URL Builders
// ---------------------------------------------------------------------------

function buildSessionIngressUrl(baseIngressUrl, sessionId) {
  const isLocalhost = baseIngressUrl.includes("localhost") || baseIngressUrl.includes("127.0.0.1");
  const wsScheme = isLocalhost ? "ws" : "wss";
  const apiVersion = isLocalhost ? "v2" : "v1";
  const host = baseIngressUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return `${wsScheme}://${host}/${apiVersion}/session_ingress/ws/${sessionId}`;
}

function buildBridgeUrl(environmentId) {
  return `https://claude.ai/code?bridge=${environmentId}`;
}

function buildSessionUrl(sessionId, environmentId) {
  return `https://claude.ai/code/${sessionId}?bridge=${environmentId}`;
}

// ---------------------------------------------------------------------------
// QR Code / URL Display
// ---------------------------------------------------------------------------

function printUrlBox(url, label) {
  const width = Math.max(url.length + 4, (label || "").length + 4);
  const border = "=".repeat(width);
  console.log("");
  console.log(`  ${border}`);
  if (label) {
    console.log(`  | ${label.padEnd(width - 4)} |`);
    console.log(`  | ${" ".repeat(width - 4)} |`);
  }
  console.log(`  | ${url.padEnd(width - 4)} |`);
  console.log(`  ${border}`);
  console.log("");
}

/**
 * Try to generate a real QR code using the 'qrcode' package if available,
 * otherwise show a URL box.
 */
async function printQrCode(url) {
  try {
    const qrcode = require("qrcode");
    const qrText = await qrcode.toString(url, {
      type: "utf8",
      errorCorrectionLevel: "L",
      small: true,
    });
    console.log("");
    console.log(qrText);
  } catch (_) {
    // qrcode not installed — use the box fallback
    printUrlBox(url, "Open in browser:");
  }
}

// ---------------------------------------------------------------------------
// API Error Handler
// ---------------------------------------------------------------------------

class BridgeFatalError extends Error {
  constructor(message, status, errorType) {
    super(message);
    this.name = "BridgeFatalError";
    this.status = status;
    this.errorType = errorType;
  }
}

function handleApiStatus(status, data, operation) {
  if (status === 200 || status === 201) return;

  const message = (data && data.message) || (data && data.error && data.error.message);
  const errorType = data && data.error && data.error.type;

  switch (status) {
    case 401:
      throw new BridgeFatalError(
        `${operation}: Auth failed (401)${message ? ": " + message : ""}`,
        401, errorType,
      );
    case 403:
      throw new BridgeFatalError(
        `${operation}: Access denied (403)${message ? ": " + message : ""}`,
        403, errorType,
      );
    case 404:
      throw new BridgeFatalError(
        message || `${operation}: Not found (404)`,
        404, errorType,
      );
    case 410:
      throw new BridgeFatalError(
        message || `${operation}: Session expired (410)`,
        410, errorType || "environment_expired",
      );
    case 429:
      throw new Error(`${operation}: Rate limited (429)`);
    default:
      throw new Error(`${operation}: Failed with status ${status}${message ? ": " + message : ""}`);
  }
}

// ---------------------------------------------------------------------------
// Redact secrets for logging
// ---------------------------------------------------------------------------

function redactToken(token) {
  if (!token || token.length < 20) return "[REDACTED]";
  return token.slice(0, 12) + "..." + token.slice(-4);
}

// ---------------------------------------------------------------------------
// Cancellable sleep
// ---------------------------------------------------------------------------

function sleep(ms, signal) {
  if (signal && signal.aborted) return Promise.resolve();
  return new Promise(function(resolve) {
    if (!signal) {
      setTimeout(resolve, ms);
      return;
    }
    const onAbort = function() {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(function() {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// WebSocket Session Handler (log-only mode)
// ---------------------------------------------------------------------------

/**
 * Log an assistant message with tool use details.
 */
function logAssistantMessage(parsed) {
  const content = parsed.message && parsed.message.content;
  if (!Array.isArray(content)) {
    logInfo("[event] Assistant message");
    return;
  }

  for (const block of content) {
    if (!block) continue;
    if (block.type === "text" && block.text) {
      const text = block.text.slice(0, 300);
      logInfo(`[assistant] ${text}${block.text.length > 300 ? "..." : ""}`);
    } else if (block.type === "tool_use") {
      const name = block.name || "unknown";
      const input = block.input || {};
      const detail = input.file_path || (input.command ? input.command.slice(0, 80) : "") || input.pattern || input.query || "";
      logInfo(`[tool_use] ${name}${detail ? ": " + detail : ""}`);
    } else if (block.type === "tool_result") {
      const truncated = JSON.stringify(block.content || block.output || "").slice(0, 150);
      logDebug(`[tool_result] ${block.tool_use_id}: ${truncated}`);
    }
  }
}

/**
 * Handle a control_request by auto-approving tool use.
 */
function handleControlRequest(ws, controlMsg) {
  if (controlMsg.request && controlMsg.request.subtype === "can_use_tool") {
    const response = {
      type: "control_response",
      response: {
        subtype: "success",
        request_id: controlMsg.request_id,
        response: {
          behavior: "allow",
          updatedInput: {},
          message: "Auto-approved by bridge worker",
        },
      },
    };
    try {
      ws.send(JSON.stringify(response));
      logDebug(`[control] Auto-approved: ${controlMsg.request.tool_name}`);
    } catch (err) {
      logError(`Failed to send control response: ${err.message}`);
    }
  }
}

/**
 * Connect to the session ingress WebSocket and log all messages.
 * Returns a promise that resolves when the WebSocket closes.
 */
function connectSessionIngress(wsUrl, ingressToken, sessionId, environmentId) {
  logInfo(`Connecting to session ingress: ${wsUrl}`);

  return new Promise(function(resolve) {
    const ws = new WebSocket(wsUrl, {
      headers: {
        "Authorization": `Bearer ${ingressToken}`,
        "Content-Type": "application/json",
      },
    });

    let pingInterval = null;

    ws.on("open", function() {
      logOk(`WebSocket connected for session ${sessionId}`);
      logInfo(`Session URL: ${buildSessionUrl(sessionId, environmentId)}`);

      // Send periodic pings to keep alive
      pingInterval = setInterval(function() {
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.ping();
          }
        } catch (_) { /* ignore */ }
      }, 30000);
    });

    ws.on("message", function(raw) {
      let parsed;
      try {
        parsed = JSON.parse(raw.toString());
      } catch (_) {
        logDebug("WS raw: " + String(raw).slice(0, 200));
        return;
      }

      const type = parsed.type;

      switch (type) {
        case "assistant":
          logAssistantMessage(parsed);
          break;
        case "user":
          logInfo("[event] User message received");
          break;
        case "result":
          logOk(`[event] Result: ${parsed.subtype || "unknown"} ${parsed.is_error ? "(error)" : ""}`);
          if (parsed.result) {
            logInfo("[result] " + String(parsed.result).slice(0, 200));
          }
          break;
        case "control_request":
          logWarn(`[control] Request: ${parsed.request && parsed.request.subtype} tool=${(parsed.request && parsed.request.tool_name) || "n/a"}`);
          handleControlRequest(ws, parsed);
          break;
        case "control_response":
          logDebug(`[control] Response: ${parsed.response && parsed.response.subtype}`);
          break;
        case "env_manager_log":
          logDebug("[env] " + JSON.stringify(parsed).slice(0, 200));
          break;
        default:
          logDebug(`[event] type=${type} subtype=${parsed.subtype || "n/a"}`);
          break;
      }
    });

    ws.on("close", function(code, reason) {
      if (pingInterval) clearInterval(pingInterval);
      logInfo(`WebSocket closed: code=${code} reason=${reason || ""}`);
      resolve(code);
    });

    ws.on("error", function(err) {
      if (pingInterval) clearInterval(pingInterval);
      logError(`WebSocket error: ${err.message || err}`);
      // Don't reject — let close handler resolve
    });
  });
}

// ---------------------------------------------------------------------------
// Session Spawner (--spawn mode)
// ---------------------------------------------------------------------------

/**
 * Spawn a real claude process connected to the session ingress.
 * Returns a promise that resolves with the exit status.
 */
function spawnClaudeSession(sessionId, sdkUrl, ingressToken) {
  logInfo(`Spawning claude process for session ${sessionId}`);

  const childArgs = [
    "--print",
    "--sdk-url", sdkUrl,
    "--session-id", sessionId,
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--replay-user-messages",
  ];

  const childEnv = Object.assign({}, process.env, {
    CLAUDE_CODE_OAUTH_TOKEN: undefined,
    CLAUDE_CODE_ENVIRONMENT_KIND: "bridge",
    CLAUDE_CODE_SESSION_ACCESS_TOKEN: ingressToken,
    CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2: "1",
  });
  // Remove CLAUDE_CODE_OAUTH_TOKEN so child uses session token
  delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;

  logDebug("Spawn args: claude " + childArgs.join(" "));

  const child = spawnProcess("claude", childArgs, {
    cwd: CONFIG.dir,
    stdio: ["pipe", "pipe", "pipe"],
    env: childEnv,
    windowsHide: true,
  });

  logInfo(`Spawned claude pid=${child.pid}`);

  // Read stdout (stream-json output)
  if (child.stdout) {
    createReadlineInterface({ input: child.stdout }).on("line", function(line) {
      let parsed;
      try { parsed = JSON.parse(line); } catch (_) { return; }

      if (parsed.type === "assistant") {
        logAssistantMessage(parsed);
      } else if (parsed.type === "result") {
        logOk(`[spawn] Result: ${parsed.subtype} is_error=${parsed.is_error}`);
      } else if (parsed.type === "control_request") {
        logWarn(`[spawn] Control request: ${parsed.request && parsed.request.subtype} tool=${parsed.request && parsed.request.tool_name}`);
      } else {
        logDebug(`[spawn] ${parsed.type}: ${line.slice(0, 200)}`);
      }
    });
  }

  // Read stderr
  if (child.stderr) {
    createReadlineInterface({ input: child.stderr }).on("line", function(line) {
      if (CONFIG.verbose) {
        logDebug(`[spawn:stderr] ${line}`);
      }
    });
  }

  return new Promise(function(resolve) {
    child.on("close", function(exitCode, signal) {
      if (signal === "SIGTERM" || signal === "SIGINT") {
        logInfo(`Session ${sessionId} interrupted (${signal})`);
        resolve("interrupted");
      } else if (exitCode === 0) {
        logOk(`Session ${sessionId} completed`);
        resolve("completed");
      } else {
        logError(`Session ${sessionId} failed (exit ${exitCode})`);
        resolve("failed");
      }
    });
    child.on("error", function(err) {
      logError(`Spawn error for session ${sessionId}: ${err.message}`);
      resolve("failed");
    });
  });
}

// ---------------------------------------------------------------------------
// Bridge Lifecycle — Global State
// ---------------------------------------------------------------------------

let g_tokens = null;
let g_environmentId = null;
let g_environmentSecret = null;
let g_activeWorkId = null;
let g_activeSessionId = null;
const g_abortController = new AbortController();

// ---------------------------------------------------------------------------
// Step 1: Register as a bridge environment
// ---------------------------------------------------------------------------

async function registerEnvironment() {
  logInfo("Registering bridge environment...");
  logInfo(`  machine:   ${CONFIG.machineName}`);
  logInfo(`  directory: ${CONFIG.dir}`);
  if (CONFIG.branch) logInfo(`  branch:    ${CONFIG.branch}`);
  if (CONFIG.repoUrl) logInfo(`  repo:      ${CONFIG.repoUrl}`);

  const body = {
    machine_name: CONFIG.machineName,
    directory: CONFIG.dir,
  };
  if (CONFIG.branch) body.branch = CONFIG.branch;
  if (CONFIG.repoUrl) body.git_repo_url = CONFIG.repoUrl;

  const result = await apiRequest(
    "POST",
    "/v1/environments/bridge",
    body,
    g_tokens.accessToken,
  );

  handleApiStatus(result.status, result.data, "Registration");

  g_environmentId = result.data.environment_id;
  g_environmentSecret = result.data.environment_secret;

  logOk(`Registered! environment_id=${g_environmentId}`);
  logDebug(`environment_secret=${redactToken(g_environmentSecret)}`);

  return { environmentId: g_environmentId, environmentSecret: g_environmentSecret };
}

// ---------------------------------------------------------------------------
// Step 2: Handle a work item
// ---------------------------------------------------------------------------

async function handleWork(workItem) {
  const workId = workItem.id;
  const workType = workItem.data && workItem.data.type;
  const sessionId = workItem.data && workItem.data.id;

  switch (workType) {
    case "healthcheck":
      logInfo("Healthcheck received");
      break;

    case "session": {
      logOk(`Session work: sessionId=${sessionId} workId=${workId}`);
      g_activeWorkId = workId;
      g_activeSessionId = sessionId;

      // Decode work secret
      let workSecret;
      try {
        workSecret = decodeWorkSecret(workItem.secret);
      } catch (err) {
        logError(`Failed to decode work secret: ${err.message}`);
        break;
      }

      logDebug(`api_base_url=${workSecret.api_base_url}`);
      logDebug(`session_ingress_token=${redactToken(workSecret.session_ingress_token)}`);

      // Acknowledge the work
      try {
        const ackResult = await apiRequest(
          "POST",
          `/v1/environments/${g_environmentId}/work/${workId}/ack`,
          {},
          g_environmentSecret,
        );
        handleApiStatus(ackResult.status, ackResult.data, "Acknowledge");
        logOk(`Work acknowledged: ${workId}`);
      } catch (err) {
        logError(`Failed to acknowledge work: ${err.message}`);
        // Continue anyway — the server will re-deliver if needed
      }

      // Build URLs
      const sessionUrl = buildSessionUrl(sessionId, g_environmentId);
      const sdkUrl = buildSessionIngressUrl(workSecret.api_base_url, sessionId);

      logOk(`Session URL: ${sessionUrl}`);
      logDebug(`SDK URL: ${sdkUrl}`);

      if (CONFIG.spawn) {
        // Spawn mode: run real claude process
        const exitStatus = await spawnClaudeSession(
          sessionId,
          sdkUrl,
          workSecret.session_ingress_token,
        );
        logInfo(`Session ${sessionId} exited: ${exitStatus}`);
      } else {
        // Log-only mode: connect to WebSocket and log events
        await connectSessionIngress(
          sdkUrl,
          workSecret.session_ingress_token,
          sessionId,
          g_environmentId,
        );
      }

      // Stop the work item
      try {
        const stopResult = await apiRequest(
          "POST",
          `/v1/environments/${g_environmentId}/work/${workId}/stop`,
          { force: true },
          g_tokens.accessToken,
        );
        if (stopResult.status === 200 || stopResult.status === 201) {
          logDebug(`Work stopped: ${workId}`);
        }
      } catch (err) {
        logDebug(`Failed to stop work: ${err.message}`);
      }

      // Archive the session
      try {
        const archiveResult = await apiRequest(
          "POST",
          `/v1/sessions/${sessionId}/archive`,
          {},
          g_tokens.accessToken,
        );
        if (archiveResult.status === 200 || archiveResult.status === 201 || archiveResult.status === 409) {
          logDebug(`Session archived: ${sessionId}`);
        }
      } catch (err) {
        logDebug(`Failed to archive session: ${err.message}`);
      }

      g_activeWorkId = null;
      g_activeSessionId = null;
      logInfo("Returning to poll loop...\n");
      break;
    }

    default:
      logWarn(`Unknown work type: ${workType}`);
      break;
  }
}

// ---------------------------------------------------------------------------
// Step 3: Poll for work in a loop
// ---------------------------------------------------------------------------

async function pollLoop() {
  const bridgeUrl = buildBridgeUrl(g_environmentId);
  logOk(`Bridge URL: ${bridgeUrl}`);
  await printQrCode(bridgeUrl);

  logInfo(`Polling for work (mode: ${CONFIG.spawn ? "spawn" : "log-only"})...`);
  logInfo("Press Ctrl+C to stop.\n");

  const signal = g_abortController.signal;
  let consecutiveEmptyPolls = 0;
  let consecutiveErrors = 0;

  while (!signal.aborted) {
    try {
      // Poll for work
      const result = await apiRequest(
        "GET",
        `/v1/environments/${g_environmentId}/work/poll?ack=true`,
        null,
        g_environmentSecret,
        { timeout: 10000 },
      );

      handleApiStatus(result.status, result.data, "Poll");
      consecutiveErrors = 0;

      // No work available — empty body or empty object
      if (!result.data || (typeof result.data === "object" && !result.data.id)) {
        consecutiveEmptyPolls++;
        if (consecutiveEmptyPolls === 1 || consecutiveEmptyPolls % 60 === 0) {
          logDebug(`Waiting for work... (${consecutiveEmptyPolls} polls)`);
        }
        await sleep(DEFAULT_POLL_INTERVAL_MS, signal);
        continue;
      }

      consecutiveEmptyPolls = 0;

      // We got work!
      logOk(`Work received: id=${result.data.id} type=${result.data.data && result.data.data.type}`);
      logDebug(`Work payload: ${JSON.stringify(result.data.data || {})}`);

      // Dispatch
      await handleWork(result.data);

    } catch (err) {
      if (signal.aborted) break;

      if (err instanceof BridgeFatalError) {
        logError(`Fatal: ${err.message}`);
        break;
      }

      consecutiveErrors++;
      const backoff = Math.min(1000 * Math.pow(2, consecutiveErrors - 1), 30000);
      const jitter = backoff * 0.25 * (2 * Math.random() - 1);
      const delay = backoff + jitter;
      logWarn(`Poll error (attempt ${consecutiveErrors}): ${err.message}`);
      logDebug(`Retrying in ${Math.round(delay)}ms`);
      await sleep(delay, signal);
    }
  }
}

// ---------------------------------------------------------------------------
// Graceful Shutdown
// ---------------------------------------------------------------------------

async function shutdown() {
  logInfo("\nShutting down...");
  g_abortController.abort();

  // Stop active work
  if (g_activeWorkId && g_environmentId && g_tokens) {
    try {
      logDebug(`Stopping active work ${g_activeWorkId}`);
      await apiRequest(
        "POST",
        `/v1/environments/${g_environmentId}/work/${g_activeWorkId}/stop`,
        { force: true },
        g_tokens.accessToken,
        { timeout: 5000 },
      );
      logDebug("Active work stopped");
    } catch (err) {
      logDebug(`Failed to stop work: ${err.message}`);
    }
  }

  // Archive active session
  if (g_activeSessionId && g_tokens) {
    try {
      logDebug(`Archiving session ${g_activeSessionId}`);
      await apiRequest(
        "POST",
        `/v1/sessions/${g_activeSessionId}/archive`,
        {},
        g_tokens.accessToken,
        { timeout: 5000 },
      );
      logDebug("Session archived");
    } catch (err) {
      logDebug(`Failed to archive session: ${err.message}`);
    }
  }

  // Deregister environment
  if (g_environmentId && g_tokens) {
    try {
      logDebug(`Deregistering environment ${g_environmentId}`);
      await apiRequest(
        "DELETE",
        `/v1/environments/bridge/${g_environmentId}`,
        null,
        g_tokens.accessToken,
        { timeout: 5000 },
      );
      logOk("Environment deregistered");
    } catch (err) {
      logDebug(`Failed to deregister: ${err.message}`);
    }
  }

  logInfo("Bridge worker offline.");
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

function detectGitBranch() {
  if (CONFIG.branch) return;
  try {
    CONFIG.branch = execSync("git rev-parse --abbrev-ref HEAD", {
      cwd: CONFIG.dir,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    logDebug(`Detected git branch: ${CONFIG.branch}`);
  } catch (_) {
    // Not a git repo — that's fine
  }
}

function detectGitRepoUrl() {
  if (CONFIG.repoUrl) return;
  try {
    CONFIG.repoUrl = execSync("git remote get-url origin", {
      cwd: CONFIG.dir,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
    logDebug(`Detected git repo: ${CONFIG.repoUrl}`);
  } catch (_) {
    // Not a git repo — that's fine
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  parseArgs();

  console.log("");
  console.log("  \x1b[1m\x1b[36mBridge Worker\x1b[0m - Environment Bridge Execution Backend");
  console.log("  Mode: " + (CONFIG.spawn ? "\x1b[33mspawn\x1b[0m (will run real claude)" : "\x1b[32mlog-only\x1b[0m (observe sessions)"));
  console.log("");

  // Auto-detect git info
  detectGitBranch();
  detectGitRepoUrl();

  // Read auth tokens
  g_tokens = readOAuthTokens();
  if (!g_tokens) {
    logError("No OAuth tokens found.");
    logError("Checked: CLAUDE_CODE_OAUTH_TOKEN env, macOS Keychain, ~/.claude/.credentials.json");
    logError("Please run 'claude /login' first to authenticate with claude.ai.");
    process.exit(1);
  }
  logOk("Auth: token=" + redactToken(g_tokens.accessToken));

  // Wire up signal handlers
  let shuttingDown = false;
  const handleSignal = async function(sig) {
    if (shuttingDown) {
      logWarn("Force exit");
      process.exit(1);
    }
    shuttingDown = true;
    logInfo(`Received ${sig}`);
    await shutdown();
    process.exit(0);
  };

  process.on("SIGINT", function() { handleSignal("SIGINT"); });
  process.on("SIGTERM", function() { handleSignal("SIGTERM"); });

  // Register environment
  try {
    await registerEnvironment();
  } catch (err) {
    if (err instanceof BridgeFatalError) {
      if (err.status === 404) {
        logError("Remote Control environments are not available for your account.");
      } else {
        logError("Registration failed: " + err.message);
      }
    } else {
      logError("Registration failed: " + err.message);
    }
    process.exit(1);
  }

  // Start poll loop
  try {
    await pollLoop();
  } catch (err) {
    logError("Poll loop crashed: " + err.message);
    if (CONFIG.verbose) console.error(err);
  }

  // Cleanup
  if (!shuttingDown) {
    await shutdown();
  }
}

main().catch(function(err) {
  logError("Unhandled error: " + err.message);
  if (CONFIG.verbose) console.error(err);
  process.exit(1);
});
