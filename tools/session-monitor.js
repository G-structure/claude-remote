#!/usr/bin/env node
/**
 * session-monitor.js — Claude Code Remote Session Monitor
 *
 * A self-contained CLI tool for listing, watching, and interacting with
 * Claude Code remote sessions via the Sessions REST API and WebSocket.
 *
 * Auth: reads from ~/.claude/.credentials.json (plaintext fallback path)
 *       or CLAUDE_CODE_OAUTH_TOKEN env var.
 *
 * Usage:
 *   node tools/session-monitor.js list                  # list all sessions
 *   node tools/session-monitor.js watch <id>            # watch session events live
 *   node tools/session-monitor.js send <id> "message"   # send a user message
 *   node tools/session-monitor.js interrupt <id>        # interrupt running session
 *   node tools/session-monitor.js archive <id>          # archive session
 *   node tools/session-monitor.js info <id>             # show session details
 *   node tools/session-monitor.js events <id>           # fetch all session events
 *
 * Dependencies: Node.js built-ins + `ws` (npm install ws)
 */

"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const https = require("https");
const http = require("http");
const { URL } = require("url");

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const BASE_API_URL =
  process.env.CLAUDE_CODE_BASE_URL || "https://api.anthropic.com";
const BETA_HEADER = "ccr-byoc-2025-07-29";
const API_VERSION = "2023-06-01";

// ANSI color helpers
const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
};

// ---------------------------------------------------------------------------
// Auth — read credentials
// ---------------------------------------------------------------------------

/**
 * Load the OAuth access token. Priority:
 *   1. CLAUDE_CODE_OAUTH_TOKEN env var
 *   2. ~/.claude/.credentials.json (plaintext fallback)
 */
function loadAccessToken() {
  // 1. Env var
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return process.env.CLAUDE_CODE_OAUTH_TOKEN;
  }

  // 2. Plaintext credentials file
  const configDir =
    process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  const credPath = path.join(configDir, ".credentials.json");
  try {
    const raw = fs.readFileSync(credPath, "utf8");
    const data = JSON.parse(raw);
    const token = data?.claudeAiOauth?.accessToken;
    if (token) return token;
  } catch {
    // fall through
  }

  return null;
}

/**
 * Fetch the organization UUID from the /api/oauth/profile endpoint.
 */
async function fetchOrgUUID(accessToken) {
  // Check env override first
  if (process.env.CLAUDE_ORG_UUID) {
    return process.env.CLAUDE_ORG_UUID;
  }

  const data = await apiRequest("GET", "/api/oauth/profile", null, {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  });

  return data?.organization?.uuid ?? null;
}

// ---------------------------------------------------------------------------
// HTTP helpers — zero-dependency (built-in https/http)
// ---------------------------------------------------------------------------

/**
 * Make an HTTP/HTTPS request to the API. Returns parsed JSON body.
 */
function apiRequest(method, apiPath, body, extraHeaders = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const fullUrl = `${BASE_API_URL}${apiPath}`;
    const url = new URL(fullUrl);
    const isHttps = url.protocol === "https:";
    const transport = isHttps ? https : http;

    const options = {
      hostname: url.hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: url.pathname + url.search,
      method,
      headers: {
        ...extraHeaders,
        "User-Agent": "session-monitor/1.0",
      },
      timeout: timeoutMs,
    };

    let payload = null;
    if (body !== null && body !== undefined) {
      payload = typeof body === "string" ? body : JSON.stringify(body);
      options.headers["Content-Length"] = Buffer.byteLength(payload);
    }

    const req = transport.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          if (res.statusCode >= 400) {
            let errMsg = `HTTP ${res.statusCode} ${res.statusMessage}`;
            try {
              const parsed = JSON.parse(data);
              const msg =
                parsed?.error?.message || parsed?.message || parsed?.detail;
              if (msg) errMsg += `: ${msg}`;
            } catch {
              if (data.length > 0 && data.length < 500) errMsg += `: ${data}`;
            }
            reject(new Error(errMsg));
            return;
          }

          if (data.length === 0) {
            resolve(null);
            return;
          }

          resolve(JSON.parse(data));
        } catch (err) {
          reject(new Error(`Failed to parse response: ${err.message}`));
        }
      });
    });

    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error(`Request timeout after ${timeoutMs}ms`));
    });

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Auth context
// ---------------------------------------------------------------------------

class AuthContext {
  constructor() {
    this.accessToken = null;
    this.orgUUID = null;
  }

  async init() {
    this.accessToken = loadAccessToken();
    if (!this.accessToken) {
      throw new Error(
        "No OAuth access token found.\n" +
          "Set CLAUDE_CODE_OAUTH_TOKEN env var, or ensure ~/.claude/.credentials.json exists.\n" +
          "Run `claude` and authenticate first."
      );
    }

    this.orgUUID = await fetchOrgUUID(this.accessToken);
    if (!this.orgUUID) {
      throw new Error(
        "Could not resolve organization UUID.\n" +
          "Set CLAUDE_ORG_UUID env var, or ensure your token has the correct scopes."
      );
    }

    return this;
  }

  /** Standard headers for session API calls */
  headers() {
    return {
      Authorization: `Bearer ${this.accessToken}`,
      "Content-Type": "application/json",
      "anthropic-version": API_VERSION,
      "anthropic-beta": BETA_HEADER,
      "x-organization-uuid": this.orgUUID,
    };
  }

  /** Make an authenticated API request */
  async request(method, apiPath, body = null, timeoutMs = 15000) {
    return apiRequest(method, apiPath, body, this.headers(), timeoutMs);
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * LIST — fetch and display all sessions
 */
async function cmdList(auth) {
  const data = await auth.request("GET", "/v1/sessions");
  const sessions = data?.data || [];

  if (sessions.length === 0) {
    console.log(`${c.dim}No sessions found.${c.reset}`);
    return;
  }

  // Sort by updated_at descending
  sessions.sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));

  console.log(
    `${c.bold}${c.cyan}Sessions${c.reset} ${c.dim}(${sessions.length} total)${c.reset}\n`
  );

  const statusColors = {
    idle: c.gray,
    working: c.yellow,
    waiting: c.magenta,
    completed: c.green,
    archived: c.dim,
    cancelled: c.red,
    rejected: c.red,
  };

  for (const s of sessions) {
    const status = s.session_status || s.status || "unknown";
    const statusColor = statusColors[status] || c.white;
    const title = s.title || "Untitled";
    const age = relativeTime(s.updated_at);

    // Extract repo info
    const gitSource = s.session_context?.sources?.find(
      (src) => src.type === "git_repository"
    );
    const repoInfo = gitSource?.url
      ? ` ${c.dim}(${parseRepoShort(gitSource.url)})${c.reset}`
      : "";

    console.log(
      `  ${statusColor}${c.bold}${padRight(status, 10)}${c.reset} ` +
        `${c.blue}${s.id.slice(0, 8)}${c.reset} ` +
        `${title}${repoInfo} ` +
        `${c.dim}${age}${c.reset}`
    );
  }
  console.log();
}

/**
 * INFO — show session details
 */
async function cmdInfo(auth, sessionId) {
  const session = await auth.request("GET", `/v1/sessions/${sessionId}`);
  if (!session) {
    console.error(`${c.red}Session not found: ${sessionId}${c.reset}`);
    process.exit(1);
  }

  console.log(`\n${c.bold}${c.cyan}Session Details${c.reset}\n`);
  console.log(`  ${c.bold}ID:${c.reset}        ${session.id}`);
  console.log(`  ${c.bold}Title:${c.reset}     ${session.title || "Untitled"}`);
  console.log(
    `  ${c.bold}Status:${c.reset}    ${colorizeStatus(session.session_status || session.status)}`
  );
  console.log(
    `  ${c.bold}Created:${c.reset}   ${new Date(session.created_at).toLocaleString()} (${relativeTime(session.created_at)})`
  );
  console.log(
    `  ${c.bold}Updated:${c.reset}   ${new Date(session.updated_at).toLocaleString()} (${relativeTime(session.updated_at)})`
  );

  // Model
  const model = session.session_context?.model;
  if (model) {
    console.log(`  ${c.bold}Model:${c.reset}     ${model}`);
  }

  // Git source
  const gitSource = session.session_context?.sources?.find(
    (src) => src.type === "git_repository"
  );
  if (gitSource) {
    console.log(`  ${c.bold}Repo:${c.reset}      ${gitSource.url}`);
    if (gitSource.revision) {
      console.log(`  ${c.bold}Branch:${c.reset}    ${gitSource.revision}`);
    }
  }

  // Git outcome
  const gitOutcome = session.session_context?.outcomes?.find(
    (o) => o.type === "git_repository"
  );
  if (gitOutcome?.git_info?.branches?.length > 0) {
    console.log(
      `  ${c.bold}Output:${c.reset}    ${gitOutcome.git_info.branches.join(", ")}`
    );
  }

  // Environment
  if (session.environment_id) {
    console.log(`  ${c.bold}Env ID:${c.reset}    ${session.environment_id}`);
  }

  // Permission mode
  if (session.permission_mode) {
    console.log(`  ${c.bold}Perms:${c.reset}     ${session.permission_mode}`);
  }

  console.log();
}

/**
 * EVENTS — fetch all events for a session
 */
async function cmdEvents(auth, sessionId) {
  const data = await auth.request(
    "GET",
    `/v1/sessions/${sessionId}/events`,
    null,
    30000
  );

  const events = data?.data || [];
  if (events.length === 0) {
    console.log(
      `${c.dim}No events found for session ${sessionId}.${c.reset}`
    );
    return;
  }

  console.log(
    `\n${c.bold}${c.cyan}Events${c.reset} ${c.dim}(${events.length} total)${c.reset}\n`
  );

  for (const event of events) {
    // Skip internal event types
    if (event.type === "env_manager_log" || event.type === "control_response") {
      continue;
    }
    printEvent(event);
  }
}

/**
 * WATCH — subscribe to real-time session events via WebSocket
 */
async function cmdWatch(auth, sessionId) {
  let WebSocket;
  try {
    WebSocket = require("ws");
  } catch {
    console.error(
      `${c.red}Error: 'ws' package is required for WebSocket support.${c.reset}\n` +
        `Install it with: npm install ws`
    );
    process.exit(1);
  }

  const wsHost = BASE_API_URL.replace("https://", "wss://").replace(
    "http://",
    "ws://"
  );
  const wsUrl = `${wsHost}/v1/sessions/ws/${sessionId}/subscribe?organization_uuid=${auth.orgUUID}`;

  console.log(
    `${c.bold}${c.cyan}Watching session${c.reset} ${c.blue}${sessionId.slice(0, 8)}...${c.reset}`
  );
  console.log(`${c.dim}Press Ctrl+C to stop.${c.reset}\n`);

  let reconnectAttempts = 0;
  const MAX_RECONNECTS = 5;
  const RECONNECT_DELAY = 2000;
  const PING_INTERVAL = 30000;
  let pingTimer = null;
  let shouldReconnect = true;

  function connect() {
    const socket = new WebSocket(wsUrl, {
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        "anthropic-version": API_VERSION,
      },
    });

    socket.on("open", () => {
      reconnectAttempts = 0;
      console.log(
        `${c.green}Connected${c.reset} ${c.dim}${new Date().toLocaleTimeString()}${c.reset}`
      );

      // Start ping keep-alive
      pingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          try {
            socket.ping();
          } catch {
            // swallow
          }
        }
      }, PING_INTERVAL);
    });

    socket.on("message", (rawData) => {
      const str = rawData.toString();
      try {
        const msg = JSON.parse(str);
        if (msg && typeof msg === "object" && msg.type) {
          printEvent(msg);
        }
      } catch {
        console.log(`${c.dim}[raw]${c.reset} ${str.slice(0, 200)}`);
      }
    });

    socket.on("pong", () => {
      // keep-alive acknowledged
    });

    socket.on("error", (err) => {
      console.error(`${c.red}WebSocket error: ${err.message}${c.reset}`);
    });

    socket.on("close", (code, reason) => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }

      const reasonStr = reason ? reason.toString() : "";
      console.log(
        `${c.yellow}Disconnected${c.reset} ${c.dim}code=${code} ${reasonStr}${c.reset}`
      );

      // Permanent close codes — do not reconnect
      if (code === 4001 || code === 4003) {
        console.log(
          `${c.red}Permanent close (code ${code}). Not reconnecting.${c.reset}`
        );
        process.exit(0);
      }

      if (shouldReconnect && reconnectAttempts < MAX_RECONNECTS) {
        reconnectAttempts++;
        console.log(
          `${c.dim}Reconnecting (${reconnectAttempts}/${MAX_RECONNECTS}) in ${RECONNECT_DELAY}ms...${c.reset}`
        );
        setTimeout(connect, RECONNECT_DELAY);
      } else if (reconnectAttempts >= MAX_RECONNECTS) {
        console.error(
          `${c.red}Max reconnection attempts reached. Exiting.${c.reset}`
        );
        process.exit(1);
      }
    });

    // Clean shutdown on Ctrl+C
    const sigHandler = () => {
      shouldReconnect = false;
      console.log(`\n${c.dim}Closing...${c.reset}`);
      socket.close();
      process.exit(0);
    };
    process.removeAllListeners("SIGINT");
    process.on("SIGINT", sigHandler);
  }

  connect();

  // Keep the process alive indefinitely
  await new Promise(() => {});
}

/**
 * SEND — send a user message to a session
 */
async function cmdSend(auth, sessionId, message) {
  const payload = {
    events: [
      {
        uuid: crypto.randomUUID(),
        session_id: sessionId,
        type: "user",
        parent_tool_use_id: null,
        message: { role: "user", content: message },
      },
    ],
  };

  await auth.request("POST", `/v1/sessions/${sessionId}/events`, payload);
  console.log(
    `${c.green}Message sent${c.reset} to session ${c.blue}${sessionId.slice(0, 8)}...${c.reset}`
  );
}

/**
 * INTERRUPT — send an interrupt control_request via WebSocket.
 *
 * We connect briefly, send the interrupt, wait for acknowledgment, then disconnect.
 */
async function cmdInterrupt(auth, sessionId) {
  let WebSocket;
  try {
    WebSocket = require("ws");
  } catch {
    console.error(
      `${c.red}Error: 'ws' package is required for interrupt.${c.reset}\n` +
        `Install it with: npm install ws`
    );
    process.exit(1);
  }

  const wsHost = BASE_API_URL.replace("https://", "wss://").replace(
    "http://",
    "ws://"
  );
  const wsUrl = `${wsHost}/v1/sessions/ws/${sessionId}/subscribe?organization_uuid=${auth.orgUUID}`;

  console.log(
    `${c.yellow}Interrupting${c.reset} session ${c.blue}${sessionId.slice(0, 8)}...${c.reset}`
  );

  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl, {
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        "anthropic-version": API_VERSION,
      },
    });

    const timeout = setTimeout(() => {
      socket.close();
      reject(new Error("Interrupt timed out after 10s"));
    }, 10000);

    socket.on("open", () => {
      const envelope = {
        type: "control_request",
        request_id: crypto.randomUUID(),
        request: { subtype: "interrupt" },
      };
      socket.send(JSON.stringify(envelope));
      console.log(`${c.green}Interrupt signal sent.${c.reset}`);

      // Wait briefly for acknowledgment, then close
      setTimeout(() => {
        clearTimeout(timeout);
        socket.close();
        resolve();
      }, 1500);
    });

    socket.on("message", (rawData) => {
      const str = rawData.toString();
      try {
        const msg = JSON.parse(str);
        if (msg.type === "control_response") {
          console.log(
            `${c.dim}Received control response: ${msg.response?.subtype || "unknown"}${c.reset}`
          );
        }
      } catch {
        // ignore
      }
    });

    socket.on("error", (err) => {
      clearTimeout(timeout);
      reject(new Error(`WebSocket error: ${err.message}`));
    });
  });
}

/**
 * ARCHIVE — archive (soft-delete) a session
 */
async function cmdArchive(auth, sessionId) {
  await auth.request("POST", `/v1/sessions/${sessionId}/archive`, {}, 10000);
  console.log(
    `${c.green}Archived${c.reset} session ${c.blue}${sessionId.slice(0, 8)}...${c.reset}`
  );
}

// ---------------------------------------------------------------------------
// Event display helpers
// ---------------------------------------------------------------------------

function printEvent(event) {
  const timestamp = event.created_at
    ? `${c.dim}${new Date(event.created_at).toLocaleTimeString()}${c.reset} `
    : "";

  switch (event.type) {
    case "user": {
      const content = extractContent(event.message?.content);
      console.log(`${timestamp}${c.bold}${c.blue}USER${c.reset} ${content}`);
      break;
    }

    case "assistant": {
      const blocks = event.message?.content;
      if (Array.isArray(blocks)) {
        for (const block of blocks) {
          if (block.type === "text") {
            console.log(
              `${timestamp}${c.bold}${c.green}ASSISTANT${c.reset} ${block.text}`
            );
          } else if (block.type === "tool_use") {
            console.log(
              `${timestamp}${c.bold}${c.magenta}TOOL_USE${c.reset} ` +
                `${c.cyan}${block.name}${c.reset} ` +
                `${c.dim}id=${block.id?.slice(0, 12)}...${c.reset}`
            );
            if (block.input) {
              const inputStr = JSON.stringify(block.input);
              const truncated =
                inputStr.length > 200
                  ? inputStr.slice(0, 200) + "..."
                  : inputStr;
              console.log(`  ${c.dim}input: ${truncated}${c.reset}`);
            }
          } else if (block.type === "thinking") {
            const thinkingText = block.thinking || "";
            const truncated =
              thinkingText.length > 300
                ? thinkingText.slice(0, 300) + "..."
                : thinkingText;
            console.log(
              `${timestamp}${c.dim}${c.yellow}THINKING${c.reset} ${c.dim}${truncated}${c.reset}`
            );
          }
        }
      } else if (typeof blocks === "string") {
        console.log(
          `${timestamp}${c.bold}${c.green}ASSISTANT${c.reset} ${blocks}`
        );
      }
      break;
    }

    case "tool_result": {
      const content = extractContent(event.message?.content);
      const truncated =
        content.length > 300 ? content.slice(0, 300) + "..." : content;
      const isError = event.message?.is_error || event.is_error;
      const label = isError
        ? `${c.bold}${c.red}TOOL_ERROR${c.reset}`
        : `${c.bold}${c.yellow}TOOL_RESULT${c.reset}`;
      console.log(`${timestamp}${label} ${truncated}`);
      break;
    }

    case "result": {
      const stopReason = event.stop_reason || "";
      const cost = event.total_cost_usd
        ? `$${event.total_cost_usd.toFixed(4)}`
        : "";
      const duration = event.duration_ms
        ? `${(event.duration_ms / 1000).toFixed(1)}s`
        : "";
      const isError = event.is_error;
      const subtype = event.subtype || "";

      let resultText = "";
      if (typeof event.result === "string" && event.result.length > 0) {
        resultText =
          event.result.length > 300
            ? event.result.slice(0, 300) + "..."
            : event.result;
      }

      console.log(
        `${timestamp}${c.bold}${isError ? c.red : c.green}RESULT${c.reset} ` +
          `${c.dim}${subtype} stop=${stopReason} ${duration} ${cost}${c.reset}`
      );
      if (resultText) {
        console.log(`  ${resultText}`);
      }
      break;
    }

    case "control_request": {
      const subtype = event.request?.subtype || "unknown";
      console.log(
        `${timestamp}${c.bold}${c.magenta}CTRL_REQ${c.reset} ${subtype} ` +
          `${c.dim}id=${event.request_id?.slice(0, 12)}...${c.reset}`
      );
      if (subtype === "can_use_tool") {
        console.log(
          `  ${c.dim}tool: ${event.request?.tool_name || "?"}${c.reset}`
        );
      }
      break;
    }

    case "control_response": {
      const subtype = event.response?.subtype || "unknown";
      console.log(
        `${timestamp}${c.bold}${c.magenta}CTRL_RES${c.reset} ${subtype} ` +
          `${c.dim}req=${event.response?.request_id?.slice(0, 12)}...${c.reset}`
      );
      break;
    }

    case "system": {
      const content = extractContent(event.message?.content);
      console.log(
        `${timestamp}${c.bold}${c.gray}SYSTEM${c.reset} ${content}`
      );
      break;
    }

    default: {
      // Unknown event type — print a summary
      const summary = JSON.stringify(event).slice(0, 200);
      console.log(
        `${timestamp}${c.dim}[${event.type}]${c.reset} ${summary}`
      );
    }
  }
}

function extractContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block.type === "text") return block.text;
        if (block.type === "tool_result") return "[tool_result]";
        return `[${block.type || "?"}]`;
      })
      .join(" ");
  }
  if (content && typeof content === "object") {
    return JSON.stringify(content).slice(0, 200);
  }
  return "";
}

// ---------------------------------------------------------------------------
// Formatting utilities
// ---------------------------------------------------------------------------

function colorizeStatus(status) {
  const colors = {
    idle: c.gray,
    working: `${c.bold}${c.yellow}`,
    waiting: `${c.bold}${c.magenta}`,
    completed: `${c.bold}${c.green}`,
    archived: c.dim,
    cancelled: c.red,
    rejected: c.red,
  };
  return `${colors[status] || c.white}${status}${c.reset}`;
}

function relativeTime(isoString) {
  if (!isoString) return "";
  const now = Date.now();
  const then = new Date(isoString).getTime();
  const diffMs = now - then;

  if (diffMs < 0) return "in the future";

  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return `${seconds}s ago`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function padRight(str, len) {
  return str.length >= len ? str : str + " ".repeat(len - str.length);
}

function parseRepoShort(url) {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname
      .replace(/^\//, "")
      .replace(/\.git$/, "")
      .split("/");
    if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  } catch {
    // not a URL
  }
  return url;
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

function printUsage() {
  console.log(`
${c.bold}session-monitor${c.reset} -- Claude Code Remote Session Monitor

${c.bold}Usage:${c.reset}
  node session-monitor.js ${c.cyan}<command>${c.reset} [args]

${c.bold}Commands:${c.reset}
  ${c.cyan}list${c.reset}                    List all sessions
  ${c.cyan}info${c.reset}     <session-id>   Show session details
  ${c.cyan}events${c.reset}   <session-id>   Fetch all session events
  ${c.cyan}watch${c.reset}    <session-id>   Watch session events in real-time (WebSocket)
  ${c.cyan}send${c.reset}     <session-id> "message"
                           Send a user message to a session
  ${c.cyan}interrupt${c.reset} <session-id>  Interrupt a running session
  ${c.cyan}archive${c.reset}  <session-id>   Archive (soft-delete) a session

${c.bold}Environment:${c.reset}
  ${c.dim}CLAUDE_CODE_OAUTH_TOKEN${c.reset}  Override access token
  ${c.dim}CLAUDE_ORG_UUID${c.reset}          Override organization UUID
  ${c.dim}CLAUDE_CODE_BASE_URL${c.reset}     Override API base URL (default: https://api.anthropic.com)

${c.bold}Auth:${c.reset}
  Reads OAuth tokens from ~/.claude/.credentials.json (plaintext fallback).
  Authenticate first by running ${c.cyan}claude${c.reset} and logging in.

${c.bold}Dependencies:${c.reset}
  ${c.dim}ws${c.reset} package required for 'watch' and 'interrupt' commands.
  Install: ${c.cyan}npm install ws${c.reset}
`);
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === "--help" || command === "-h") {
    printUsage();
    process.exit(0);
  }

  // Initialize auth
  let auth;
  try {
    auth = await new AuthContext().init();
  } catch (err) {
    console.error(`${c.red}Auth error: ${err.message}${c.reset}`);
    process.exit(1);
  }

  try {
    switch (command) {
      case "list":
      case "ls":
        await cmdList(auth);
        break;

      case "info":
      case "show":
      case "get": {
        const sessionId = args[1];
        if (!sessionId) {
          console.error(
            `${c.red}Usage: session-monitor info <session-id>${c.reset}`
          );
          process.exit(1);
        }
        await cmdInfo(auth, sessionId);
        break;
      }

      case "events": {
        const sessionId = args[1];
        if (!sessionId) {
          console.error(
            `${c.red}Usage: session-monitor events <session-id>${c.reset}`
          );
          process.exit(1);
        }
        await cmdEvents(auth, sessionId);
        break;
      }

      case "watch":
      case "subscribe":
      case "tail": {
        const sessionId = args[1];
        if (!sessionId) {
          console.error(
            `${c.red}Usage: session-monitor watch <session-id>${c.reset}`
          );
          process.exit(1);
        }
        await cmdWatch(auth, sessionId);
        break;
      }

      case "send":
      case "message":
      case "msg": {
        const sessionId = args[1];
        const message = args.slice(2).join(" ");
        if (!sessionId || !message) {
          console.error(
            `${c.red}Usage: session-monitor send <session-id> "message"${c.reset}`
          );
          process.exit(1);
        }
        await cmdSend(auth, sessionId, message);
        break;
      }

      case "interrupt":
      case "cancel":
      case "stop": {
        const sessionId = args[1];
        if (!sessionId) {
          console.error(
            `${c.red}Usage: session-monitor interrupt <session-id>${c.reset}`
          );
          process.exit(1);
        }
        await cmdInterrupt(auth, sessionId);
        break;
      }

      case "archive":
      case "delete":
      case "rm": {
        const sessionId = args[1];
        if (!sessionId) {
          console.error(
            `${c.red}Usage: session-monitor archive <session-id>${c.reset}`
          );
          process.exit(1);
        }
        await cmdArchive(auth, sessionId);
        break;
      }

      default:
        console.error(`${c.red}Unknown command: ${command}${c.reset}`);
        printUsage();
        process.exit(1);
    }
  } catch (err) {
    console.error(`${c.red}Error: ${err.message}${c.reset}`);
    if (process.env.DEBUG) {
      console.error(err.stack);
    }
    process.exit(1);
  }
}

main();
