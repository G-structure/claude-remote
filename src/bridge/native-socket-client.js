/**
 * Claude Code - Native Socket Bridge & Chrome Native Messaging Host
 *
 * Deobfuscated from cli.js (v2.1.63, build 2026-02-28)
 *
 * This module contains three layers of the native bridge:
 *
 *   1. NativeSocketClient  (cli.js: n8A, lines ~17603-17866)
 *      Single Unix-domain socket client using 4-byte UInt32LE length-prefixed JSON framing.
 *
 *   2. NativeSocketPool    (cli.js: z3A, lines ~30413-30574)
 *      Manages multiple NativeSocketClient instances, one per discovered socket file.
 *      Routes tool calls to the correct socket by tabId.
 *
 *   3. BridgeClient        (cli.js: je6, lines ~17886-18565)
 *      WebSocket-based client that connects through a remote relay bridge server,
 *      used when native sockets are unavailable (remote/cloud).
 *
 *   4. ChromeNativeMessagingHost (cli.js: Sfq, lines ~540092-540262)
 *      The native messaging host process that Chrome launches.
 *      Creates a Unix socket server and routes messages between Chrome (stdin/stdout)
 *      and MCP clients (socket connections).
 *
 *   5. StdinReader          (cli.js: hfq, lines ~540263-540312)
 *      Reads Chrome's native messaging protocol from stdin (4-byte length + JSON).
 *
 *   6. Transport selector   (cli.js: Yp1, line ~30745)
 *      Factory that picks BridgeClient vs NativeSocketPool vs single NativeSocketClient.
 *
 *   7. Tool call dispatcher (cli.js: $3A / C7K, lines ~30581-30741)
 *      Executes tool calls through the socket bridge and normalizes responses.
 */

import { createConnection as createUnixConnection } from "net";
import { createServer as createUnixServer } from "net";
import { platform as osPlatform } from "os";
import { dirname as pathDirname, join as pathJoin } from "path";
import {
  appendFile,
  chmod,
  mkdir,
  readdir,
  rmdir,
  stat as fsStat,
  unlink,
} from "fs/promises";
import WebSocket from "ws"; // V0 in the original

// =============================================================================
// Constants
// =============================================================================

/** Maximum message size for native messaging protocol (1 MB) */
const MAX_MESSAGE_SIZE = 1048576;

/** Timeout for extension discovery queries */
const EXTENSION_DISCOVERY_TIMEOUT_MS = 5000;

/** Timeout waiting for a peer (Chrome extension) to connect */
const PEER_CONNECT_WAIT_MS = 10000;

/** Native messaging host version */
const NATIVE_HOST_VERSION = "1.0.0";

// =============================================================================
// Error Classes
// =============================================================================

/**
 * Error thrown when a socket connection fails or is unavailable.
 */
class SocketConnectionError extends Error {
  constructor(message) {
    super(message);
    this.name = "SocketConnectionError";
  }
}

// =============================================================================
// Protocol Helpers
// =============================================================================

/**
 * Check if a parsed message is a JSON-RPC-style response (has `result` or `error`).
 * @param {object} message - Parsed JSON message
 * @returns {boolean}
 */
function isToolResponse(message) {
  return "result" in message || "error" in message;
}

/**
 * Check if a parsed message is a notification (has a `method` string field).
 * @param {object} message - Parsed JSON message
 * @returns {boolean}
 */
function isNotification(message) {
  return "method" in message && typeof message.method === "string";
}

// =============================================================================
// 1. NativeSocketClient
// =============================================================================

/**
 * A client that connects to the Chrome native messaging host via a Unix domain socket.
 *
 * Protocol: Each message is framed as [4-byte UInt32LE length][UTF-8 JSON payload].
 *
 * The client validates socket file ownership and permissions before connecting
 * (must be owned by current user, mode 0600, in a directory with mode 0700).
 *
 * Supports automatic reconnection with exponential backoff (base 1s, factor 1.5x, cap 30s).
 *
 * @class
 */
class NativeSocketClient {
  /** @type {import("net").Socket | null} */
  socket = null;

  /** @type {boolean} Whether the socket is currently connected */
  connected = false;

  /** @type {boolean} Whether a connection attempt is in progress */
  connecting = false;

  /** @type {Function | null} Callback for the next pending response */
  responseCallback = null;

  /** @type {Function | null} Handler for server-pushed notifications */
  notificationHandler = null;

  /** @type {Buffer} Accumulates incoming data for frame reassembly */
  responseBuffer = Buffer.alloc(0);

  /** @type {number} Current reconnection attempt counter */
  reconnectAttempts = 0;

  /** @type {number} Max attempts before logging rate-limits (still continues) */
  maxReconnectAttempts = 10;

  /** @type {number} Base delay for reconnection in ms */
  reconnectDelay = 1000;

  /** @type {ReturnType<typeof setTimeout> | null} */
  reconnectTimer = null;

  /**
   * @type {{
   *   serverName: string,
   *   logger: object,
   *   socketPath?: string,
   *   getSocketPath?: () => string,
   *   clientTypeId?: string
   * }}
   */
  context;

  /** @type {boolean} When true, disables automatic reconnection (used by pool) */
  disableAutoReconnect = false;

  /**
   * @param {object} context - Connection context with serverName, logger, socketPath, etc.
   */
  constructor(context) {
    this.context = context;
  }

  /**
   * Establish a connection to the Unix domain socket.
   *
   * 1. Validates socket file security (ownership, permissions)
   * 2. Creates the connection with a 5-second timeout
   * 3. Sets up data, error, and close handlers
   * 4. On data receipt, reassembles frames and dispatches messages
   */
  async connect() {
    const { serverName, logger } = this.context;

    if (this.connecting) {
      logger.info(`[${serverName}] Already connecting, skipping duplicate attempt`);
      return;
    }

    this.closeSocket();
    this.connecting = true;

    // Resolve the socket path (may be dynamic via getSocketPath())
    const socketPath = this.context.getSocketPath?.() ?? this.context.socketPath;
    logger.info(`[${serverName}] Attempting to connect to: ${socketPath}`);

    // --- Security validation ---
    try {
      await this.validateSocketSecurity(socketPath);
    } catch (securityError) {
      this.connecting = false;
      logger.info(`[${serverName}] Security validation failed:`, securityError);
      return;
    }

    // --- Create Unix socket connection ---
    this.socket = createUnixConnection(socketPath);

    const connectionTimeout = setTimeout(() => {
      if (!this.connected) {
        logger.info(`[${serverName}] Connection attempt timed out after 5000ms`);
        this.closeSocket();
        this.scheduleReconnect();
      }
    }, 5000);

    // --- "connect" event: socket is ready ---
    this.socket.on("connect", () => {
      clearTimeout(connectionTimeout);
      this.connected = true;
      this.connecting = false;
      this.reconnectAttempts = 0;
      logger.info(`[${serverName}] Successfully connected to bridge server`);
    });

    // --- "data" event: reassemble length-prefixed frames ---
    this.socket.on("data", (chunk) => {
      this.responseBuffer = Buffer.concat([this.responseBuffer, chunk]);

      // Process all complete frames in the buffer
      while (this.responseBuffer.length >= 4) {
        const messageLength = this.responseBuffer.readUInt32LE(0);
        if (this.responseBuffer.length < 4 + messageLength) break; // incomplete frame

        const messagePayload = this.responseBuffer.slice(4, 4 + messageLength);
        this.responseBuffer = this.responseBuffer.slice(4 + messageLength);

        try {
          const parsed = JSON.parse(messagePayload.toString("utf-8"));

          if (isNotification(parsed)) {
            logger.info(`[${serverName}] Received notification: ${parsed.method}`);
            if (this.notificationHandler) {
              this.notificationHandler(parsed);
            }
          } else if (isToolResponse(parsed)) {
            logger.info(`[${serverName}] Received tool response: ${parsed}`);
            this.handleResponse(parsed);
          } else {
            logger.info(`[${serverName}] Received unknown message: ${parsed}`);
          }
        } catch (parseError) {
          logger.info(`[${serverName}] Failed to parse message:`, parseError);
        }
      }
    });

    // --- "error" event: handle connection errors ---
    this.socket.on("error", (error) => {
      clearTimeout(connectionTimeout);
      logger.info(`[${serverName}] Socket error (code: ${error.code}):`, error);
      this.connected = false;
      this.connecting = false;

      const retryableCodes = [
        "ECONNREFUSED",
        "ECONNRESET",
        "EPIPE",
        "ENOENT",
        "EOPNOTSUPP",
        "ECONNABORTED",
      ];
      if (error.code && retryableCodes.includes(error.code)) {
        this.scheduleReconnect();
      }
    });

    // --- "close" event: always try to reconnect ---
    this.socket.on("close", () => {
      clearTimeout(connectionTimeout);
      this.connected = false;
      this.connecting = false;
      this.scheduleReconnect();
    });
  }

  /**
   * Schedule a reconnection attempt with exponential backoff.
   *
   * Backoff formula: min(baseDelay * 1.5^(attempt-1), 30000ms)
   * Gives up after 100 consecutive attempts, resets counter, and waits for
   * the next explicit tool call to trigger reconnection.
   */
  scheduleReconnect() {
    const { serverName, logger } = this.context;

    if (this.disableAutoReconnect) return;

    if (this.reconnectTimer) {
      logger.info(`[${serverName}] Reconnect already scheduled, skipping`);
      return;
    }

    this.reconnectAttempts++;
    const MAX_TOTAL_ATTEMPTS = 100;

    if (this.reconnectAttempts > MAX_TOTAL_ATTEMPTS) {
      logger.info(
        `[${serverName}] Giving up after ${MAX_TOTAL_ATTEMPTS} attempts. Will retry on next tool call.`
      );
      this.reconnectAttempts = 0;
      return;
    }

    const delay = Math.min(
      this.reconnectDelay * Math.pow(1.5, this.reconnectAttempts - 1),
      30000
    );

    if (this.reconnectAttempts <= this.maxReconnectAttempts) {
      logger.info(
        `[${serverName}] Reconnecting in ${Math.round(delay)}ms (attempt ${this.reconnectAttempts})`
      );
    } else if (this.reconnectAttempts % 10 === 0) {
      logger.info(
        `[${serverName}] Still polling for native host (attempt ${this.reconnectAttempts})`
      );
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  /**
   * Deliver a response to the pending callback.
   * Only one request can be in flight at a time (single responseCallback slot).
   * @param {object} response - The parsed response object
   */
  handleResponse(response) {
    if (this.responseCallback) {
      const callback = this.responseCallback;
      this.responseCallback = null;
      callback(response);
    }
  }

  /**
   * Register a handler for server-pushed notifications.
   * @param {Function} handler - Called with (notification) for each incoming notification
   */
  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /**
   * Wait until the socket is connected, triggering a connect() if needed.
   * Polls every 500ms with a 5-second timeout.
   * @returns {Promise<boolean>} true if connected
   * @throws {SocketConnectionError} on timeout
   */
  async ensureConnected() {
    const { serverName } = this.context;

    if (this.connected && this.socket) return true;
    if (!this.socket && !this.connecting) await this.connect();

    return new Promise((resolve, reject) => {
      let pollTimer = null;
      const overallTimeout = setTimeout(() => {
        if (pollTimer) clearTimeout(pollTimer);
        reject(new SocketConnectionError(`[${serverName}] Connection attempt timed out after 5000ms`));
      }, 5000);

      const poll = () => {
        if (this.connected) {
          clearTimeout(overallTimeout);
          resolve(true);
        } else {
          pollTimer = setTimeout(poll, 500);
        }
      };
      poll();
    });
  }

  /**
   * Send a request over the socket and wait for a response.
   *
   * Wire format: [4-byte UInt32LE length][UTF-8 JSON]
   *
   * @param {object} request - The request payload to serialize as JSON
   * @param {number} [timeoutMs=30000] - Timeout for the response
   * @returns {Promise<object>} The parsed response
   * @throws {SocketConnectionError} if not connected or on timeout
   */
  async sendRequest(request, timeoutMs = 30000) {
    const { serverName } = this.context;

    if (!this.socket) {
      throw new SocketConnectionError(`[${serverName}] Cannot send request: not connected`);
    }

    const socketRef = this.socket;

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.responseCallback = null;
        reject(new SocketConnectionError(`[${serverName}] Tool request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.responseCallback = (response) => {
        clearTimeout(timeout);
        resolve(response);
      };

      // Serialize and frame the message
      const jsonString = JSON.stringify(request);
      const payloadBuffer = Buffer.from(jsonString, "utf-8");
      const lengthHeader = Buffer.allocUnsafe(4);
      lengthHeader.writeUInt32LE(payloadBuffer.length, 0);
      const framedMessage = Buffer.concat([lengthHeader, payloadBuffer]);

      socketRef.write(framedMessage);
    });
  }

  /**
   * Execute a tool call on the Chrome extension via the native bridge.
   *
   * @param {string} toolName - The tool to invoke (e.g., "tabs_context_mcp")
   * @param {object} args - Tool arguments
   * @param {object} [_options] - Unused options placeholder
   * @returns {Promise<object>} The tool result
   */
  async callTool(toolName, args, _options) {
    const request = {
      method: "execute_tool",
      params: {
        client_id: this.context.clientTypeId,
        tool: toolName,
        args: args,
      },
    };
    return this.sendRequestWithRetry(request);
  }

  /**
   * Send a request, and if it fails with a SocketConnectionError,
   * force a reconnect and retry once.
   *
   * @param {object} request - The request payload
   * @returns {Promise<object>} The response
   */
  async sendRequestWithRetry(request) {
    const { serverName, logger } = this.context;

    try {
      return await this.sendRequest(request);
    } catch (error) {
      if (!(error instanceof SocketConnectionError)) throw error;

      logger.info(
        `[${serverName}] Connection error, forcing reconnect and retrying: ${error.message}`
      );
      this.closeSocket();
      await this.ensureConnected();
      return await this.sendRequest(request);
    }
  }

  /**
   * Set permission mode (no-op for native socket client; used by BridgeClient).
   * @param {string} _mode
   * @param {string[]} _allowedDomains
   */
  async setPermissionMode(_mode, _allowedDomains) {}

  /**
   * @returns {boolean} Whether the socket is currently connected
   */
  isConnected() {
    return this.connected;
  }

  /**
   * Close and destroy the socket, clearing all listeners.
   */
  closeSocket() {
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.end();
      this.socket.destroy();
      this.socket = null;
    }
    this.connected = false;
    this.connecting = false;
  }

  /**
   * Full cleanup: cancel reconnect timers, close socket, reset all state.
   */
  cleanup() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closeSocket();
    this.reconnectAttempts = 0;
    this.responseBuffer = Buffer.alloc(0);
    this.responseCallback = null;
  }

  /**
   * Alias for cleanup().
   */
  disconnect() {
    this.cleanup();
  }

  /**
   * Validate that a Unix socket file is safe to connect to.
   *
   * Security checks (skipped on Windows):
   *   1. If the socket is inside a `claude-mcp-browser-bridge-*` directory:
   *      - Directory must exist, have mode 0700, and be owned by current user
   *   2. The socket path itself must:
   *      - Be an actual socket (not a regular file or symlink)
   *      - Have mode 0600 (owner read/write only)
   *      - Be owned by the current user's UID
   *
   * @param {string} socketPath - Absolute path to the socket file
   * @throws {Error} If any security check fails
   */
  async validateSocketSecurity(socketPath) {
    const { serverName, logger } = this.context;

    // Skip on Windows (named pipes have different security)
    if (osPlatform() === "win32") return;

    try {
      const parentDir = pathDirname(socketPath);

      // Check directory security for bridge socket directories
      if ((parentDir.split("/").pop() || "").startsWith("claude-mcp-browser-bridge-")) {
        try {
          const dirStats = await fsStat(parentDir);
          if (dirStats.isDirectory()) {
            const dirPerms = dirStats.mode & 0o777;
            if (dirPerms !== 0o700) {
              throw Error(
                `[${serverName}] Insecure socket directory permissions: ${dirPerms.toString(8)} (expected 0700). Directory may have been tampered with.`
              );
            }

            const currentUid = process.getuid?.();
            if (currentUid !== undefined && dirStats.uid !== currentUid) {
              throw Error(
                `Socket directory not owned by current user (uid: ${currentUid}, dir uid: ${dirStats.uid}). Potential security risk.`
              );
            }
          }
        } catch (dirError) {
          if (dirError.code !== "ENOENT") throw dirError;
        }
      }

      // Check socket file security
      const socketStats = await fsStat(socketPath);

      if (!socketStats.isSocket()) {
        throw Error(`[${serverName}] Path exists but it's not a socket: ${socketPath}`);
      }

      const socketPerms = socketStats.mode & 0o777;
      if (socketPerms !== 0o600) {
        throw Error(
          `[${serverName}] Insecure socket permissions: ${socketPerms.toString(8)} (expected 0600). Socket may have been tampered with.`
        );
      }

      const currentUid = process.getuid?.();
      if (currentUid !== undefined && socketStats.uid !== currentUid) {
        throw Error(
          `Socket not owned by current user (uid: ${currentUid}, socket uid: ${socketStats.uid}). Potential security risk.`
        );
      }

      logger.info(`[${serverName}] Socket security validation passed`);
    } catch (error) {
      if (error.code === "ENOENT") {
        logger.info(`[${serverName}] Socket not found, will be created by server`);
        return;
      }
      throw error;
    }
  }
}

/**
 * Factory function to create a NativeSocketClient.
 * @param {object} context - Connection context
 * @returns {NativeSocketClient}
 */
function createNativeSocketClient(context) {
  return new NativeSocketClient(context);
}

// =============================================================================
// 2. NativeSocketPool
// =============================================================================

/**
 * Manages a pool of NativeSocketClient instances, one per discovered socket file.
 *
 * The pool discovers available sockets via `context.getSocketPaths()`, creates
 * a client for each, and routes tool calls based on tabId.
 *
 * For `tabs_context_mcp`, it queries ALL connected sockets and merges the tab
 * lists, maintaining a tabId -> socketPath routing table.
 *
 * Stale sockets (whose files disappeared) are automatically cleaned up.
 *
 * @class
 */
class NativeSocketPool {
  /** @type {Map<string, NativeSocketClient>} socketPath -> client */
  clients = new Map();

  /** @type {Map<number, string>} tabId -> socketPath for routing */
  tabRoutes = new Map();

  /** @type {object} Shared context (serverName, logger, getSocketPaths, etc.) */
  context;

  /** @type {Function | null} */
  notificationHandler = null;

  /**
   * @param {object} context - Must include getSocketPaths() returning string[]
   */
  constructor(context) {
    this.context = context;
  }

  /**
   * Set a notification handler on all current and future clients.
   * @param {Function} handler
   */
  setNotificationHandler(handler) {
    this.notificationHandler = handler;
    for (const client of this.clients.values()) {
      client.setNotificationHandler(handler);
    }
  }

  /**
   * Refresh the client pool and ensure at least one socket is connected.
   * @returns {Promise<boolean>} true if any socket is connected
   */
  async ensureConnected() {
    const { logger, serverName } = this.context;

    // Discover new sockets and remove stale ones
    this.refreshClients();

    // Connect all disconnected clients in parallel
    const connectionPromises = [];
    for (const client of this.clients.values()) {
      if (!client.isConnected()) {
        connectionPromises.push(client.ensureConnected().catch(() => false));
      }
    }
    if (connectionPromises.length > 0) {
      await Promise.all(connectionPromises);
    }

    const connectedCount = this.getConnectedClients().length;
    if (connectedCount === 0) {
      logger.info(`[${serverName}] No connected sockets in pool`);
      return false;
    }

    logger.info(`[${serverName}] Socket pool: ${connectedCount} connected`);
    return true;
  }

  /**
   * Route a tool call to the appropriate socket client.
   *
   * Routing logic:
   *   - `tabs_context_mcp` is special: queries all sockets and merges results
   *   - Other tools: look up tabId in the routing table, fall back to first connected
   *
   * @param {string} toolName - The tool to invoke
   * @param {object} args - Tool arguments (may include tabId)
   * @param {object} [options] - Additional options
   * @returns {Promise<object>} Tool result
   * @throws {SocketConnectionError} if no sockets are connected
   */
  async callTool(toolName, args, options) {
    // Special handling for tabs_context_mcp: query all sockets
    if (toolName === "tabs_context_mcp") {
      return this.callTabsContext(args);
    }

    const tabId = args.tabId;

    // Try to route by tabId
    if (tabId !== undefined) {
      const targetSocketPath = this.tabRoutes.get(tabId);
      if (targetSocketPath) {
        const targetClient = this.clients.get(targetSocketPath);
        if (targetClient?.isConnected()) {
          return targetClient.callTool(toolName, args);
        }
      }
    }

    // Fallback: use the first connected client
    const connectedClients = this.getConnectedClients();
    if (connectedClients.length === 0) {
      throw new SocketConnectionError(
        `[${this.context.serverName}] No connected sockets available`
      );
    }
    return connectedClients[0].callTool(toolName, args);
  }

  /**
   * Propagate permission mode to all connected clients.
   * @param {string} mode
   * @param {string[]} allowedDomains
   */
  async setPermissionMode(mode, allowedDomains) {
    const connectedClients = this.getConnectedClients();
    await Promise.all(connectedClients.map((client) => client.setPermissionMode(mode, allowedDomains)));
  }

  /**
   * @returns {boolean} true if any client in the pool is connected
   */
  isConnected() {
    return this.getConnectedClients().length > 0;
  }

  /**
   * Disconnect and remove all clients, clear routing table.
   */
  disconnect() {
    for (const client of this.clients.values()) {
      client.disconnect();
    }
    this.clients.clear();
    this.tabRoutes.clear();
  }

  /**
   * @returns {NativeSocketClient[]} All currently connected clients
   */
  getConnectedClients() {
    return [...this.clients.values()].filter((client) => client.isConnected());
  }

  /**
   * Query all connected sockets for tab context and merge the results.
   *
   * When multiple sockets are connected (multiple Chrome instances), each
   * reports its own tabs. This method queries all and builds a unified
   * tab list while updating the tabId -> socketPath routing table.
   *
   * @param {object} args - Tool arguments
   * @returns {Promise<object>} Merged MCP result with all tabs
   * @throws {SocketConnectionError} if no sockets are connected
   */
  async callTabsContext(args) {
    const { logger, serverName } = this.context;
    const connectedClients = this.getConnectedClients();

    if (connectedClients.length === 0) {
      throw new SocketConnectionError(`[${serverName}] No connected sockets available`);
    }

    // Single client: simple path
    if (connectedClients.length === 1) {
      const result = await connectedClients[0].callTool("tabs_context_mcp", args);
      this.updateTabRoutes(result, this.getSocketPathForClient(connectedClients[0]));
      return result;
    }

    // Multiple clients: query all in parallel
    const settledResults = await Promise.allSettled(
      connectedClients.map(async (client) => {
        const result = await client.callTool("tabs_context_mcp", args);
        const socketPath = this.getSocketPathForClient(client);
        return { result, socketPath };
      })
    );

    const allTabs = [];
    this.tabRoutes.clear();

    for (const settled of settledResults) {
      if (settled.status !== "fulfilled") {
        logger.info(`[${serverName}] tabs_context_mcp failed on one socket: ${settled.reason}`);
        continue;
      }

      const { result, socketPath } = settled.value;
      this.updateTabRoutes(result, socketPath);
      const tabs = this.extractTabs(result);
      if (tabs) allTabs.push(...tabs);
    }

    // Build merged response
    if (allTabs.length > 0) {
      const tabListText = allTabs
        .map((tab) => `  \u2022 tabId ${tab.tabId}: "${tab.title}" (${tab.url})`)
        .join("\n");

      return {
        result: {
          content: [
            { type: "text", text: JSON.stringify({ availableTabs: allTabs }) },
            {
              type: "text",
              text: `\n\nTab Context:\n- Available tabs:\n${tabListText}`,
            },
          ],
        },
      };
    }

    // Fallback: return the first successful result
    for (const settled of settledResults) {
      if (settled.status === "fulfilled") return settled.value.result;
    }

    throw new SocketConnectionError(`[${serverName}] All sockets failed for tabs_context_mcp`);
  }

  /**
   * Update the tabId -> socketPath routing table from a tabs_context_mcp response.
   * @param {object} response - Tool result
   * @param {string} socketPath - The socket that returned this response
   */
  updateTabRoutes(response, socketPath) {
    const tabs = this.extractTabs(response);
    if (!tabs) return;
    for (const tab of tabs) {
      if (typeof tab === "object" && tab !== null && "tabId" in tab) {
        this.tabRoutes.set(tab.tabId, socketPath);
      }
    }
  }

  /**
   * Extract the tab array from a tabs_context_mcp response.
   * @param {object} response
   * @returns {object[] | null}
   */
  extractTabs(response) {
    if (!response || typeof response !== "object") return null;
    const content = response.result?.content;
    if (!content || !Array.isArray(content)) return null;

    for (const item of content) {
      if (item.type === "text" && item.text) {
        try {
          const parsed = JSON.parse(item.text);
          if (Array.isArray(parsed)) return parsed;
          if (parsed && Array.isArray(parsed.availableTabs)) return parsed.availableTabs;
        } catch {
          // not JSON, skip
        }
      }
    }
    return null;
  }

  /**
   * Reverse-lookup: find the socket path for a given client instance.
   * @param {NativeSocketClient} client
   * @returns {string}
   */
  getSocketPathForClient(client) {
    for (const [socketPath, poolClient] of this.clients.entries()) {
      if (poolClient === client) return socketPath;
    }
    return "";
  }

  /**
   * Synchronize the client pool with the currently available socket files on disk.
   *
   * - New sockets: create a NativeSocketClient with auto-reconnect disabled
   * - Removed sockets: disconnect and clean up routing entries
   */
  refreshClients() {
    const availablePaths = this.getAvailableSocketPaths();
    const { logger, serverName } = this.context;

    // Add new sockets
    for (const socketPath of availablePaths) {
      if (!this.clients.has(socketPath)) {
        logger.info(`[${serverName}] Adding socket to pool: ${socketPath}`);

        const clientContext = {
          ...this.context,
          socketPath: socketPath,
          getSocketPath: undefined,
          getSocketPaths: undefined,
        };

        const client = createNativeSocketClient(clientContext);
        client.disableAutoReconnect = true; // pool manages reconnection

        if (this.notificationHandler) {
          client.setNotificationHandler(this.notificationHandler);
        }

        this.clients.set(socketPath, client);
      }
    }

    // Remove stale sockets
    for (const [socketPath, client] of this.clients.entries()) {
      if (!availablePaths.includes(socketPath)) {
        logger.info(`[${serverName}] Removing stale socket from pool: ${socketPath}`);
        client.disconnect();
        this.clients.delete(socketPath);

        // Clean up tab routes pointing to this socket
        for (const [tabId, routedPath] of this.tabRoutes.entries()) {
          if (routedPath === socketPath) {
            this.tabRoutes.delete(tabId);
          }
        }
      }
    }
  }

  /**
   * Get available socket paths from the context.
   * @returns {string[]}
   */
  getAvailableSocketPaths() {
    return this.context.getSocketPaths?.() ?? [];
  }
}

/**
 * Factory function to create a NativeSocketPool.
 * @param {object} context
 * @returns {NativeSocketPool}
 */
function createNativeSocketPool(context) {
  return new NativeSocketPool(context);
}

// =============================================================================
// 3. BridgeClient (WebSocket-based remote bridge)
// =============================================================================

/**
 * Returns a human-readable platform label for the current OS.
 * @returns {"macOS" | "Windows" | "Linux"}
 */
function localPlatformLabel() {
  return process.platform === "darwin"
    ? "macOS"
    : process.platform === "win32"
      ? "Windows"
      : "Linux";
}

/**
 * WebSocket-based bridge client for remote Chrome extension connections.
 *
 * Used when native Unix sockets are not available (e.g., remote/cloud deployments).
 * Connects through a relay server at `bridgeConfig.url`, authenticates via OAuth,
 * and supports multi-device discovery and pairing.
 *
 * Features:
 *   - OAuth-authenticated WebSocket connection to relay bridge
 *   - Device discovery: queries connected Chrome extensions via the relay
 *   - Pairing protocol: broadcasts pairing requests when multiple extensions are available
 *   - Tool call routing with per-call timeouts
 *   - Permission request forwarding from Chrome extension to Claude
 *   - Browser switching: disconnect from one Chrome, pair with another
 *   - Automatic reconnection with exponential backoff
 *
 * @class
 */
class BridgeClient {
  /** @type {WebSocket | null} */
  ws = null;

  /** @type {boolean} */
  connected = false;

  /** @type {boolean} */
  authenticated = false;

  /** @type {boolean} */
  connecting = false;

  /** @type {ReturnType<typeof setTimeout> | null} */
  reconnectTimer = null;

  /** @type {number} */
  reconnectAttempts = 0;

  /**
   * Map of pending tool calls by tool_use_id.
   * @type {Map<string, {
   *   resolve: Function,
   *   reject: Function,
   *   timer: ReturnType<typeof setTimeout>,
   *   results: object[],
   *   isTabsContext: boolean,
   *   onPermissionRequest?: Function,
   *   startTime: number,
   *   toolName: string
   * }>}
   */
  pendingCalls = new Map();

  /** @type {Function | null} */
  notificationHandler = null;

  /** @type {object} */
  context;

  /** @type {"ask" | "skip_all_permission_checks" | "follow_a_plan"} */
  permissionMode = "ask";

  /** @type {string[] | undefined} */
  allowedDomains;

  /** @type {number} Timeout for tabs_context_mcp calls (2s) */
  tabsContextCollectionTimeoutMs = 2000;

  /** @type {number} Timeout for regular tool calls (2min) */
  toolCallTimeoutMs = 120000;

  /** @type {number | null} */
  connectionStartTime = null;

  /** @type {number | null} */
  connectionEstablishedTime = null;

  /** @type {string | undefined} Currently selected Chrome extension device ID */
  selectedDeviceId;

  /** @type {boolean} */
  discoveryComplete = false;

  /** @type {Promise | null} */
  discoveryPromise = null;

  /** @type {{ resolve: Function, timeout: ReturnType<typeof setTimeout> } | null} */
  pendingDiscovery = null;

  /** @type {string | undefined} */
  previousSelectedDeviceId;

  /** @type {Function[]} Callbacks waiting for a peer_connected event */
  peerConnectedWaiters = [];

  /** @type {string | undefined} */
  pendingPairingRequestId;

  /** @type {boolean} */
  pairingInProgress = false;

  /** @type {string | undefined} Persisted device ID from previous sessions */
  persistedDeviceId;

  /** @type {Function | null} */
  pendingSwitchResolve = null;

  /**
   * @param {object} context - Bridge context with bridgeConfig, logger, serverName, etc.
   */
  constructor(context) {
    this.context = context;
    if (context.initialPermissionMode) {
      this.permissionMode = context.initialPermissionMode;
    }
  }

  /**
   * Ensure the bridge is connected and authenticated.
   * Starts connection if not already in progress, then polls until ready.
   *
   * @returns {Promise<boolean>} true if connected and authenticated
   */
  async ensureConnected() {
    const { logger, serverName } = this.context;

    logger.info(
      `[${serverName}] ensureConnected called, connected=${this.connected}, authenticated=${this.authenticated}, wsState=${this.ws?.readyState}`
    );

    if (this.connected && this.authenticated && this.ws?.readyState === WebSocket.OPEN) {
      logger.info(`[${serverName}] Already connected and authenticated`);
      return true;
    }

    if (!this.connecting) {
      logger.info(`[${serverName}] Not connecting, starting connection...`);
      await this.connect();
    } else {
      logger.info(`[${serverName}] Already connecting, waiting...`);
    }

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        logger.info(
          `[${serverName}] Connection timeout, connected=${this.connected}, authenticated=${this.authenticated}`
        );
        resolve(false);
      }, 10000);

      const poll = () => {
        if (this.connected && this.authenticated) {
          logger.info(`[${serverName}] Connection successful`);
          clearTimeout(timeout);
          resolve(true);
        } else if (!this.connecting) {
          logger.info(`[${serverName}] No longer connecting, giving up`);
          clearTimeout(timeout);
          resolve(false);
        } else {
          setTimeout(poll, 200);
        }
      };
      poll();
    });
  }

  /**
   * Send a tool call through the bridge WebSocket.
   *
   * The call is assigned a random UUID as tool_use_id. If a selectedDeviceId
   * is set, the call is targeted to that specific Chrome extension.
   *
   * For `tabs_context_mcp`, uses a shorter timeout and accumulates partial
   * results from multiple extensions.
   *
   * @param {string} toolName
   * @param {object} args
   * @param {object} [options] - { permissionMode, allowedDomains, onPermissionRequest }
   * @returns {Promise<object>} Tool result
   * @throws {SocketConnectionError} on timeout or no connection
   */
  async callTool(toolName, args, options) {
    const { logger, serverName, trackEvent } = this.context;

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new SocketConnectionError(`[${serverName}] Bridge not connected`);
    }

    // Ensure we have a selected extension (run discovery if needed)
    if (!this.selectedDeviceId && !this.discoveryComplete) {
      this.discoveryPromise ??= this.discoverAndSelectExtension().finally(() => {
        this.discoveryPromise = null;
      });
      await this.discoveryPromise;
    }

    const toolUseId = crypto.randomUUID();
    const isTabsContext = toolName === "tabs_context_mcp";
    const startTime = Date.now();
    const timeoutMs = isTabsContext ? this.tabsContextCollectionTimeoutMs : this.toolCallTimeoutMs;

    trackEvent?.("chrome_bridge_tool_call_started", { tool_name: toolName, tool_use_id: toolUseId });

    const effectivePermissionMode = options?.permissionMode ?? this.permissionMode;
    const effectiveAllowedDomains = options?.allowedDomains ?? this.allowedDomains;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pendingCall = this.pendingCalls.get(toolUseId);
        if (pendingCall) {
          this.pendingCalls.delete(toolUseId);
          const elapsedMs = Date.now() - pendingCall.startTime;

          // For tabs_context, return partial results if available
          if (isTabsContext && pendingCall.results.length > 0) {
            trackEvent?.("chrome_bridge_tool_call_completed", {
              tool_name: toolName,
              tool_use_id: toolUseId,
              duration_ms: elapsedMs,
            });
            resolve(this.mergeTabsResults(pendingCall.results));
          } else {
            logger.warn(
              `[${serverName}] Tool call timeout: ${toolName} (${toolUseId.slice(0, 8)}) after ${elapsedMs}ms, pending calls: ${this.pendingCalls.size}`
            );
            trackEvent?.("chrome_bridge_tool_call_timeout", {
              tool_name: toolName,
              tool_use_id: toolUseId,
              duration_ms: elapsedMs,
              timeout_ms: timeoutMs,
            });
            reject(new SocketConnectionError(`[${serverName}] Tool call timed out: ${toolName}`));
          }
        }
      }, timeoutMs);

      this.pendingCalls.set(toolUseId, {
        resolve,
        reject,
        timer,
        results: [],
        isTabsContext,
        onPermissionRequest: options?.onPermissionRequest,
        startTime,
        toolName,
      });

      // Build the wire message
      const message = {
        type: "tool_call",
        tool_use_id: toolUseId,
        client_type: this.context.clientTypeId,
        tool: toolName,
        args: args,
      };

      if (this.selectedDeviceId) message.target_device_id = this.selectedDeviceId;
      if (effectivePermissionMode) message.permission_mode = effectivePermissionMode;
      if (effectiveAllowedDomains?.length) message.allowed_domains = effectiveAllowedDomains;
      if (options?.onPermissionRequest) message.handle_permission_prompts = true;

      logger.debug(`[${serverName}] Sending tool_call: ${toolName} (${toolUseId.slice(0, 8)})`);
      this.ws.send(JSON.stringify(message));
    });
  }

  /**
   * @returns {boolean}
   */
  isConnected() {
    return this.connected && this.authenticated && this.ws?.readyState === WebSocket.OPEN;
  }

  disconnect() {
    this.cleanup();
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /**
   * Update permission mode for future tool calls.
   * @param {string} mode
   * @param {string[]} [allowedDomains]
   */
  async setPermissionMode(mode, allowedDomains) {
    this.permissionMode = mode;
    this.allowedDomains = allowedDomains;
  }

  /**
   * Discover available Chrome extensions through the bridge and select one.
   *
   * Logic:
   *   1. Query for connected extensions
   *   2. If none, wait up to PEER_CONNECT_WAIT_MS for a peer_connected event
   *   3. If exactly one extension, select it (warn if remote)
   *   4. If multiple, try persisted device ID, then broadcast a pairing request
   */
  async discoverAndSelectExtension() {
    const { logger, serverName } = this.context;

    this.persistedDeviceId ??= this.context.getPersistedDeviceId?.();

    let extensions = await this.queryBridgeExtensions();

    // Wait for extensions to connect
    if (extensions.length === 0) {
      logger.info(
        `[${serverName}] No extensions connected, waiting up to ${PEER_CONNECT_WAIT_MS}ms for peer_connected`
      );
      if (await this.waitForPeerConnected(PEER_CONNECT_WAIT_MS)) {
        extensions = await this.queryBridgeExtensions();
      }
    }

    this.discoveryComplete = true;

    if (extensions.length === 0) {
      logger.info(`[${serverName}] No extensions found after waiting`);
      return;
    }

    // Single extension: auto-select
    if (extensions.length === 1) {
      const ext = extensions[0];
      if (!this.isLocalExtension(ext)) {
        this.context.onRemoteExtensionWarning?.(ext);
      }
      this.selectExtension(ext.deviceId);
      return;
    }

    // Multiple extensions: try persisted, then pair
    if (this.persistedDeviceId) {
      const persisted = extensions.find((ext) => ext.deviceId === this.persistedDeviceId);
      if (persisted) {
        logger.info(
          `[${serverName}] Auto-connecting to persisted extension: ${persisted.name || persisted.deviceId.slice(0, 8)}`
        );
        this.selectExtension(persisted.deviceId);
        return;
      }
    }

    this.broadcastPairingRequest();
    this.pairingInProgress = true;
  }

  /**
   * Query the bridge relay for currently connected Chrome extensions.
   * Deduplicates by deviceId, keeping the most recent connection.
   *
   * @returns {Promise<object[]>} Array of extension descriptors
   */
  async queryBridgeExtensions() {
    const rawExtensions = await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this.pendingDiscovery = null;
        resolve([]);
      }, EXTENSION_DISCOVERY_TIMEOUT_MS);

      this.pendingDiscovery = { resolve, timeout };
      this.ws?.send(JSON.stringify({ type: "list_extensions" }));
    });

    // Deduplicate by deviceId (keep most recently connected)
    const deduped = new Map();
    for (const ext of rawExtensions) {
      const existing = deduped.get(ext.deviceId);
      if (!existing || ext.connectedAt > existing.connectedAt) {
        deduped.set(ext.deviceId, ext);
      }
    }
    return [...deduped.values()];
  }

  /**
   * Mark a device as the selected Chrome extension for tool routing.
   * @param {string} deviceId
   */
  selectExtension(deviceId) {
    const { logger, serverName } = this.context;
    this.selectedDeviceId = deviceId;
    this.previousSelectedDeviceId = undefined;
    logger.info(`[${serverName}] Selected Chrome extension: ${deviceId.slice(0, 8)}...`);
  }

  /**
   * Check if an extension is running on the same platform as this client.
   * @param {object} extension
   * @returns {boolean}
   */
  isLocalExtension(extension) {
    if (!extension.osPlatform) return false;
    return extension.osPlatform === localPlatformLabel();
  }

  /**
   * Wait for a peer_connected event from the bridge.
   * @param {number} timeoutMs
   * @returns {Promise<boolean>} true if a peer connected, false on timeout
   */
  waitForPeerConnected(timeoutMs) {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this.peerConnectedWaiters = this.peerConnectedWaiters.filter((w) => w !== waiter);
        resolve(false);
      }, timeoutMs);

      const waiter = (connected) => {
        clearTimeout(timeout);
        resolve(connected);
      };

      this.peerConnectedWaiters.push(waiter);
    });
  }

  /**
   * Send a pairing request to all connected Chrome extensions.
   * The first to respond becomes the selected device.
   */
  broadcastPairingRequest() {
    const requestId = crypto.randomUUID();
    this.pendingPairingRequestId = requestId;
    this.ws?.send(
      JSON.stringify({
        type: "pairing_request",
        request_id: requestId,
        client_type: this.context.clientTypeId,
      })
    );
  }

  /**
   * Switch to a different Chrome browser.
   *
   * @returns {Promise<{deviceId: string, name: string} | "no_other_browsers" | null>}
   */
  async switchBrowser() {
    const extensions = await this.queryBridgeExtensions();
    const currentDeviceId = this.selectedDeviceId ?? this.previousSelectedDeviceId;

    // No other browser available
    if (extensions.length === 0 || (extensions.length === 1 && (!currentDeviceId || extensions[0].deviceId === currentDeviceId))) {
      return "no_other_browsers";
    }

    // Reset selection state
    this.previousSelectedDeviceId = this.selectedDeviceId;
    this.selectedDeviceId = undefined;
    this.discoveryComplete = false;
    this.pairingInProgress = false;

    const requestId = crypto.randomUUID();
    this.pendingPairingRequestId = requestId;

    if (this.ws?.readyState !== WebSocket.OPEN) return null;

    this.ws.send(
      JSON.stringify({
        type: "pairing_request",
        request_id: requestId,
        client_type: this.context.clientTypeId,
      })
    );

    if (this.pendingSwitchResolve) {
      this.pendingSwitchResolve(null);
    }

    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        if (this.pendingPairingRequestId === requestId) {
          this.pendingPairingRequestId = undefined;
        }
        this.pendingSwitchResolve = null;
        resolve(null);
      }, 120000);

      this.pendingSwitchResolve = (result) => {
        clearTimeout(timeout);
        this.pendingSwitchResolve = null;
        resolve(result);
      };
    });
  }

  /**
   * Connect to the bridge relay server via WebSocket.
   *
   * Authentication flow:
   *   1. Get user ID from bridgeConfig (dev mode) or via getUserId()
   *   2. Get OAuth token from bridgeConfig (dev mode) or via getOAuthToken()
   *   3. Open WebSocket to `{bridgeUrl}/chrome/{userId}`
   *   4. On open, send `{type: "connect", client_type, oauth_token}` message
   *   5. Bridge responds with `paired` or `waiting` to confirm auth
   */
  async connect() {
    const { logger, serverName, bridgeConfig, trackEvent } = this.context;

    if (!bridgeConfig) {
      logger.error(`[${serverName}] No bridge config provided`);
      return;
    }

    if (this.connecting) return;

    this.connecting = true;
    this.authenticated = false;
    this.connectionStartTime = Date.now();
    this.closeSocket();

    let userId, oauthToken;

    // Dev mode: use inline user ID
    if (bridgeConfig.devUserId) {
      userId = bridgeConfig.devUserId;
      logger.debug(`[${serverName}] Using dev user ID for bridge connection`);
    } else {
      // Production: fetch user ID and OAuth token
      logger.debug(`[${serverName}] Fetching user ID for bridge connection`);
      userId = await bridgeConfig.getUserId();

      if (!userId) {
        const durationMs = Date.now() - this.connectionStartTime;
        logger.error(`[${serverName}] No user ID available after ${durationMs}ms`);
        trackEvent?.("chrome_bridge_connection_failed", {
          duration_ms: durationMs,
          error_type: "no_user_id",
          reconnect_attempt: this.reconnectAttempts,
        });
        this.connecting = false;
        this.context.onAuthenticationError?.();
        return;
      }

      logger.debug(`[${serverName}] Fetching OAuth token for bridge connection`);
      oauthToken = await bridgeConfig.getOAuthToken();

      if (!oauthToken) {
        const durationMs = Date.now() - this.connectionStartTime;
        logger.error(`[${serverName}] No OAuth token available after ${durationMs}ms`);
        trackEvent?.("chrome_bridge_connection_failed", {
          duration_ms: durationMs,
          error_type: "no_oauth_token",
          reconnect_attempt: this.reconnectAttempts,
        });
        this.connecting = false;
        this.context.onAuthenticationError?.();
        return;
      }
    }

    // Build WebSocket URL
    const wsUrl = `${bridgeConfig.url}/chrome/${userId}`;
    logger.info(`[${serverName}] Connecting to bridge: ${wsUrl}`);
    trackEvent?.("chrome_bridge_connection_started", { bridge_url: wsUrl });

    try {
      this.ws = new WebSocket(wsUrl);
    } catch (wsError) {
      const durationMs = Date.now() - this.connectionStartTime;
      logger.error(`[${serverName}] Failed to create WebSocket after ${durationMs}ms:`, wsError);
      trackEvent?.("chrome_bridge_connection_failed", {
        duration_ms: durationMs,
        error_type: "websocket_error",
        reconnect_attempt: this.reconnectAttempts,
      });
      this.connecting = false;
      this.scheduleReconnect();
      return;
    }

    // --- WebSocket open: send authentication ---
    this.ws.on("open", () => {
      logger.info(`[${serverName}] WebSocket connected, sending connect message`);
      const connectMessage = { type: "connect", client_type: this.context.clientTypeId };
      if (bridgeConfig.devUserId) {
        connectMessage.dev_user_id = bridgeConfig.devUserId;
      } else {
        connectMessage.oauth_token = oauthToken;
      }
      this.ws?.send(JSON.stringify(connectMessage));
    });

    // --- WebSocket message: dispatch by type ---
    this.ws.on("message", (data) => {
      try {
        const message = JSON.parse(data.toString());
        logger.debug(`[${serverName}] Bridge received: ${JSON.stringify(message)}`);
        this.handleMessage(message);
      } catch (parseError) {
        logger.error(`[${serverName}] Failed to parse bridge message:`, parseError);
      }
    });

    // --- WebSocket close: reconnect ---
    this.ws.on("close", (code) => {
      const sessionDuration = this.connectionEstablishedTime
        ? Date.now() - this.connectionEstablishedTime
        : 0;
      logger.info(
        `[${serverName}] Bridge connection closed (code: ${code}, duration: ${sessionDuration}ms)`
      );
      trackEvent?.("chrome_bridge_disconnected", {
        close_code: code,
        duration_since_connect_ms: sessionDuration,
        reconnect_attempt: this.reconnectAttempts + 1,
      });
      this.connected = false;
      this.authenticated = false;
      this.connecting = false;
      this.connectionEstablishedTime = null;
      this.scheduleReconnect();
    });

    // --- WebSocket error ---
    this.ws.on("error", (error) => {
      const durationMs = this.connectionStartTime ? Date.now() - this.connectionStartTime : 0;
      logger.error(`[${serverName}] Bridge WebSocket error after ${durationMs}ms: ${error.message}`);
      trackEvent?.("chrome_bridge_connection_failed", {
        duration_ms: durationMs,
        error_type: "websocket_error",
        reconnect_attempt: this.reconnectAttempts,
      });
      this.connected = false;
      this.authenticated = false;
      this.connecting = false;
    });
  }

  /**
   * Handle an incoming message from the bridge WebSocket.
   *
   * Message types:
   *   - paired: Auth successful, extension connected
   *   - waiting: Auth successful, waiting for extension
   *   - peer_connected: A Chrome extension connected to the bridge
   *   - peer_disconnected: A Chrome extension disconnected
   *   - extensions_list: Response to list_extensions query
   *   - pairing_response: Response to pairing_request
   *   - ping/pong: Keepalive
   *   - tool_result: Response to a tool call
   *   - permission_request: Chrome extension asking for permission
   *   - notification: Server-push notification
   *   - error: Bridge error
   *
   * @param {object} message
   */
  handleMessage(message) {
    const { logger, serverName, trackEvent } = this.context;

    switch (message.type) {
      case "paired": {
        const durationMs = this.connectionStartTime ? Date.now() - this.connectionStartTime : 0;
        logger.info(`[${serverName}] Paired with Chrome extension (duration: ${durationMs}ms)`);
        this.connected = true;
        this.authenticated = true;
        this.connecting = false;
        this.reconnectAttempts = 0;
        this.connectionEstablishedTime = Date.now();
        trackEvent?.("chrome_bridge_connection_succeeded", { duration_ms: durationMs, status: "paired" });
        break;
      }

      case "waiting": {
        const durationMs = this.connectionStartTime ? Date.now() - this.connectionStartTime : 0;
        logger.info(`[${serverName}] Waiting for Chrome extension to connect (duration: ${durationMs}ms)`);
        this.connected = true;
        this.authenticated = true;
        this.connecting = false;
        this.reconnectAttempts = 0;
        this.connectionEstablishedTime = Date.now();
        trackEvent?.("chrome_bridge_connection_succeeded", { duration_ms: durationMs, status: "waiting" });
        break;
      }

      case "peer_connected":
        logger.info(`[${serverName}] Chrome extension connected to bridge`);
        trackEvent?.("chrome_bridge_peer_connected", null);

        if (!this.selectedDeviceId) this.discoveryComplete = false;

        // Auto-reselect a previously selected extension that reconnected
        if (
          this.previousSelectedDeviceId &&
          message.deviceId === this.previousSelectedDeviceId &&
          !this.pendingSwitchResolve
        ) {
          logger.info(`[${serverName}] Previously selected extension reconnected, auto-reselecting`);
          this.selectExtension(this.previousSelectedDeviceId);
          this.previousSelectedDeviceId = undefined;
        }

        // Notify any code waiting for a peer connection
        if (this.peerConnectedWaiters.length > 0) {
          const waiters = this.peerConnectedWaiters;
          this.peerConnectedWaiters = [];
          for (const waiter of waiters) waiter(true);
        }
        break;

      case "peer_disconnected":
        logger.info(`[${serverName}] Chrome extension disconnected from bridge`);
        trackEvent?.("chrome_bridge_peer_disconnected", null);

        if (message.deviceId && message.deviceId === this.selectedDeviceId) {
          logger.info(`[${serverName}] Selected extension disconnected, clearing selection`);
          this.previousSelectedDeviceId = this.selectedDeviceId;
          this.selectedDeviceId = undefined;
          this.discoveryComplete = false;
        }
        break;

      case "extensions_list":
        if (this.pendingDiscovery) {
          clearTimeout(this.pendingDiscovery.timeout);
          this.pendingDiscovery.resolve(message.extensions ?? []);
          this.pendingDiscovery = null;
        }
        break;

      case "pairing_response": {
        const { request_id: requestId, device_id: deviceId, name } = message;
        if (this.pendingPairingRequestId === requestId && deviceId && name) {
          this.pendingPairingRequestId = undefined;
          this.pairingInProgress = false;
          this.selectExtension(deviceId);
          this.context.onExtensionPaired?.(deviceId, name);
          logger.info(`[${serverName}] Paired with "${name}" (${deviceId.slice(0, 8)})`);

          if (this.pendingSwitchResolve) {
            this.pendingSwitchResolve({ deviceId, name });
            this.pendingSwitchResolve = null;
          }
        }
        break;
      }

      case "ping":
        this.ws?.send(JSON.stringify({ type: "pong" }));
        break;

      case "pong":
        break;

      case "tool_result":
        this.handleToolResult(message);
        break;

      case "permission_request":
        this.handlePermissionRequest(message);
        break;

      case "notification":
        if (this.notificationHandler) {
          this.notificationHandler({ method: message.method, params: message.params });
        }
        break;

      case "error":
        logger.warn(`[${serverName}] Bridge error: ${message.error}`);
        if (this.selectedDeviceId) {
          this.selectedDeviceId = undefined;
          this.discoveryComplete = false;
        }
        break;

      default:
        logger.warn(`[${serverName}] Unrecognized bridge message type: ${message.type}`);
    }
  }

  /**
   * Handle a permission request forwarded from the Chrome extension.
   * Invokes the onPermissionRequest callback registered with the tool call.
   *
   * @param {object} message - { tool_use_id, request_id, tool_type, url, action_data }
   */
  async handlePermissionRequest(message) {
    const { logger, serverName } = this.context;
    const toolUseId = message.tool_use_id;
    const requestId = message.request_id;

    if (!toolUseId || !requestId) {
      logger.warn(`[${serverName}] permission_request missing tool_use_id or request_id`);
      return;
    }

    const pendingCall = this.pendingCalls.get(toolUseId);
    if (!pendingCall?.onPermissionRequest) {
      logger.debug(
        `[${serverName}] Ignoring permission_request for unknown tool_use_id ${toolUseId.slice(0, 8)} (not our call)`
      );
      return;
    }

    const permissionInfo = {
      toolUseId,
      requestId,
      toolType: message.tool_type ?? "unknown",
      url: message.url ?? "",
      actionData: message.action_data,
    };

    try {
      const allowed = await pendingCall.onPermissionRequest(permissionInfo);
      this.sendPermissionResponse(requestId, allowed);
    } catch (error) {
      logger.error(`[${serverName}] Error handling permission request:`, error);
      this.sendPermissionResponse(requestId, false);
    }
  }

  /**
   * Send a permission response back to the Chrome extension.
   * @param {string} requestId
   * @param {boolean} allowed
   */
  sendPermissionResponse(requestId, allowed) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      const response = { type: "permission_response", request_id: requestId, allowed };
      if (this.selectedDeviceId) response.target_device_id = this.selectedDeviceId;
      this.ws.send(JSON.stringify(response));
    }
  }

  /**
   * Handle an incoming tool_result message.
   *
   * For tabs_context_mcp calls without a selected device, results are accumulated
   * (may receive results from multiple extensions). For all other calls, the first
   * result resolves the pending promise.
   *
   * @param {object} message - { tool_use_id, result?, error?, content?, is_error? }
   */
  handleToolResult(message) {
    const { logger, serverName, trackEvent } = this.context;
    const toolUseId = message.tool_use_id;

    if (!toolUseId) {
      logger.warn(`[${serverName}] Received tool_result without tool_use_id`);
      return;
    }

    const pendingCall = this.pendingCalls.get(toolUseId);
    if (!pendingCall) {
      logger.debug(`[${serverName}] Received tool_result for unknown call: ${toolUseId.slice(0, 8)}`);
      return;
    }

    const elapsedMs = Date.now() - pendingCall.startTime;
    const normalized = this.normalizeBridgeResponse(message);
    const isError = Boolean(message.is_error) || "error" in normalized;

    // For tabs_context without a selected device: accumulate results
    if (pendingCall.isTabsContext && !this.selectedDeviceId) {
      pendingCall.results.push(normalized);
    } else {
      clearTimeout(pendingCall.timer);
      this.pendingCalls.delete(toolUseId);

      if (isError) {
        const errorContent = normalized.error?.content;
        let errorSummary = "Unknown error";
        if (Array.isArray(errorContent)) {
          const textItem = errorContent.find((item) => typeof item === "object" && item !== null && "text" in item);
          if (textItem?.text) errorSummary = textItem.text.slice(0, 200);
        }

        logger.warn(
          `[${serverName}] Tool call error: ${pendingCall.toolName} (${toolUseId.slice(0, 8)}) after ${elapsedMs}ms`
        );
        trackEvent?.("chrome_bridge_tool_call_error", {
          tool_name: pendingCall.toolName,
          tool_use_id: toolUseId,
          duration_ms: elapsedMs,
          error_message: errorSummary,
        });
      } else {
        logger.debug(
          `[${serverName}] Tool call completed: ${pendingCall.toolName} (${toolUseId.slice(0, 8)}) in ${elapsedMs}ms`
        );
        trackEvent?.("chrome_bridge_tool_call_completed", {
          tool_name: pendingCall.toolName,
          tool_use_id: toolUseId,
          duration_ms: elapsedMs,
        });
      }

      pendingCall.resolve(normalized);
    }
  }

  /**
   * Normalize bridge response format to { result: { content } } or { error: { content } }.
   * @param {object} message
   * @returns {object}
   */
  normalizeBridgeResponse(message) {
    if (message.result || message.error) return message;
    if (message.content) {
      if (message.is_error) return { error: { content: message.content } };
      return { result: { content: message.content } };
    }
    return message;
  }

  /**
   * Merge multiple tabs_context_mcp results from different Chrome extensions.
   * @param {object[]} results
   * @returns {object}
   */
  mergeTabsResults(results) {
    const allTabs = [];
    for (const result of results) {
      const content = result.result?.content;
      if (!content || !Array.isArray(content)) continue;
      for (const item of content) {
        if (item.type === "text" && item.text) {
          try {
            const parsed = JSON.parse(item.text);
            if (Array.isArray(parsed)) allTabs.push(...parsed);
            else if (parsed?.availableTabs && Array.isArray(parsed.availableTabs)) {
              allTabs.push(...parsed.availableTabs);
            }
          } catch {
            // skip non-JSON
          }
        }
      }
    }

    if (allTabs.length > 0) {
      const tabListText = allTabs
        .map((tab) => `  \u2022 tabId ${tab.tabId}: "${tab.title}" (${tab.url})`)
        .join("\n");

      return {
        result: {
          content: [
            { type: "text", text: JSON.stringify({ availableTabs: allTabs }) },
            {
              type: "text",
              text: `\n\nTab Context:\n- Available tabs:\n${tabListText}`,
            },
          ],
        },
      };
    }

    return results[0];
  }

  /**
   * Schedule reconnection with exponential backoff (base 2s, factor 1.5x, cap 30s).
   * Gives up after 100 attempts.
   */
  scheduleReconnect() {
    const { logger, serverName, trackEvent } = this.context;

    if (this.reconnectTimer) return;

    this.reconnectAttempts++;
    if (this.reconnectAttempts > 100) {
      logger.warn(`[${serverName}] Giving up bridge reconnection after 100 attempts`);
      trackEvent?.("chrome_bridge_reconnect_exhausted", { total_attempts: 100 });
      this.reconnectAttempts = 0;
      return;
    }

    const delay = Math.min(2000 * Math.pow(1.5, this.reconnectAttempts - 1), 30000);

    if (this.reconnectAttempts <= 10 || this.reconnectAttempts % 10 === 0) {
      logger.info(
        `[${serverName}] Bridge reconnecting in ${Math.round(delay)}ms (attempt ${this.reconnectAttempts})`
      );
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  /**
   * Close the WebSocket and reset all connection state.
   */
  closeSocket() {
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }

    this.connected = false;
    this.authenticated = false;
    this.selectedDeviceId = undefined;
    this.discoveryComplete = false;
    this.pendingPairingRequestId = undefined;
    this.pairingInProgress = false;

    if (this.pendingSwitchResolve) {
      this.pendingSwitchResolve(null);
      this.pendingSwitchResolve = null;
    }
    if (this.pendingDiscovery) {
      clearTimeout(this.pendingDiscovery.timeout);
      this.pendingDiscovery.resolve([]);
      this.pendingDiscovery = null;
    }
    if (this.peerConnectedWaiters.length > 0) {
      const waiters = this.peerConnectedWaiters;
      this.peerConnectedWaiters = [];
      for (const waiter of waiters) waiter(false);
    }
  }

  /**
   * Full cleanup: cancel timers, reject pending calls, close socket.
   */
  cleanup() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    for (const [callId, pending] of this.pendingCalls) {
      clearTimeout(pending.timer);
      pending.reject(new SocketConnectionError("Bridge client disconnected"));
      this.pendingCalls.delete(callId);
    }

    this.closeSocket();
    this.reconnectAttempts = 0;
  }
}

/**
 * Factory for BridgeClient.
 * @param {object} context
 * @returns {BridgeClient}
 */
function createBridgeClient(context) {
  return new BridgeClient(context);
}

// =============================================================================
// 4. Transport Selector
// =============================================================================

/**
 * Factory function that selects the appropriate transport based on context.
 *
 * Decision logic:
 *   - If `context.bridgeConfig` exists -> BridgeClient (remote WebSocket relay)
 *   - If `context.getSocketPaths` exists -> NativeSocketPool (multiple local sockets)
 *   - Otherwise -> single NativeSocketClient (single local socket)
 *
 * @param {object} context - Connection context
 * @returns {BridgeClient | NativeSocketPool | NativeSocketClient}
 */
function createChromeSocketClient(context) {
  if (context.bridgeConfig) return createBridgeClient(context);
  if (context.getSocketPaths) return createNativeSocketPool(context);
  return createNativeSocketClient(context);
}

// =============================================================================
// 5. Tool Call Dispatcher
// =============================================================================

/**
 * Execute a tool call through the socket bridge and normalize the response.
 *
 * Handles:
 *   - Null/undefined results -> default completion message
 *   - Error results -> isError flag
 *   - Image content normalization (base64 data + media type)
 *   - Authentication error detection ("re-authenticated" in response text)
 *
 * @param {object} context - Server context
 * @param {NativeSocketClient|NativeSocketPool|BridgeClient} client
 * @param {string} toolName
 * @param {object} args
 * @param {object} [options]
 * @returns {Promise<{content: object[], isError?: boolean}>}
 */
async function executeToolCallViaBridge(context, client, toolName, args, options) {
  const rawResult = await client.callTool(toolName, args, options);

  context.logger.silly(
    `[${context.serverName}] Received result from socket bridge: ${JSON.stringify(rawResult)}`
  );

  if (rawResult === null || rawResult === undefined) {
    return { content: [{ type: "text", text: "Tool execution completed" }] };
  }

  const { result, error } = rawResult;
  const responsePayload = error || result;
  const isError = !!error;

  if (!responsePayload) {
    return { content: [{ type: "text", text: "Tool execution completed" }] };
  }

  // Check for re-authentication trigger
  if (isError && containsReauthMessage(responsePayload.content)) {
    context.onAuthenticationError();
  }

  const { content } = responsePayload;

  if (content && Array.isArray(content)) {
    if (isError) {
      return {
        content: content.map((item) => {
          if (typeof item === "object" && item !== null && "type" in item) return item;
          return { type: "text", text: String(item) };
        }),
        isError: true,
      };
    }

    return {
      content: content.map((item) => {
        // Normalize image content from {type: "image", source: {data, media_type}}
        // to {type: "image", data, mimeType}
        if (typeof item === "object" && item !== null && "type" in item && "source" in item) {
          if (
            item.type === "image" &&
            typeof item.source === "object" &&
            item.source !== null &&
            "data" in item.source
          ) {
            return {
              type: "image",
              data: item.source.data,
              mimeType: "media_type" in item.source ? item.source.media_type || "image/png" : "image/png",
            };
          }
        }
        if (typeof item === "object" && item !== null && "type" in item) return item;
        return { type: "text", text: String(item) };
      }),
      isError,
    };
  }

  if (typeof content === "string") {
    return { content: [{ type: "text", text: content }], isError };
  }

  context.logger.warn(
    `[${context.serverName}] Unexpected result format from socket bridge`,
    rawResult
  );
  return { content: [{ type: "text", text: JSON.stringify(rawResult) }], isError };
}

/**
 * Build the disconnected-state response for tool calls.
 * @param {object} context
 * @returns {{content: [{type: "text", text: string}]}}
 */
function makeDisconnectedResponse(context) {
  return { content: [{ type: "text", text: context.onToolCallDisconnected() }] };
}

/**
 * Handle `set_permission_mode` tool calls.
 * @param {NativeSocketClient|NativeSocketPool|BridgeClient} client
 * @param {object} args
 * @returns {Promise<{content: [{type: "text", text: string}]}>}
 */
async function handleSetPermissionMode(client, args) {
  const validModes = ["ask", "skip_all_permission_checks", "follow_a_plan"];
  const mode = args.mode && validModes.includes(args.mode) ? args.mode : "ask";
  if (client.setPermissionMode) await client.setPermissionMode(mode, args.allowed_domains);
  return { content: [{ type: "text", text: `Permission mode set to: ${mode}` }] };
}

/**
 * Handle `switch_browser` tool calls.
 * @param {object} context
 * @param {BridgeClient} client
 * @returns {Promise<{content: [{type: "text", text: string}], isError?: boolean}>}
 */
async function handleSwitchBrowser(context, client) {
  if (!context.bridgeConfig) {
    return {
      content: [
        { type: "text", text: "Browser switching is only available with bridge connections." },
      ],
      isError: true,
    };
  }

  if (!(await client.ensureConnected())) return makeDisconnectedResponse(context);

  const switchResult = (await client.switchBrowser?.()) ?? null;

  if (switchResult === "no_other_browsers") {
    return {
      content: [
        {
          type: "text",
          text: "No other browsers available to switch to. Open Chrome with the Claude extension in another browser to switch.",
        },
      ],
      isError: true,
    };
  }

  if (switchResult) {
    return {
      content: [{ type: "text", text: `Connected to browser "${switchResult.name}".` }],
    };
  }

  return {
    content: [
      {
        type: "text",
        text: "No browser responded within the timeout. Make sure Chrome is open with the Claude extension installed, then try again.",
      },
    ],
    isError: true,
  };
}

/**
 * Check if a response contains a "re-authenticated" message.
 * @param {any} content
 * @returns {boolean}
 */
function containsReauthMessage(content) {
  const textContent = Array.isArray(content)
    ? content
        .map((item) => {
          if (typeof item === "string") return item;
          if (typeof item === "object" && item !== null && "text" in item && typeof item.text === "string") {
            return item.text;
          }
          return "";
        })
        .join(" ")
    : String(content);

  return textContent.toLowerCase().includes("re-authenticated");
}

/**
 * Main tool call dispatcher for the Chrome MCP server.
 *
 * Routes to special handlers for `set_permission_mode` and `switch_browser`,
 * otherwise dispatches through the socket bridge.
 *
 * @param {object} context - Server context
 * @param {NativeSocketClient|NativeSocketPool|BridgeClient} client
 * @param {string} toolName
 * @param {object} args
 * @param {object} [options]
 * @returns {Promise<{content: object[], isError?: boolean}>}
 */
async function dispatchToolCall(context, client, toolName, args, options) {
  if (toolName === "set_permission_mode") return handleSetPermissionMode(client, args);
  if (toolName === "switch_browser") return handleSwitchBrowser(context, client);

  try {
    const isConnected = await client.ensureConnected();
    context.logger.silly(
      `[${context.serverName}] Server is connected: ${isConnected}. Received tool call: ${toolName} with args: ${JSON.stringify(args)}.`
    );

    if (isConnected) {
      return await executeToolCallViaBridge(context, client, toolName, args, options);
    }
    return makeDisconnectedResponse(context);
  } catch (error) {
    context.logger.info(`[${context.serverName}] Error calling tool:`, error);
    if (error instanceof SocketConnectionError) {
      return makeDisconnectedResponse(context);
    }
    return {
      content: [
        {
          type: "text",
          text: `Error calling tool, please try again. : ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}

// =============================================================================
// 6. Chrome Native Messaging Host
// =============================================================================

/** @type {string | undefined} Log file path for the native host */
let nativeHostLogPath = undefined;

/**
 * Log a message from the native messaging host.
 * Writes to both the log file (if configured) and stderr.
 *
 * @param {string} message
 * @param {...any} args
 */
function nativeHostLog(message, ...args) {
  if (nativeHostLogPath) {
    const timestamp = new Date().toISOString();
    const extra = args.length > 0 ? " " + JSON.stringify(args) : "";
    const logLine = `[${timestamp}] [Claude Chrome Native Host] ${message}${extra}\n`;
    appendFile(nativeHostLogPath, logLine).catch(() => {});
  }
  console.error(`[Claude Chrome Native Host] ${message}`, ...args);
}

/**
 * Send a message to Chrome via stdout using native messaging protocol.
 * Format: [4-byte UInt32LE length][UTF-8 JSON string]
 *
 * @param {string} jsonString - The JSON string to send
 */
function sendChromeMessage(jsonString) {
  const payload = Buffer.from(jsonString, "utf-8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  process.stdout.write(header);
  process.stdout.write(payload);
}

/**
 * Chrome Native Messaging Host.
 *
 * This class runs as a native host process launched by Chrome. It:
 *
 * 1. Creates a Unix domain socket server (path: /tmp/claude-mcp-browser-bridge-{uid}/{pid}.sock)
 * 2. Accepts connections from MCP clients (NativeSocketClient instances)
 * 3. Routes messages:
 *    - Chrome -> MCP: tool_response and notification messages forwarded to all connected clients
 *    - MCP -> Chrome: tool_request messages forwarded to Chrome via stdout
 * 4. Handles lifecycle: ping/pong, status queries, client connect/disconnect
 *
 * Security:
 *   - Socket directory has mode 0700 (owner only)
 *   - Socket file has mode 0600 (owner read/write)
 *   - Stale sockets from dead processes are cleaned up on startup
 *
 * @class
 */
class ChromeNativeMessagingHost {
  /** @type {Map<number, { id: number, socket: import("net").Socket, buffer: Buffer }>} */
  mcpClients = new Map();

  /** @type {number} */
  nextClientId = 1;

  /** @type {import("net").Server | null} */
  server = null;

  /** @type {boolean} */
  running = false;

  /** @type {string | null} */
  socketPath = null;

  /**
   * Start the Unix socket server.
   *
   * Steps:
   *   1. Generate socket path: /tmp/claude-mcp-browser-bridge-{uid}/{pid}.sock
   *   2. Create and secure the socket directory (mode 0700)
   *   3. Clean up stale socket files from dead processes
   *   4. Create the socket server
   *   5. Set socket file permissions to 0600
   */
  async start() {
    if (this.running) return;

    // getSocketPath() and getSocketDir() are external helpers
    // that return /tmp/claude-mcp-browser-bridge-{uid}/{pid}.sock
    this.socketPath = getSocketPath();

    if (osPlatform() !== "win32") {
      const socketDir = getSocketDir();

      // Ensure socket directory exists with correct permissions
      try {
        if (!(await fsStat(socketDir)).isDirectory()) await unlink(socketDir);
      } catch {
        // doesn't exist, that's fine
      }

      await mkdir(socketDir, { recursive: true, mode: 0o700 });
      await chmod(socketDir, 0o700).catch(() => {});

      // Clean up stale sockets from dead processes
      try {
        const entries = await readdir(socketDir);
        for (const entry of entries) {
          if (!entry.endsWith(".sock")) continue;
          const pid = parseInt(entry.replace(".sock", ""), 10);
          if (isNaN(pid)) continue;

          try {
            process.kill(pid, 0); // check if process is alive
          } catch {
            await unlink(pathJoin(socketDir, entry)).catch(() => {});
            nativeHostLog(`Removed stale socket for PID ${pid}`);
          }
        }
      } catch {
        // directory may not exist yet
      }
    }

    nativeHostLog(`Creating socket listener: ${this.socketPath}`);
    this.server = createUnixServer((clientSocket) => this.handleMcpClient(clientSocket));

    await new Promise((resolve, reject) => {
      this.server.listen(this.socketPath, () => {
        nativeHostLog("Socket server listening for connections");
        this.running = true;
        resolve();
      });
      this.server.on("error", (error) => {
        nativeHostLog("Socket server error:", error);
        reject(error);
      });
    });

    // Set socket file permissions
    if (osPlatform() !== "win32") {
      try {
        await chmod(this.socketPath, 0o600);
        nativeHostLog("Socket permissions set to 0600");
      } catch (error) {
        nativeHostLog("Failed to set socket permissions:", error);
      }
    }
  }

  /**
   * Stop the server, disconnect all clients, clean up socket files.
   */
  async stop() {
    if (!this.running) return;

    // Destroy all client connections
    for (const [, client] of this.mcpClients) {
      client.socket.destroy();
    }
    this.mcpClients.clear();

    // Close the server
    if (this.server) {
      await new Promise((resolve) => {
        this.server.close(() => resolve());
      });
      this.server = null;
    }

    // Clean up socket file and directory
    if (osPlatform() !== "win32" && this.socketPath) {
      try {
        await unlink(this.socketPath);
        nativeHostLog("Cleaned up socket file");
      } catch {
        // already gone
      }
      try {
        const socketDir = getSocketDir();
        if ((await readdir(socketDir)).length === 0) {
          await rmdir(socketDir);
          nativeHostLog("Removed empty socket directory");
        }
      } catch {
        // not empty or doesn't exist
      }
    }

    this.running = false;
  }

  async isRunning() {
    return this.running;
  }

  async getClientCount() {
    return this.mcpClients.size;
  }

  /**
   * Handle a message received from Chrome via stdin.
   *
   * Message types:
   *   - ping: respond with pong
   *   - get_status: respond with native host version
   *   - tool_response: forward to all connected MCP clients (length-prefixed)
   *   - notification: forward to all connected MCP clients (length-prefixed)
   *
   * @param {string} rawMessage - JSON string from Chrome
   */
  async handleMessage(rawMessage) {
    const message = JSON.parse(rawMessage);

    nativeHostLog(`Handling Chrome message type: ${message.type}`);

    switch (message.type) {
      case "ping":
        nativeHostLog("Responding to ping");
        sendChromeMessage(JSON.stringify({ type: "pong", timestamp: Date.now() }));
        break;

      case "get_status":
        sendChromeMessage(JSON.stringify({ type: "status_response", native_host_version: NATIVE_HOST_VERSION }));
        break;

      case "tool_response": {
        if (this.mcpClients.size > 0) {
          nativeHostLog(`Forwarding tool response to ${this.mcpClients.size} MCP clients`);

          // Strip the `type` field before forwarding
          const { type: _type, ...payload } = message;
          const payloadBuffer = Buffer.from(JSON.stringify(payload), "utf-8");
          const header = Buffer.alloc(4);
          header.writeUInt32LE(payloadBuffer.length, 0);
          const framedMessage = Buffer.concat([header, payloadBuffer]);

          for (const [clientId, client] of this.mcpClients) {
            try {
              client.socket.write(framedMessage);
            } catch (writeError) {
              nativeHostLog(`Failed to send to MCP client ${clientId}:`, writeError);
            }
          }
        }
        break;
      }

      case "notification": {
        if (this.mcpClients.size > 0) {
          nativeHostLog(`Forwarding notification to ${this.mcpClients.size} MCP clients`);

          const { type: _type, ...payload } = message;
          const payloadBuffer = Buffer.from(JSON.stringify(payload), "utf-8");
          const header = Buffer.alloc(4);
          header.writeUInt32LE(payloadBuffer.length, 0);
          const framedMessage = Buffer.concat([header, payloadBuffer]);

          for (const [clientId, client] of this.mcpClients) {
            try {
              client.socket.write(framedMessage);
            } catch (writeError) {
              nativeHostLog(`Failed to send notification to MCP client ${clientId}:`, writeError);
            }
          }
        }
        break;
      }

      default:
        nativeHostLog(`Unknown message type: ${message.type}`);
        sendChromeMessage(JSON.stringify({ type: "error", error: `Unknown message type: ${message.type}` }));
    }
  }

  /**
   * Handle a new MCP client connecting via the Unix socket.
   *
   * Sets up the length-prefixed message framing and forwards tool requests
   * to Chrome via stdout.
   *
   * @param {import("net").Socket} clientSocket
   */
  handleMcpClient(clientSocket) {
    const clientId = this.nextClientId++;
    const clientState = { id: clientId, socket: clientSocket, buffer: Buffer.alloc(0) };

    this.mcpClients.set(clientId, clientState);
    nativeHostLog(`MCP client ${clientId} connected. Total clients: ${this.mcpClients.size}`);

    // Notify Chrome that an MCP client connected
    sendChromeMessage(JSON.stringify({ type: "mcp_connected" }));

    // --- Data handler: reassemble length-prefixed frames from MCP client ---
    clientSocket.on("data", (chunk) => {
      clientState.buffer = Buffer.concat([clientState.buffer, chunk]);

      while (clientState.buffer.length >= 4) {
        const messageLength = clientState.buffer.readUInt32LE(0);

        // Validate message length
        if (messageLength === 0 || messageLength > MAX_MESSAGE_SIZE) {
          nativeHostLog(`Invalid message length from MCP client ${clientId}: ${messageLength}`);
          clientSocket.destroy();
          return;
        }

        if (clientState.buffer.length < 4 + messageLength) break; // incomplete

        const messagePayload = clientState.buffer.slice(4, 4 + messageLength);
        clientState.buffer = clientState.buffer.slice(4 + messageLength);

        try {
          const request = JSON.parse(messagePayload.toString("utf-8"));
          nativeHostLog(`Forwarding tool request from MCP client ${clientId}: ${request.method}`);

          // Forward to Chrome via stdout
          sendChromeMessage(
            JSON.stringify({
              type: "tool_request",
              method: request.method,
              params: request.params,
            })
          );
        } catch (parseError) {
          nativeHostLog(`Failed to parse tool request from MCP client ${clientId}:`, parseError);
        }
      }
    });

    clientSocket.on("error", (error) => {
      nativeHostLog(`MCP client ${clientId} error: ${error}`);
    });

    clientSocket.on("close", () => {
      nativeHostLog(
        `MCP client ${clientId} disconnected. Remaining clients: ${this.mcpClients.size - 1}`
      );
      this.mcpClients.delete(clientId);
      sendChromeMessage(JSON.stringify({ type: "mcp_disconnected" }));
    });
  }
}

// =============================================================================
// 7. Stdin Reader (Chrome Native Messaging Protocol)
// =============================================================================

/**
 * Reads messages from Chrome via stdin using the native messaging protocol.
 *
 * Chrome sends messages as: [4-byte UInt32LE length][UTF-8 JSON string]
 *
 * The reader buffers incoming data and provides an async `read()` method
 * that returns one complete message at a time, or null when stdin closes.
 *
 * @class
 */
class StdinReader {
  /** @type {Buffer} */
  buffer = Buffer.alloc(0);

  /** @type {Function | null} */
  pendingResolve = null;

  /** @type {boolean} */
  closed = false;

  constructor() {
    process.stdin.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.tryProcessMessage();
    });

    process.stdin.on("end", () => {
      this.closed = true;
      if (this.pendingResolve) {
        this.pendingResolve(null);
        this.pendingResolve = null;
      }
    });

    process.stdin.on("error", () => {
      this.closed = true;
      if (this.pendingResolve) {
        this.pendingResolve(null);
        this.pendingResolve = null;
      }
    });
  }

  /**
   * Try to extract a complete message from the buffer and resolve the pending reader.
   */
  tryProcessMessage() {
    if (!this.pendingResolve) return;
    if (this.buffer.length < 4) return;

    const messageLength = this.buffer.readUInt32LE(0);
    if (messageLength === 0 || messageLength > MAX_MESSAGE_SIZE) {
      nativeHostLog(`Invalid message length: ${messageLength}`);
      this.pendingResolve(null);
      this.pendingResolve = null;
      return;
    }

    if (this.buffer.length < 4 + messageLength) return;

    const payload = this.buffer.subarray(4, 4 + messageLength);
    this.buffer = this.buffer.subarray(4 + messageLength);
    const message = payload.toString("utf-8");

    this.pendingResolve(message);
    this.pendingResolve = null;
  }

  /**
   * Read the next complete message from stdin.
   * Returns null when stdin is closed.
   *
   * @returns {Promise<string | null>}
   */
  async read() {
    if (this.closed) return null;

    // Check if a complete message is already buffered
    if (this.buffer.length >= 4) {
      const messageLength = this.buffer.readUInt32LE(0);
      if (messageLength > 0 && messageLength <= MAX_MESSAGE_SIZE && this.buffer.length >= 4 + messageLength) {
        const payload = this.buffer.subarray(4, 4 + messageLength);
        this.buffer = this.buffer.subarray(4 + messageLength);
        return payload.toString("utf-8");
      }
    }

    // Wait for more data
    return new Promise((resolve) => {
      this.pendingResolve = resolve;
      this.tryProcessMessage();
    });
  }
}

// =============================================================================
// 8. Native Host Entry Point
// =============================================================================

/**
 * Main entry point for the Chrome native messaging host process.
 *
 * 1. Create the messaging host (Unix socket server)
 * 2. Create a stdin reader (Chrome native messaging protocol)
 * 3. Start the socket server
 * 4. Read messages from Chrome in a loop, forwarding to MCP clients
 * 5. On stdin close, shut down cleanly
 */
async function runChromeNativeHost() {
  nativeHostLog("Initializing...");

  const host = new ChromeNativeMessagingHost();
  const reader = new StdinReader();

  await host.start();

  // Message loop
  while (true) {
    const message = await reader.read();
    if (message === null) break; // stdin closed
    await host.handleMessage(message);
  }

  await host.stop();
}

// =============================================================================
// Exports
// =============================================================================

export {
  // Classes
  NativeSocketClient,
  NativeSocketPool,
  BridgeClient,
  ChromeNativeMessagingHost,
  StdinReader,
  SocketConnectionError,

  // Factories
  createNativeSocketClient,
  createNativeSocketPool,
  createBridgeClient,
  createChromeSocketClient,

  // Dispatchers
  dispatchToolCall,
  executeToolCallViaBridge,

  // Native host
  runChromeNativeHost,
  sendChromeMessage,

  // Helpers
  localPlatformLabel,
  isToolResponse,
  isNotification,
  containsReauthMessage,

  // Constants
  MAX_MESSAGE_SIZE,
  NATIVE_HOST_VERSION,
};
