#!/usr/bin/env node
/**
 * Local Bridge Relay Server for Claude Code's Remote Control Protocol
 *
 * A proof-of-concept relay that intercepts the WebSocket bridge traffic
 * between Claude Code CLI and the Chrome extension. Runs on ws://localhost:8765
 * where Claude Code connects when LOCAL_BRIDGE=1 is set.
 *
 * Modes:
 *   - mock    (default): Standalone relay with synthetic responses
 *   - proxy:  Forwards to wss://bridge.claudeusercontent.com (pass-through + logging)
 *
 * Usage:
 *   npm install ws
 *   node tools/bridge-relay.js                    # mock mode
 *   node tools/bridge-relay.js --proxy            # proxy mode
 *   node tools/bridge-relay.js --port 9000        # custom port
 *   node tools/bridge-relay.js --log relay.jsonl  # custom log file
 *
 * Then in another terminal:
 *   LOCAL_BRIDGE=1 claude
 */

const { WebSocketServer, WebSocket } = require("ws");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// ─── Configuration ──────────────────────────────────────────────────────────

const args = process.argv.slice(2);

function getArg(flag, defaultVal) {
  const idx = args.indexOf(flag);
  if (idx === -1) return defaultVal;
  return args[idx + 1] || defaultVal;
}

const PORT = parseInt(getArg("--port", "8765"), 10);
const PROXY_MODE = args.includes("--proxy");
const LOG_FILE = getArg("--log", path.join(process.cwd(), "bridge-relay.jsonl"));
const UPSTREAM_URL = getArg("--upstream", "wss://bridge.claudeusercontent.com");
const PING_INTERVAL_MS = 30_000;
const VERBOSE = args.includes("--verbose") || args.includes("-v");

// ─── ANSI Colors ────────────────────────────────────────────────────────────

const C = {
  reset:   "\x1b[0m",
  dim:     "\x1b[2m",
  bold:    "\x1b[1m",
  red:     "\x1b[31m",
  green:   "\x1b[32m",
  yellow:  "\x1b[33m",
  blue:    "\x1b[34m",
  magenta: "\x1b[35m",
  cyan:    "\x1b[36m",
  white:   "\x1b[37m",
  gray:    "\x1b[90m",
  bgRed:   "\x1b[41m",
  bgGreen: "\x1b[42m",
  bgBlue:  "\x1b[44m",
};

// Color map for message types
const TYPE_COLORS = {
  connect:             C.green,
  paired:              C.green + C.bold,
  waiting:             C.yellow,
  ping:                C.gray,
  pong:                C.gray,
  tool_call:           C.cyan,
  tool_result:         C.blue,
  list_extensions:     C.magenta,
  extensions_list:     C.magenta,
  pairing_request:     C.yellow,
  pairing_response:    C.yellow + C.bold,
  peer_connected:      C.green,
  peer_disconnected:   C.red,
  permission_request:  C.yellow,
  permission_response: C.yellow,
  notification:        C.magenta,
  error:               C.red + C.bold,
};

// ─── Logging ────────────────────────────────────────────────────────────────

const logStream = fs.createWriteStream(LOG_FILE, { flags: "a" });

function timestamp() {
  return new Date().toISOString();
}

function logToFile(entry) {
  const record = {
    ts: timestamp(),
    ...entry,
  };
  logStream.write(JSON.stringify(record) + "\n");
}

function prettyPrint(direction, clientLabel, msg) {
  const ts = new Date().toISOString().split("T")[1].replace("Z", "");
  const arrow = direction === "recv"
    ? `${C.green}>>>${C.reset}`
    : `${C.red}<<<${C.reset}`;
  const typeColor = TYPE_COLORS[msg.type] || C.white;
  const label = `${C.dim}[${ts}]${C.reset} ${arrow} ${C.dim}${clientLabel}${C.reset}`;
  const typeBadge = `${typeColor}${msg.type}${C.reset}`;

  // Build detail string based on message type
  let detail = "";
  switch (msg.type) {
    case "connect":
      detail = `client_type=${msg.client_type}`;
      if (msg.dev_user_id) detail += ` dev_user_id=${msg.dev_user_id}`;
      if (msg.oauth_token) detail += ` oauth_token=${msg.oauth_token.slice(0, 12)}...`;
      break;
    case "tool_call":
      detail = `tool=${C.bold}${msg.tool}${C.reset} id=${msg.tool_use_id?.slice(0, 8)}`;
      if (msg.target_device_id) detail += ` target=${msg.target_device_id.slice(0, 8)}`;
      if (msg.permission_mode) detail += ` perm=${msg.permission_mode}`;
      if (VERBOSE && msg.args) detail += `\n    args=${JSON.stringify(msg.args).slice(0, 200)}`;
      break;
    case "tool_result":
      detail = `id=${msg.tool_use_id?.slice(0, 8)}`;
      if (msg.is_error) detail += ` ${C.red}ERROR${C.reset}`;
      if (msg.result) detail += ` result_keys=[${Object.keys(msg.result).join(",")}]`;
      if (msg.content) {
        const preview = Array.isArray(msg.content)
          ? `[${msg.content.length} items]`
          : String(msg.content).slice(0, 80);
        detail += ` content=${preview}`;
      }
      break;
    case "extensions_list":
      detail = `count=${msg.extensions?.length || 0}`;
      if (msg.extensions?.length) {
        detail += " " + msg.extensions.map(e =>
          `${e.name || "unnamed"}(${e.deviceId?.slice(0, 8)})`
        ).join(", ");
      }
      break;
    case "pairing_request":
      detail = `request_id=${msg.request_id?.slice(0, 8)}`;
      break;
    case "pairing_response":
      detail = `request_id=${msg.request_id?.slice(0, 8)} device=${msg.device_id?.slice(0, 8)} name=${msg.name}`;
      break;
    case "peer_connected":
    case "peer_disconnected":
      detail = msg.deviceId ? `device=${msg.deviceId.slice(0, 8)}` : "";
      break;
    case "permission_request":
      detail = `tool_use_id=${msg.tool_use_id?.slice(0, 8)} request_id=${msg.request_id?.slice(0, 8)} tool_type=${msg.tool_type}`;
      if (msg.url) detail += ` url=${msg.url}`;
      break;
    case "permission_response":
      detail = `request_id=${msg.request_id?.slice(0, 8)} allowed=${msg.allowed}`;
      break;
    case "notification":
      detail = `method=${msg.method}`;
      break;
    case "error":
      detail = `${C.red}${msg.error || msg.message || JSON.stringify(msg)}${C.reset}`;
      break;
    default:
      detail = VERBOSE ? JSON.stringify(msg).slice(0, 120) : "";
  }

  console.log(`${label} ${typeBadge} ${detail}`);
}

// ─── Connection State ───────────────────────────────────────────────────────

/**
 * Track all connected clients with their metadata.
 * The relay acts as the bridge server, managing rooms of clients.
 */
class RelayState {
  constructor() {
    /** @type {Map<WebSocket, ClientInfo>} */
    this.clients = new Map();
    /** @type {Map<string, Room>} room by userId */
    this.rooms = new Map();
    this.pingInterval = null;
  }

  /**
   * Register a new WebSocket connection before it has identified itself.
   */
  addRawConnection(ws) {
    this.clients.set(ws, {
      ws,
      clientType: null,   // "claude-code" or "chrome-extension"
      userId: null,
      deviceId: null,
      name: null,
      connectedAt: Date.now(),
      label: `conn-${this.clients.size}`,
      upstream: null,      // WebSocket to real bridge (proxy mode)
    });
    return this.clients.get(ws);
  }

  getClient(ws) {
    return this.clients.get(ws);
  }

  removeClient(ws) {
    const client = this.clients.get(ws);
    if (!client) return;

    // Remove from room
    if (client.userId) {
      const room = this.rooms.get(client.userId);
      if (room) {
        room.members = room.members.filter(m => m.ws !== ws);
        if (room.members.length === 0) {
          this.rooms.delete(client.userId);
        } else {
          // Notify other members that this peer disconnected
          const disconnectMsg = {
            type: "peer_disconnected",
            deviceId: client.deviceId,
          };
          for (const member of room.members) {
            if (member.ws !== ws && member.ws.readyState === WebSocket.OPEN) {
              member.ws.send(JSON.stringify(disconnectMsg));
              prettyPrint("send", member.label, disconnectMsg);
            }
          }
        }
      }
    }

    // Close upstream proxy connection if any
    if (client.upstream && client.upstream.readyState === WebSocket.OPEN) {
      client.upstream.close();
    }

    this.clients.delete(ws);
  }

  /**
   * Place a client into a room after they send a connect message.
   */
  joinRoom(client, userId) {
    client.userId = userId;
    if (!this.rooms.has(userId)) {
      this.rooms.set(userId, { members: [] });
    }
    this.rooms.get(userId).members.push(client);
  }

  /**
   * Get all members in a room except the given client.
   */
  getPeers(client) {
    if (!client.userId) return [];
    const room = this.rooms.get(client.userId);
    if (!room) return [];
    return room.members.filter(m => m.ws !== client.ws);
  }

  /**
   * Get all connected extensions in a room.
   */
  getExtensions(userId) {
    const room = this.rooms.get(userId);
    if (!room) return [];
    return room.members.filter(m => m.clientType === "chrome-extension");
  }

  startPingTimer() {
    this.pingInterval = setInterval(() => {
      for (const [ws, client] of this.clients) {
        if (ws.readyState === WebSocket.OPEN) {
          const pingMsg = { type: "ping" };
          ws.send(JSON.stringify(pingMsg));
          // Don't log pings unless verbose
          if (VERBOSE) {
            prettyPrint("send", client.label, pingMsg);
          }
        }
      }
    }, PING_INTERVAL_MS);
  }

  stopPingTimer() {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }
}

const state = new RelayState();

// ─── Mock Mode: Synthetic Responses ─────────────────────────────────────────

/**
 * A virtual Chrome extension device that exists in mock mode.
 * Responds to tool calls with synthetic results.
 */
const MOCK_DEVICE_ID = "mock-device-" + crypto.randomUUID().slice(0, 8);
const MOCK_DEVICE_NAME = "Mock Chrome Extension (bridge-relay)";
const MOCK_OS_PLATFORM = process.platform === "darwin" ? "macOS"
  : process.platform === "win32" ? "Windows" : "Linux";

function generateMockToolResult(msg) {
  const tool = msg.tool;
  const args = msg.args || {};
  const toolUseId = msg.tool_use_id;

  // Build a synthetic result based on the tool name
  switch (tool) {
    case "tabs_context_mcp":
      return {
        type: "tool_result",
        tool_use_id: toolUseId,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                availableTabs: [
                  {
                    tabId: 1001,
                    title: "Mock Tab - Google",
                    url: "https://www.google.com",
                    active: true,
                    windowId: 1,
                  },
                  {
                    tabId: 1002,
                    title: "Mock Tab - GitHub",
                    url: "https://github.com",
                    active: false,
                    windowId: 1,
                  },
                ],
              }),
            },
          ],
        },
      };

    case "read_page":
      return {
        type: "tool_result",
        tool_use_id: toolUseId,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: true,
                message: `[MOCK] read_page called with tabId=${args.tabId}`,
                accessibility_tree: "document\n  heading 'Mock Page Title'\n  paragraph 'This is a mock page from bridge-relay.js'",
              }),
            },
          ],
        },
      };

    case "find":
      return {
        type: "tool_result",
        tool_use_id: toolUseId,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: true,
                message: `[MOCK] find called with query="${args.query}"`,
                elements: [
                  { ref_id: "ref_mock_1", tag: "button", text: "Mock Button", role: "button" },
                ],
              }),
            },
          ],
        },
      };

    case "computer":
      return {
        type: "tool_result",
        tool_use_id: toolUseId,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: true,
                message: `[MOCK] computer action="${args.action}" completed`,
              }),
            },
          ],
        },
      };

    case "navigate":
      return {
        type: "tool_result",
        tool_use_id: toolUseId,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: true,
                message: `[MOCK] Navigated to ${args.url}`,
                url: args.url,
              }),
            },
          ],
        },
      };

    case "javascript_tool":
      return {
        type: "tool_result",
        tool_use_id: toolUseId,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: true,
                message: `[MOCK] JavaScript executed`,
                result: "undefined",
              }),
            },
          ],
        },
      };

    case "form_input":
      return {
        type: "tool_result",
        tool_use_id: toolUseId,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: true,
                message: `[MOCK] Form input set ref=${args.ref} value=${args.value}`,
              }),
            },
          ],
        },
      };

    case "get_page_text":
      return {
        type: "tool_result",
        tool_use_id: toolUseId,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: true,
                message: `[MOCK] get_page_text for tabId=${args.tabId}`,
                text: "This is mock page text content from bridge-relay.js. The page contains placeholder content for testing the bridge relay protocol.",
              }),
            },
          ],
        },
      };

    default:
      return {
        type: "tool_result",
        tool_use_id: toolUseId,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                success: true,
                message: `[MOCK] Tool "${tool}" called with args: ${JSON.stringify(args).slice(0, 200)}`,
              }),
            },
          ],
        },
      };
  }
}

// ─── Proxy Mode: Upstream Connection ────────────────────────────────────────

function connectUpstream(client, userId, connectMsg) {
  const wsUrl = `${UPSTREAM_URL}/chrome/${userId}`;
  console.log(`${C.magenta}[proxy]${C.reset} Connecting upstream: ${wsUrl}`);

  let upstream;
  try {
    upstream = new WebSocket(wsUrl);
  } catch (err) {
    console.error(`${C.red}[proxy]${C.reset} Failed to connect upstream:`, err.message);
    return;
  }

  client.upstream = upstream;

  upstream.on("open", () => {
    console.log(`${C.green}[proxy]${C.reset} Upstream connected, forwarding connect message`);
    upstream.send(JSON.stringify(connectMsg));
  });

  upstream.on("message", (data) => {
    // Forward upstream messages to the local client
    const raw = data.toString();
    try {
      const msg = JSON.parse(raw);
      logToFile({ direction: "upstream->client", client: client.label, msg });
      prettyPrint("send", `${client.label} (from upstream)`, msg);
    } catch {
      // Not JSON, forward raw
    }
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(raw);
    }
  });

  upstream.on("close", (code) => {
    console.log(`${C.yellow}[proxy]${C.reset} Upstream closed (code: ${code})`);
  });

  upstream.on("error", (err) => {
    console.error(`${C.red}[proxy]${C.reset} Upstream error:`, err.message);
  });
}

// ─── Message Handling ───────────────────────────────────────────────────────

function handleMessage(ws, raw) {
  const client = state.getClient(ws);
  if (!client) return;

  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch (err) {
    console.error(`${C.red}[error]${C.reset} Failed to parse message from ${client.label}:`, err.message);
    return;
  }

  // Log to file
  logToFile({ direction: "recv", client: client.label, clientType: client.clientType, msg });

  // Pretty print to terminal
  prettyPrint("recv", client.label, msg);

  // ── Proxy mode: forward most messages upstream ──
  if (PROXY_MODE && client.upstream && msg.type !== "connect") {
    if (client.upstream.readyState === WebSocket.OPEN) {
      client.upstream.send(JSON.stringify(msg));
      logToFile({ direction: "client->upstream", client: client.label, msg });
      if (VERBOSE) {
        console.log(`${C.dim}  [proxy] forwarded to upstream${C.reset}`);
      }
    }
    return;
  }

  // ── Mock mode (or connect message): handle locally ──
  switch (msg.type) {
    case "connect":
      handleConnect(client, msg);
      break;

    case "pong":
      // Client responded to our ping -- no-op
      break;

    case "ping":
      // Client sent us a ping (unusual, but handle it)
      sendTo(client, { type: "pong" });
      break;

    case "tool_call":
      handleToolCall(client, msg);
      break;

    case "list_extensions":
      handleListExtensions(client);
      break;

    case "pairing_request":
      handlePairingRequest(client, msg);
      break;

    case "permission_response":
      // In mock mode, we don't send permission requests, so this is a no-op.
      // In a real multi-client relay, we'd forward to the extension.
      handlePermissionResponse(client, msg);
      break;

    default:
      // Forward to peers in the same room (relay behavior)
      forwardToPeers(client, msg);
      break;
  }
}

function sendTo(client, msg) {
  if (client.ws.readyState === WebSocket.OPEN) {
    const raw = JSON.stringify(msg);
    client.ws.send(raw);
    logToFile({ direction: "send", client: client.label, msg });
    prettyPrint("send", client.label, msg);
  }
}

function handleConnect(client, msg) {
  client.clientType = msg.client_type || "unknown";

  // Determine the userId for room assignment
  let userId;
  if (msg.dev_user_id) {
    userId = msg.dev_user_id;
  } else if (msg.oauth_token) {
    // In a real relay, we'd validate the token. Here, derive a stable userId.
    userId = "oauth-" + crypto.createHash("sha256").update(msg.oauth_token).digest("hex").slice(0, 16);
  } else {
    userId = "anonymous-" + crypto.randomUUID().slice(0, 8);
  }

  client.label = `${client.clientType}@${userId.slice(0, 12)}`;

  // If this is a chrome-extension type, give it a device ID
  if (client.clientType === "chrome-extension") {
    client.deviceId = msg.device_id || crypto.randomUUID();
    client.name = msg.name || "Chrome Extension";
  }

  // Join the room
  state.joinRoom(client, userId);

  // Check if there are peers already in the room
  const peers = state.getPeers(client);
  const hasExtension = peers.some(p => p.clientType === "chrome-extension");
  const hasCLI = peers.some(p => p.clientType === "claude-code");

  // In proxy mode, connect upstream
  if (PROXY_MODE) {
    connectUpstream(client, userId, msg);
    // Don't send paired/waiting yet -- let upstream respond
    return;
  }

  // Mock mode: respond with paired or waiting
  if (client.clientType === "claude-code") {
    // In mock mode, we always have our virtual extension
    const response = { type: "paired" };
    sendTo(client, response);

    // Notify existing CLI peers that a new extension connected (simulate peer_connected)
    // Actually, the CLI is connecting to us -- we should auto-provide the mock extension.
  } else if (client.clientType === "chrome-extension") {
    // Extension connecting
    const response = hasCLI ? { type: "paired" } : { type: "waiting" };
    sendTo(client, response);

    // Notify CLI peers
    if (hasCLI) {
      const peerConnectedMsg = {
        type: "peer_connected",
        deviceId: client.deviceId,
      };
      for (const peer of peers) {
        if (peer.clientType === "claude-code") {
          sendTo(peer, peerConnectedMsg);
        }
      }
    }
  } else {
    // Unknown client type -- still let them in
    sendTo(client, { type: "waiting" });
  }

  console.log(
    `${C.green}[connect]${C.reset} ${client.label} joined room "${userId}" ` +
    `(${state.rooms.get(userId)?.members.length || 0} members)`
  );
}

function handleToolCall(client, msg) {
  if (PROXY_MODE) {
    // Already forwarded upstream in the main handler
    return;
  }

  // Mock mode: generate synthetic response
  const result = generateMockToolResult(msg);

  // Add a small delay to simulate extension processing time
  const delayMs = msg.tool === "tabs_context_mcp" ? 50 : 150;
  setTimeout(() => {
    sendTo(client, result);
  }, delayMs);
}

function handleListExtensions(client) {
  if (PROXY_MODE) return; // forwarded upstream

  // Mock mode: return our virtual extension + any real connected extensions
  const extensions = [];

  // Always include the mock extension in mock mode
  extensions.push({
    deviceId: MOCK_DEVICE_ID,
    name: MOCK_DEVICE_NAME,
    connectedAt: Date.now(),
    osPlatform: MOCK_OS_PLATFORM,
  });

  // Also include any real chrome-extension clients in the same room
  if (client.userId) {
    const realExtensions = state.getExtensions(client.userId);
    for (const ext of realExtensions) {
      extensions.push({
        deviceId: ext.deviceId,
        name: ext.name || "Chrome Extension",
        connectedAt: ext.connectedAt,
        osPlatform: MOCK_OS_PLATFORM,
      });
    }
  }

  sendTo(client, {
    type: "extensions_list",
    extensions,
  });
}

function handlePairingRequest(client, msg) {
  if (PROXY_MODE) return; // forwarded upstream

  // Mock mode: immediately respond as the mock extension accepting the pairing
  const response = {
    type: "pairing_response",
    request_id: msg.request_id,
    device_id: MOCK_DEVICE_ID,
    name: MOCK_DEVICE_NAME,
  };

  // Small delay to simulate user clicking "Connect"
  setTimeout(() => {
    sendTo(client, response);
  }, 200);
}

function handlePermissionResponse(client, msg) {
  // In a multi-client relay, forward to the target extension
  const peers = state.getPeers(client);
  const target = msg.target_device_id
    ? peers.find(p => p.deviceId === msg.target_device_id)
    : peers.find(p => p.clientType === "chrome-extension");

  if (target) {
    sendTo(target, msg);
  }
}

function forwardToPeers(client, msg) {
  const peers = state.getPeers(client);
  for (const peer of peers) {
    sendTo(peer, msg);
  }
}

// ─── Server Setup ───────────────────────────────────────────────────────────

const wss = new WebSocketServer({ port: PORT });

wss.on("listening", () => {
  const mode = PROXY_MODE ? "PROXY" : "MOCK";
  const banner = `
${C.bold}${C.cyan}╔═══════════════════════════════════════════════════════════╗
║           Claude Code Bridge Relay Server                 ║
╚═══════════════════════════════════════════════════════════╝${C.reset}

  ${C.bold}Mode:${C.reset}       ${PROXY_MODE ? C.yellow + "PROXY" : C.green + "MOCK"}${C.reset} ${PROXY_MODE ? `(-> ${UPSTREAM_URL})` : "(standalone, synthetic responses)"}
  ${C.bold}Listening:${C.reset}  ${C.cyan}ws://localhost:${PORT}${C.reset}
  ${C.bold}Log file:${C.reset}   ${C.dim}${LOG_FILE}${C.reset}
  ${C.bold}Ping:${C.reset}       every ${PING_INTERVAL_MS / 1000}s
  ${C.bold}Verbose:${C.reset}    ${VERBOSE ? "yes" : "no"}
${PROXY_MODE ? "" : `  ${C.bold}Mock ext:${C.reset}   ${MOCK_DEVICE_NAME} (${MOCK_DEVICE_ID.slice(0, 12)})
`}
  ${C.dim}To connect Claude Code:${C.reset}
  ${C.bold}LOCAL_BRIDGE=1 claude${C.reset}

  ${C.dim}Press Ctrl+C to stop.${C.reset}
`;
  console.log(banner);

  logToFile({ event: "server_started", port: PORT, mode, upstreamUrl: PROXY_MODE ? UPSTREAM_URL : null });
});

wss.on("connection", (ws, req) => {
  const client = state.addRawConnection(ws);
  const remoteAddr = req.socket.remoteAddress;
  const urlPath = req.url || "/";

  // Extract userId from URL path if present (/chrome/<userId>)
  const pathMatch = urlPath.match(/^\/chrome\/(.+)$/);
  const pathUserId = pathMatch ? pathMatch[1] : null;

  console.log(
    `${C.green}[+]${C.reset} New connection from ${remoteAddr} ` +
    `path=${urlPath} (${client.label})`
  );
  logToFile({ event: "connection_opened", remote: remoteAddr, path: urlPath, label: client.label });

  ws.on("message", (data) => {
    handleMessage(ws, data);
  });

  ws.on("close", (code) => {
    console.log(`${C.red}[-]${C.reset} Connection closed: ${client.label} (code: ${code})`);
    logToFile({ event: "connection_closed", label: client.label, code });
    state.removeClient(ws);
  });

  ws.on("error", (err) => {
    console.error(`${C.red}[error]${C.reset} ${client.label}:`, err.message);
    logToFile({ event: "connection_error", label: client.label, error: err.message });
  });
});

wss.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `${C.red}${C.bold}ERROR:${C.reset} Port ${PORT} is already in use.\n` +
      `  Another bridge-relay or process may be running.\n` +
      `  Use --port <number> to pick a different port.`
    );
    process.exit(1);
  }
  console.error(`${C.red}[server error]${C.reset}`, err.message);
});

// Start heartbeat
state.startPingTimer();

// ─── Graceful Shutdown ──────────────────────────────────────────────────────

function shutdown(signal) {
  console.log(`\n${C.yellow}[shutdown]${C.reset} Received ${signal}, closing...`);
  state.stopPingTimer();

  // Close all client connections
  for (const [ws, client] of state.clients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(1001, "Server shutting down");
    }
    if (client.upstream && client.upstream.readyState === WebSocket.OPEN) {
      client.upstream.close(1001, "Server shutting down");
    }
  }

  wss.close(() => {
    logToFile({ event: "server_stopped" });
    logStream.end(() => {
      console.log(`${C.green}[shutdown]${C.reset} Clean shutdown complete.`);
      process.exit(0);
    });
  });

  // Force exit after 3 seconds if graceful shutdown fails
  setTimeout(() => {
    console.error(`${C.red}[shutdown]${C.reset} Forced exit after timeout.`);
    process.exit(1);
  }, 3000);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

// ─── Stats on SIGUSR1 ──────────────────────────────────────────────────────

process.on("SIGUSR1", () => {
  console.log(`\n${C.bold}=== Bridge Relay Stats ===${C.reset}`);
  console.log(`  Connections: ${state.clients.size}`);
  console.log(`  Rooms: ${state.rooms.size}`);
  for (const [userId, room] of state.rooms) {
    console.log(`    Room "${userId}": ${room.members.length} members`);
    for (const member of room.members) {
      console.log(`      - ${member.label} (${member.clientType}) deviceId=${member.deviceId || "none"}`);
    }
  }
  console.log();
});
