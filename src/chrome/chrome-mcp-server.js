/**
 * Chrome MCP Server Integration
 *
 * Deobfuscated from cli.js — the complete MCP server, transport clients,
 * native messaging host, and Chrome extension bridge communication layer.
 *
 * Architecture overview:
 *
 *   Claude Code CLI
 *        |
 *        |  (in-process or stdio MCP)
 *        v
 *   ChromeMcpServer (nL6 / McpServer)          <-- creates the MCP server
 *        |
 *        |  tools/list -> BROWSER_TOOLS
 *        |  tools/call -> executeToolCall()
 *        |
 *        v
 *   BridgeClient (je6)  -- WebSocket to bridge.claudeusercontent.com
 *        OR
 *   SocketClient (n8A)  -- local Unix socket to native host
 *        OR
 *   SocketClientPool (z3A) -- multiple local sockets with tab routing
 *        |
 *        |  tool_call / tool_result messages
 *        v
 *   NativeMessagingHost (Sfq)
 *        |
 *        |  Chrome Native Messaging protocol (length-prefixed JSON on stdio)
 *        v
 *   Chrome Extension
 *
 * Original obfuscated identifiers:
 *   j61   -> createClaudeForChromeMcpServer  (factory function)
 *   Efq   -> createChromeContext             (builds context config)
 *   QMz   -> runClaudeInChromeMcpServer      (stdio MCP entry point)
 *   Yp1   -> createChromeSocketClient        (client factory: bridge vs socket)
 *   Je6   -> createWebSocketBridgeClient     (WebSocket bridge client factory)
 *   je6   -> WebSocketBridgeClient           (class)
 *   Oe6   -> createLocalSocketClient         (local socket client factory)
 *   n8A   -> LocalSocketClient               (class)
 *   w3A   -> createSocketClientPool          (pool factory)
 *   z3A   -> SocketClientPool                (class)
 *   Sfq   -> NativeMessagingBridge           (native host server class)
 *   hfq   -> StdinMessageReader              (native messaging stdin parser)
 *   oMz   -> runChromeNativeHost             (native host entry point)
 *   l26   -> sendNativeMessage               (write to stdout)
 *   RH    -> nativeHostLog                   (log to stderr + file)
 *   Op6   -> getSocketDir                    (socket directory path)
 *   kM1   -> getSocketPath                   (per-PID socket path)
 *   c_4   -> getAvailableSocketPaths         (discover all sockets)
 *   lN8   -> getUsername                     (os.userInfo fallback)
 *   xZ    -> SocketConnectionError           (custom error class)
 *   nL6   -> McpServer (from @modelcontextprotocol/sdk)
 *   oE6   -> ListToolsRequestSchema
 *   A76   -> CallToolRequestSchema
 *   KL6   -> StdioServerTransport
 *   fV8   -> LinkedTransport                 (in-process transport pair)
 *   V0    -> WebSocket (from 'ws' package)
 *   Lfq   -> ChromeLogger                    (logger adapter)
 *   rMz   -> NATIVE_HOST_VERSION ("1.0.0")
 *   yl8   -> MAX_MESSAGE_SIZE (1 MB)
 *   r8A   -> PEER_WAIT_TIMEOUT_MS (10000)
 *   _oq   -> EXTENSION_DISCOVERY_TIMEOUT_MS (5000)
 *   gMz   -> ALLOWED_EVENT_STRING_KEYS
 *   Cfq   -> nativeHostLogPath (debug file, undefined by default)
 *
 * @module chrome-mcp-server
 */

const { createServer } = require("net");
const { platform } = require("os");
const { join, dirname } = require("path");
const {
  appendFile,
  chmod,
  mkdir,
  readdir,
  rmdir,
  stat,
  unlink,
} = require("fs/promises");
const { format } = require("util");

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const NATIVE_HOST_VERSION = "1.0.0";

/** Maximum size of a single native messaging / socket message (1 MiB) */
const MAX_MESSAGE_SIZE = 1_048_576;

/** Timeout (ms) waiting for a Chrome extension to connect via bridge */
const PEER_WAIT_TIMEOUT_MS = 10_000;

/** Timeout (ms) for the bridge extension discovery query */
const EXTENSION_DISCOVERY_TIMEOUT_MS = 5_000;

/** Install help URL */
const CHROME_INSTALL_URL = "https://claude.ai/chrome";

/** Bug report URL */
const BUG_REPORT_URL =
  "https://github.com/anthropics/claude-code/issues/new?labels=bug,claude-in-chrome";

/** Set of event property keys that are allowed as strings (others are numeric/boolean) */
const ALLOWED_EVENT_STRING_KEYS = new Set(["bridge_status", "error_type", "tool_name"]);

// ---------------------------------------------------------------------------
// Socket path helpers
// ---------------------------------------------------------------------------

/**
 * Returns the OS username (used as socket directory suffix).
 * Falls back to env vars if os.userInfo() throws.
 * Original: lN8
 */
function getUsername() {
  try {
    const os = require("os");
    return os.userInfo().username || "default";
  } catch {
    return process.env.USER || process.env.USERNAME || "default";
  }
}

/**
 * Returns the directory path for all bridge sockets for this user.
 * Format: /tmp/claude-mcp-browser-bridge-{username}
 * Original: Op6
 */
function getSocketDir() {
  return `/tmp/claude-mcp-browser-bridge-${getUsername()}`;
}

/**
 * Returns the socket path for the current process.
 * On Windows, uses a named pipe. On Unix, a .sock file in the socket dir.
 * Format: /tmp/claude-mcp-browser-bridge-{username}/{pid}.sock
 * Original: kM1
 */
function getSocketPath() {
  if (platform() === "win32") {
    return `\\\\.\\pipe\\claude-mcp-browser-bridge-${getUsername()}`;
  }
  return join(getSocketDir(), `${process.pid}.sock`);
}

/**
 * Discovers all available socket paths (for multi-socket pool mode).
 * Scans the socket directory for .sock files and also checks tmpdir.
 * Original: c_4
 */
function getAvailableSocketPaths() {
  if (platform() === "win32") {
    return [`\\\\.\\pipe\\claude-mcp-browser-bridge-${getUsername()}`];
  }

  const paths = [];
  const dir = getSocketDir();
  try {
    const { readdirSync } = require("fs");
    const entries = readdirSync(dir);
    for (const entry of entries) {
      if (entry.endsWith(".sock")) paths.push(join(dir, entry));
    }
  } catch {}

  // Also check standard tmp locations
  const { tmpdir } = require("os");
  const pipeName = `claude-mcp-browser-bridge-${getUsername()}`;
  const tmpPath = join(tmpdir(), pipeName);
  const altPath = `/tmp/${pipeName}`;
  if (!paths.includes(tmpPath)) paths.push(tmpPath);
  if (tmpPath !== altPath && !paths.includes(altPath)) paths.push(altPath);

  return paths;
}

// ---------------------------------------------------------------------------
// SocketConnectionError
// ---------------------------------------------------------------------------

/**
 * Custom error thrown for socket/bridge connection failures.
 * Original: xZ
 */
class SocketConnectionError extends Error {
  constructor(message) {
    super(message);
    this.name = "SocketConnectionError";
  }
}

// ---------------------------------------------------------------------------
// LocalSocketClient (n8A)
// ---------------------------------------------------------------------------

/**
 * Connects to the NativeMessagingBridge via a local Unix domain socket.
 * Uses a length-prefixed (4-byte LE) JSON protocol.
 *
 * Features:
 * - Auto-reconnect with exponential backoff (1s base, 1.5x, max 30s)
 * - Socket security validation (ownership, permissions on Unix)
 * - Single pending response callback (request/response is serial)
 *
 * Original: n8A
 */
class LocalSocketClient {
  /** @type {import('net').Socket | null} */
  socket = null;
  connected = false;
  connecting = false;
  /** @type {((response: object) => void) | null} */
  responseCallback = null;
  /** @type {((notification: object) => void) | null} */
  notificationHandler = null;
  /** @type {Buffer} */
  responseBuffer = Buffer.alloc(0);
  reconnectAttempts = 0;
  maxReconnectAttempts = 10;
  reconnectDelay = 1000;
  reconnectTimer = null;
  disableAutoReconnect = false;
  /** @type {object} Chrome context */
  context;

  constructor(context) {
    this.context = context;
  }

  /**
   * Connects to the Unix socket at context.socketPath.
   * Validates socket security (file permissions, ownership) before connecting.
   */
  async connect() {
    const { serverName, logger } = this.context;
    if (this.connecting) {
      logger.info(`[${serverName}] Already connecting, skipping duplicate attempt`);
      return;
    }

    this.closeSocket();
    this.connecting = true;

    const socketPath = this.context.getSocketPath?.() ?? this.context.socketPath;
    logger.info(`[${serverName}] Attempting to connect to: ${socketPath}`);

    try {
      await this.validateSocketSecurity(socketPath);
    } catch (err) {
      this.connecting = false;
      logger.info(`[${serverName}] Security validation failed:`, err);
      return;
    }

    const { createConnection } = require("net");
    this.socket = createConnection(socketPath);

    const connectTimeout = setTimeout(() => {
      if (!this.connected) {
        logger.info(`[${serverName}] Connection attempt timed out after 5000ms`);
        this.closeSocket();
        this.scheduleReconnect();
      }
    }, 5000);

    this.socket.on("connect", () => {
      clearTimeout(connectTimeout);
      this.connected = true;
      this.connecting = false;
      this.reconnectAttempts = 0;
      logger.info(`[${serverName}] Successfully connected to bridge server`);
    });

    this.socket.on("data", (chunk) => {
      this.responseBuffer = Buffer.concat([this.responseBuffer, chunk]);
      while (this.responseBuffer.length >= 4) {
        const msgLen = this.responseBuffer.readUInt32LE(0);
        if (this.responseBuffer.length < 4 + msgLen) break;
        const msgBuf = this.responseBuffer.slice(4, 4 + msgLen);
        this.responseBuffer = this.responseBuffer.slice(4 + msgLen);
        try {
          const parsed = JSON.parse(msgBuf.toString("utf-8"));
          if (isNotification(parsed)) {
            logger.info(`[${serverName}] Received notification: ${parsed.method}`);
            this.notificationHandler?.(parsed);
          } else if (isToolResponse(parsed)) {
            logger.info(`[${serverName}] Received tool response`);
            this.handleResponse(parsed);
          } else {
            logger.info(`[${serverName}] Received unknown message`);
          }
        } catch (err) {
          logger.info(`[${serverName}] Failed to parse message:`, err);
        }
      }
    });

    this.socket.on("error", (err) => {
      clearTimeout(connectTimeout);
      logger.info(`[${serverName}] Socket error (code: ${err.code}):`, err);
      this.connected = false;
      this.connecting = false;
      const retryableCodes = ["ECONNREFUSED", "ECONNRESET", "EPIPE", "ENOENT", "EOPNOTSUPP", "ECONNABORTED"];
      if (err.code && retryableCodes.includes(err.code)) {
        this.scheduleReconnect();
      }
    });

    this.socket.on("close", () => {
      clearTimeout(connectTimeout);
      this.connected = false;
      this.connecting = false;
      this.scheduleReconnect();
    });
  }

  /**
   * Exponential backoff reconnection scheduler.
   * Gives up after 100 attempts, resets, then retries on next tool call.
   */
  scheduleReconnect() {
    const { serverName, logger } = this.context;
    if (this.disableAutoReconnect) return;
    if (this.reconnectTimer) return;

    this.reconnectAttempts++;
    const maxAttempts = 100;
    if (this.reconnectAttempts > maxAttempts) {
      logger.info(`[${serverName}] Giving up after ${maxAttempts} attempts. Will retry on next tool call.`);
      this.reconnectAttempts = 0;
      return;
    }

    const delay = Math.min(
      this.reconnectDelay * Math.pow(1.5, this.reconnectAttempts - 1),
      30000
    );

    if (this.reconnectAttempts <= this.maxReconnectAttempts) {
      logger.info(`[${serverName}] Reconnecting in ${Math.round(delay)}ms (attempt ${this.reconnectAttempts})`);
    } else if (this.reconnectAttempts % 10 === 0) {
      logger.info(`[${serverName}] Still polling for native host (attempt ${this.reconnectAttempts})`);
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  /** Resolves the single pending response callback. */
  handleResponse(response) {
    if (this.responseCallback) {
      const cb = this.responseCallback;
      this.responseCallback = null;
      cb(response);
    }
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /**
   * Ensures the socket is connected, waiting up to 5s.
   * @returns {Promise<boolean>}
   */
  async ensureConnected() {
    const { serverName } = this.context;
    if (this.connected && this.socket) return true;
    if (!this.socket && !this.connecting) await this.connect();

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new SocketConnectionError(`[${serverName}] Connection attempt timed out after 5000ms`));
      }, 5000);

      const check = () => {
        if (this.connected) { clearTimeout(timeout); resolve(true); }
        else setTimeout(check, 500);
      };
      check();
    });
  }

  /**
   * Sends a length-prefixed JSON request and waits for the response.
   * @param {object} request
   * @param {number} [timeoutMs=30000]
   * @returns {Promise<object>}
   */
  async sendRequest(request, timeoutMs = 30000) {
    const { serverName } = this.context;
    if (!this.socket) throw new SocketConnectionError(`[${serverName}] Cannot send request: not connected`);

    const socket = this.socket;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.responseCallback = null;
        reject(new SocketConnectionError(`[${serverName}] Tool request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.responseCallback = (response) => {
        clearTimeout(timer);
        resolve(response);
      };

      const json = JSON.stringify(request);
      const data = Buffer.from(json, "utf-8");
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32LE(data.length, 0);
      socket.write(Buffer.concat([header, data]));
    });
  }

  /**
   * Calls a tool through the native messaging bridge.
   * Sends { method: "execute_tool", params: { client_id, tool, args } }.
   *
   * @param {string} toolName
   * @param {object} toolArgs
   * @returns {Promise<object>}
   */
  async callTool(toolName, toolArgs) {
    const request = {
      method: "execute_tool",
      params: {
        client_id: this.context.clientTypeId,
        tool: toolName,
        args: toolArgs,
      },
    };
    return this.sendRequestWithRetry(request);
  }

  /** Sends with one retry after forced reconnect on SocketConnectionError. */
  async sendRequestWithRetry(request) {
    const { serverName, logger } = this.context;
    try {
      return await this.sendRequest(request);
    } catch (err) {
      if (!(err instanceof SocketConnectionError)) throw err;
      logger.info(`[${serverName}] Connection error, forcing reconnect and retrying: ${err.message}`);
      this.closeSocket();
      await this.ensureConnected();
      return await this.sendRequest(request);
    }
  }

  async setPermissionMode(_mode, _domains) {
    // No-op for local socket client (permissions handled by extension directly)
  }

  isConnected() {
    return this.connected;
  }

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

  disconnect() {
    this.cleanup();
  }

  /**
   * Validates Unix socket file security before connecting.
   * Checks: file is a socket, permissions are 0600, owned by current user.
   * Parent directory must be 0700 and owned by current user.
   */
  async validateSocketSecurity(socketPath) {
    const { serverName, logger } = this.context;
    if (platform() === "win32") return;

    try {
      // Validate parent directory
      const dirPath = dirname(socketPath);
      const dirName = dirPath.split("/").pop() || "";
      if (dirName.startsWith("claude-mcp-browser-bridge-")) {
        try {
          const dirStat = await stat(dirPath);
          if (dirStat.isDirectory()) {
            const dirPerms = dirStat.mode & 0o777;
            if (dirPerms !== 0o700) {
              throw new Error(
                `[${serverName}] Insecure socket directory permissions: ${dirPerms.toString(8)} (expected 0700). Directory may have been tampered with.`
              );
            }
            const uid = process.getuid?.();
            if (uid !== undefined && dirStat.uid !== uid) {
              throw new Error(
                `Socket directory not owned by current user (uid: ${uid}, dir uid: ${dirStat.uid}). Potential security risk.`
              );
            }
          }
        } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
      }

      // Validate socket file
      const socketStat = await stat(socketPath);
      if (!socketStat.isSocket()) {
        throw new Error(`[${serverName}] Path exists but it's not a socket: ${socketPath}`);
      }

      const perms = socketStat.mode & 0o777;
      if (perms !== 0o600) {
        throw new Error(
          `[${serverName}] Insecure socket permissions: ${perms.toString(8)} (expected 0600). Socket may have been tampered with.`
        );
      }

      const uid = process.getuid?.();
      if (uid !== undefined && socketStat.uid !== uid) {
        throw new Error(
          `Socket not owned by current user (uid: ${uid}, socket uid: ${socketStat.uid}). Potential security risk.`
        );
      }

      logger.info(`[${serverName}] Socket security validation passed`);
    } catch (err) {
      if (err.code === "ENOENT") {
        logger.info(`[${serverName}] Socket not found, will be created by server`);
        return;
      }
      throw err;
    }
  }
}

/**
 * Factory for LocalSocketClient.
 * Original: Oe6
 */
function createLocalSocketClient(context) {
  return new LocalSocketClient(context);
}

// ---------------------------------------------------------------------------
// WebSocketBridgeClient (je6)
// ---------------------------------------------------------------------------

/**
 * Connects to the Chrome extension via the Anthropic WebSocket relay bridge.
 * URL pattern: wss://bridge.claudeusercontent.com/chrome/{userId}
 *
 * Features:
 * - OAuth token authentication
 * - Extension discovery + device pairing (multi-browser support)
 * - Permission mode forwarding (ask / skip_all / follow_a_plan)
 * - Allowed domains forwarding for plan-based permission
 * - Permission request handling (extension asks CLI for confirmation)
 * - Tabs context merging from multiple extensions
 * - Auto-reconnect with exponential backoff
 *
 * Bridge message types (inbound):
 *   paired, waiting, peer_connected, peer_disconnected,
 *   extensions_list, pairing_response, ping, pong,
 *   tool_result, permission_request, notification, error
 *
 * Bridge message types (outbound):
 *   connect, tool_call, permission_response, pairing_request,
 *   list_extensions, pong
 *
 * Original: je6
 */
class WebSocketBridgeClient {
  /** @type {WebSocket | null} */
  ws = null;
  connected = false;
  authenticated = false;
  connecting = false;
  reconnectTimer = null;
  reconnectAttempts = 0;

  /** @type {Map<string, PendingCall>} tool_use_id -> pending call info */
  pendingCalls = new Map();

  /** @type {((notification: object) => void) | null} */
  notificationHandler = null;

  /** @type {object} Chrome context */
  context;

  /** Current permission mode: "ask" | "skip_all_permission_checks" | "follow_a_plan" */
  permissionMode = "ask";
  /** @type {string[] | undefined} Allowed domains for follow_a_plan mode */
  allowedDomains;

  /** Timeout (ms) for tabs_context_mcp collection from multiple extensions */
  tabsContextCollectionTimeoutMs = 2000;
  /** Timeout (ms) for regular tool calls */
  toolCallTimeoutMs = 120_000;

  // Connection timing
  connectionStartTime = null;
  connectionEstablishedTime = null;

  // Extension discovery/pairing state
  selectedDeviceId;
  discoveryComplete = false;
  discoveryPromise = null;
  pendingDiscovery = null;
  previousSelectedDeviceId;
  peerConnectedWaiters = [];
  pendingPairingRequestId;
  pairingInProgress = false;
  persistedDeviceId;
  pendingSwitchResolve = null;

  /**
   * @param {object} context - Chrome context with bridgeConfig, logger, etc.
   */
  constructor(context) {
    this.context = context;
    if (context.initialPermissionMode) {
      this.permissionMode = context.initialPermissionMode;
    }
  }

  /**
   * Ensures the WebSocket is connected and authenticated.
   * Waits up to 10s for connection + authentication to complete.
   * @returns {Promise<boolean>}
   */
  async ensureConnected() {
    const { logger, serverName } = this.context;
    logger.info(
      `[${serverName}] ensureConnected called, connected=${this.connected}, authenticated=${this.authenticated}, wsState=${this.ws?.readyState}`
    );

    if (this.connected && this.authenticated && this.ws?.readyState === 1 /* OPEN */) {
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
      }, 10_000);

      const check = () => {
        if (this.connected && this.authenticated) {
          logger.info(`[${serverName}] Connection successful`);
          clearTimeout(timeout);
          resolve(true);
        } else if (!this.connecting) {
          logger.info(`[${serverName}] No longer connecting, giving up`);
          clearTimeout(timeout);
          resolve(false);
        } else {
          setTimeout(check, 200);
        }
      };
      check();
    });
  }

  /**
   * Calls a tool through the WebSocket bridge.
   *
   * The bridge sends the tool call to the selected Chrome extension device.
   * For `tabs_context_mcp`, results from multiple extensions are collected
   * and merged within the collection timeout.
   *
   * The outbound message format:
   * ```json
   * {
   *   "type": "tool_call",
   *   "tool_use_id": "<uuid>",
   *   "client_type": "claude-code",
   *   "tool": "<tool_name>",
   *   "args": { ... },
   *   "target_device_id": "<selected_extension_device_id>",
   *   "permission_mode": "ask|skip_all_permission_checks|follow_a_plan",
   *   "allowed_domains": ["github.com", ...],
   *   "handle_permission_prompts": true
   * }
   * ```
   *
   * @param {string} toolName
   * @param {object} toolArgs
   * @param {object} [callOptions] - { permissionMode, allowedDomains, onPermissionRequest }
   * @returns {Promise<object>}
   */
  async callTool(toolName, toolArgs, callOptions) {
    const { logger, serverName, trackEvent } = this.context;

    if (!this.ws || this.ws.readyState !== 1 /* OPEN */) {
      throw new SocketConnectionError(`[${serverName}] Bridge not connected`);
    }

    // Ensure extension is discovered before sending tool calls
    if (!this.selectedDeviceId && !this.discoveryComplete) {
      this.discoveryPromise ??= this.discoverAndSelectExtension().finally(() => {
        this.discoveryPromise = null;
      });
      await this.discoveryPromise;
    }

    const toolUseId = crypto.randomUUID();
    const isTabsContext = toolName === "tabs_context_mcp";
    const startTime = Date.now();
    const timeout = isTabsContext ? this.tabsContextCollectionTimeoutMs : this.toolCallTimeoutMs;

    trackEvent?.("chrome_bridge_tool_call_started", { tool_name: toolName, tool_use_id: toolUseId });

    const effectivePermissionMode = callOptions?.permissionMode ?? this.permissionMode;
    const effectiveAllowedDomains = callOptions?.allowedDomains ?? this.allowedDomains;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingCalls.get(toolUseId);
        if (pending) {
          this.pendingCalls.delete(toolUseId);
          const duration = Date.now() - pending.startTime;

          // For tabs_context_mcp, resolve with partial results on timeout
          if (isTabsContext && pending.results.length > 0) {
            trackEvent?.("chrome_bridge_tool_call_completed", {
              tool_name: toolName,
              tool_use_id: toolUseId,
              duration_ms: duration,
            });
            resolve(this.mergeTabsResults(pending.results));
          } else {
            logger.warn(
              `[${serverName}] Tool call timeout: ${toolName} (${toolUseId.slice(0, 8)}) after ${duration}ms`
            );
            trackEvent?.("chrome_bridge_tool_call_timeout", {
              tool_name: toolName,
              tool_use_id: toolUseId,
              duration_ms: duration,
              timeout_ms: timeout,
            });
            reject(new SocketConnectionError(`[${serverName}] Tool call timed out: ${toolName}`));
          }
        }
      }, timeout);

      this.pendingCalls.set(toolUseId, {
        resolve,
        reject,
        timer,
        results: [],
        isTabsContext,
        onPermissionRequest: callOptions?.onPermissionRequest,
        startTime,
        toolName,
      });

      // Build outbound message
      const message = {
        type: "tool_call",
        tool_use_id: toolUseId,
        client_type: this.context.clientTypeId,
        tool: toolName,
        args: toolArgs,
      };

      if (this.selectedDeviceId) message.target_device_id = this.selectedDeviceId;
      if (effectivePermissionMode) message.permission_mode = effectivePermissionMode;
      if (effectiveAllowedDomains?.length) message.allowed_domains = effectiveAllowedDomains;
      if (callOptions?.onPermissionRequest) message.handle_permission_prompts = true;

      logger.debug(`[${serverName}] Sending tool_call: ${toolName} (${toolUseId.slice(0, 8)})`);
      this.ws.send(JSON.stringify(message));
    });
  }

  isConnected() {
    return this.connected && this.authenticated && this.ws?.readyState === 1;
  }

  disconnect() {
    this.cleanup();
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /**
   * Updates the permission mode and allowed domains.
   * These are sent with every subsequent tool_call message.
   */
  async setPermissionMode(mode, allowedDomains) {
    this.permissionMode = mode;
    this.allowedDomains = allowedDomains;
  }

  /**
   * Discovers available Chrome extensions via the bridge and selects one.
   * If a previously paired device ID is persisted, auto-selects it.
   * If multiple extensions and no persisted ID, broadcasts a pairing request.
   */
  async discoverAndSelectExtension() {
    const { logger, serverName } = this.context;
    this.persistedDeviceId ??= this.context.getPersistedDeviceId?.();

    let extensions = await this.queryBridgeExtensions();
    if (extensions.length === 0) {
      logger.info(`[${serverName}] No extensions connected, waiting up to ${PEER_WAIT_TIMEOUT_MS}ms for peer_connected`);
      if (await this.waitForPeerConnected(PEER_WAIT_TIMEOUT_MS)) {
        extensions = await this.queryBridgeExtensions();
      }
    }

    this.discoveryComplete = true;

    if (extensions.length === 0) {
      logger.info(`[${serverName}] No extensions found after waiting`);
      return;
    }

    if (extensions.length === 1) {
      const ext = extensions[0];
      if (!this.isLocalExtension(ext)) this.context.onRemoteExtensionWarning?.(ext);
      this.selectExtension(ext.deviceId);
      return;
    }

    // Multiple extensions: try persisted, otherwise broadcast pairing request
    if (this.persistedDeviceId) {
      const found = extensions.find((e) => e.deviceId === this.persistedDeviceId);
      if (found) {
        logger.info(`[${serverName}] Auto-connecting to persisted extension: ${found.name || found.deviceId.slice(0, 8)}`);
        this.selectExtension(found.deviceId);
        return;
      }
    }

    this.broadcastPairingRequest();
    this.pairingInProgress = true;
  }

  /**
   * Queries the bridge for all connected Chrome extensions.
   * Returns deduplicated list (latest connection per deviceId).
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

    // Deduplicate by deviceId, keeping the most recent connection
    const byId = new Map();
    for (const ext of rawExtensions) {
      const existing = byId.get(ext.deviceId);
      if (!existing || ext.connectedAt > existing.connectedAt) {
        byId.set(ext.deviceId, ext);
      }
    }
    return [...byId.values()];
  }

  selectExtension(deviceId) {
    const { logger, serverName } = this.context;
    this.selectedDeviceId = deviceId;
    this.previousSelectedDeviceId = undefined;
    logger.info(`[${serverName}] Selected Chrome extension: ${deviceId.slice(0, 8)}...`);
  }

  isLocalExtension(ext) {
    if (!ext.osPlatform) return false;
    const localPlatform = process.platform === "darwin" ? "macOS"
      : process.platform === "win32" ? "Windows" : "Linux";
    return ext.osPlatform === localPlatform;
  }

  waitForPeerConnected(timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.peerConnectedWaiters = this.peerConnectedWaiters.filter((w) => w !== waiter);
        resolve(false);
      }, timeoutMs);

      const waiter = (connected) => {
        clearTimeout(timer);
        resolve(connected);
      };
      this.peerConnectedWaiters.push(waiter);
    });
  }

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
   * Switches to a different Chrome browser.
   * Broadcasts a pairing request and waits for a response (up to 120s).
   * @returns {Promise<{deviceId: string, name: string} | "no_other_browsers" | null>}
   */
  async switchBrowser() {
    const extensions = await this.queryBridgeExtensions();
    const currentId = this.selectedDeviceId ?? this.previousSelectedDeviceId;
    if (extensions.length === 0 || (extensions.length === 1 && (!currentId || extensions[0].deviceId === currentId))) {
      return "no_other_browsers";
    }

    this.previousSelectedDeviceId = this.selectedDeviceId;
    this.selectedDeviceId = undefined;
    this.discoveryComplete = false;
    this.pairingInProgress = false;

    const requestId = crypto.randomUUID();
    this.pendingPairingRequestId = requestId;

    if (this.ws?.readyState !== 1) return null;

    this.ws.send(
      JSON.stringify({
        type: "pairing_request",
        request_id: requestId,
        client_type: this.context.clientTypeId,
      })
    );

    if (this.pendingSwitchResolve) this.pendingSwitchResolve(null);

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingPairingRequestId === requestId) {
          this.pendingPairingRequestId = undefined;
        }
        this.pendingSwitchResolve = null;
        resolve(null);
      }, 120_000);

      this.pendingSwitchResolve = (result) => {
        clearTimeout(timer);
        this.pendingSwitchResolve = null;
        resolve(result);
      };
    });
  }

  /**
   * Establishes the WebSocket connection to the bridge relay.
   *
   * Connection flow:
   * 1. Resolve userId (from OAuth or dev mode)
   * 2. Get OAuth token (unless dev mode)
   * 3. Connect WebSocket to bridge_url/chrome/{userId}
   * 4. Send `connect` message with client_type and oauth_token
   * 5. Bridge responds with `paired` or `waiting`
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
    if (bridgeConfig.devUserId) {
      userId = bridgeConfig.devUserId;
      logger.debug(`[${serverName}] Using dev user ID for bridge connection`);
    } else {
      logger.debug(`[${serverName}] Fetching user ID for bridge connection`);
      userId = await bridgeConfig.getUserId();
      if (!userId) {
        const duration = Date.now() - this.connectionStartTime;
        logger.error(`[${serverName}] No user ID available after ${duration}ms`);
        trackEvent?.("chrome_bridge_connection_failed", {
          duration_ms: duration,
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
        const duration = Date.now() - this.connectionStartTime;
        logger.error(`[${serverName}] No OAuth token available after ${duration}ms`);
        trackEvent?.("chrome_bridge_connection_failed", {
          duration_ms: duration,
          error_type: "no_oauth_token",
          reconnect_attempt: this.reconnectAttempts,
        });
        this.connecting = false;
        this.context.onAuthenticationError?.();
        return;
      }
    }

    const wsUrl = `${bridgeConfig.url}/chrome/${userId}`;
    logger.info(`[${serverName}] Connecting to bridge: ${wsUrl}`);
    trackEvent?.("chrome_bridge_connection_started", { bridge_url: wsUrl });

    try {
      const WebSocket = require("ws");
      this.ws = new WebSocket(wsUrl);
    } catch (err) {
      const duration = Date.now() - this.connectionStartTime;
      logger.error(`[${serverName}] Failed to create WebSocket after ${duration}ms:`, err);
      trackEvent?.("chrome_bridge_connection_failed", {
        duration_ms: duration,
        error_type: "websocket_error",
        reconnect_attempt: this.reconnectAttempts,
      });
      this.connecting = false;
      this.scheduleReconnect();
      return;
    }

    this.ws.on("open", () => {
      logger.info(`[${serverName}] WebSocket connected, sending connect message`);
      const connectMsg = { type: "connect", client_type: this.context.clientTypeId };
      if (bridgeConfig.devUserId) connectMsg.dev_user_id = bridgeConfig.devUserId;
      else connectMsg.oauth_token = oauthToken;
      this.ws?.send(JSON.stringify(connectMsg));
    });

    this.ws.on("message", (data) => {
      try {
        const msg = JSON.parse(data.toString());
        logger.debug(`[${serverName}] Bridge received: ${JSON.stringify(msg)}`);
        this.handleMessage(msg);
      } catch (err) {
        logger.error(`[${serverName}] Failed to parse bridge message:`, err);
      }
    });

    this.ws.on("close", (code) => {
      const duration = this.connectionEstablishedTime ? Date.now() - this.connectionEstablishedTime : 0;
      logger.info(`[${serverName}] Bridge connection closed (code: ${code}, duration: ${duration}ms)`);
      trackEvent?.("chrome_bridge_disconnected", {
        close_code: code,
        duration_since_connect_ms: duration,
        reconnect_attempt: this.reconnectAttempts + 1,
      });
      this.connected = false;
      this.authenticated = false;
      this.connecting = false;
      this.connectionEstablishedTime = null;
      this.scheduleReconnect();
    });

    this.ws.on("error", (err) => {
      const duration = this.connectionStartTime ? Date.now() - this.connectionStartTime : 0;
      logger.error(`[${serverName}] Bridge WebSocket error after ${duration}ms: ${err.message}`);
      trackEvent?.("chrome_bridge_connection_failed", {
        duration_ms: duration,
        error_type: "websocket_error",
        reconnect_attempt: this.reconnectAttempts,
      });
      this.connected = false;
      this.authenticated = false;
      this.connecting = false;
    });
  }

  /**
   * Handles all inbound bridge messages by type.
   * @param {object} msg
   */
  handleMessage(msg) {
    const { logger, serverName, trackEvent } = this.context;

    switch (msg.type) {
      case "paired": {
        const duration = this.connectionStartTime ? Date.now() - this.connectionStartTime : 0;
        logger.info(`[${serverName}] Paired with Chrome extension (duration: ${duration}ms)`);
        this.connected = true;
        this.authenticated = true;
        this.connecting = false;
        this.reconnectAttempts = 0;
        this.connectionEstablishedTime = Date.now();
        trackEvent?.("chrome_bridge_connection_succeeded", { duration_ms: duration, status: "paired" });
        break;
      }
      case "waiting": {
        const duration = this.connectionStartTime ? Date.now() - this.connectionStartTime : 0;
        logger.info(`[${serverName}] Waiting for Chrome extension to connect (duration: ${duration}ms)`);
        this.connected = true;
        this.authenticated = true;
        this.connecting = false;
        this.reconnectAttempts = 0;
        this.connectionEstablishedTime = Date.now();
        trackEvent?.("chrome_bridge_connection_succeeded", { duration_ms: duration, status: "waiting" });
        break;
      }
      case "peer_connected":
        logger.info(`[${serverName}] Chrome extension connected to bridge`);
        trackEvent?.("chrome_bridge_peer_connected", null);
        if (!this.selectedDeviceId) this.discoveryComplete = false;

        // Auto-reselect previously selected extension on reconnect
        if (this.previousSelectedDeviceId && msg.deviceId === this.previousSelectedDeviceId && !this.pendingSwitchResolve) {
          logger.info(`[${serverName}] Previously selected extension reconnected, auto-reselecting`);
          this.selectExtension(this.previousSelectedDeviceId);
          this.previousSelectedDeviceId = undefined;
        }

        // Notify waiters
        if (this.peerConnectedWaiters.length > 0) {
          const waiters = this.peerConnectedWaiters;
          this.peerConnectedWaiters = [];
          for (const waiter of waiters) waiter(true);
        }
        break;

      case "peer_disconnected":
        logger.info(`[${serverName}] Chrome extension disconnected from bridge`);
        trackEvent?.("chrome_bridge_peer_disconnected", null);
        if (msg.deviceId && msg.deviceId === this.selectedDeviceId) {
          logger.info(`[${serverName}] Selected extension disconnected, clearing selection`);
          this.previousSelectedDeviceId = this.selectedDeviceId;
          this.selectedDeviceId = undefined;
          this.discoveryComplete = false;
        }
        break;

      case "extensions_list":
        if (this.pendingDiscovery) {
          clearTimeout(this.pendingDiscovery.timeout);
          this.pendingDiscovery.resolve(msg.extensions ?? []);
          this.pendingDiscovery = null;
        }
        break;

      case "pairing_response": {
        const { request_id, device_id, name } = msg;
        if (this.pendingPairingRequestId === request_id && device_id && name) {
          this.pendingPairingRequestId = undefined;
          this.pairingInProgress = false;
          this.selectExtension(device_id);
          this.context.onExtensionPaired?.(device_id, name);
          logger.info(`[${serverName}] Paired with "${name}" (${device_id.slice(0, 8)})`);
          if (this.pendingSwitchResolve) {
            this.pendingSwitchResolve({ deviceId: device_id, name });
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
        this.handleToolResult(msg);
        break;

      case "permission_request":
        this.handlePermissionRequest(msg);
        break;

      case "notification":
        if (this.notificationHandler) {
          this.notificationHandler({ method: msg.method, params: msg.params });
        }
        break;

      case "error":
        logger.warn(`[${serverName}] Bridge error: ${msg.error}`);
        if (this.selectedDeviceId) {
          this.selectedDeviceId = undefined;
          this.discoveryComplete = false;
        }
        break;

      default:
        logger.warn(`[${serverName}] Unrecognized bridge message type: ${msg.type}`);
    }
  }

  /**
   * Handles permission requests from the Chrome extension.
   * The extension sends these when it needs CLI-side confirmation for an action.
   */
  async handlePermissionRequest(msg) {
    const { logger, serverName } = this.context;
    const toolUseId = msg.tool_use_id;
    const requestId = msg.request_id;

    if (!toolUseId || !requestId) {
      logger.warn(`[${serverName}] permission_request missing tool_use_id or request_id`);
      return;
    }

    const pending = this.pendingCalls.get(toolUseId);
    if (!pending?.onPermissionRequest) {
      logger.debug(`[${serverName}] Ignoring permission_request for unknown tool_use_id ${toolUseId.slice(0, 8)}`);
      return;
    }

    const permissionInfo = {
      toolUseId,
      requestId,
      toolType: msg.tool_type ?? "unknown",
      url: msg.url ?? "",
      actionData: msg.action_data,
    };

    try {
      const allowed = await pending.onPermissionRequest(permissionInfo);
      this.sendPermissionResponse(requestId, allowed);
    } catch (err) {
      logger.error(`[${serverName}] Error handling permission request:`, err);
      this.sendPermissionResponse(requestId, false);
    }
  }

  sendPermissionResponse(requestId, allowed) {
    if (this.ws?.readyState === 1 /* OPEN */) {
      const msg = { type: "permission_response", request_id: requestId, allowed };
      if (this.selectedDeviceId) msg.target_device_id = this.selectedDeviceId;
      this.ws.send(JSON.stringify(msg));
    }
  }

  /**
   * Handles tool_result messages from the bridge (extension responses).
   * For tabs_context_mcp without a selected device, collects multiple results.
   * For everything else, resolves the pending promise immediately.
   */
  handleToolResult(msg) {
    const { logger, serverName, trackEvent } = this.context;
    const toolUseId = msg.tool_use_id;

    if (!toolUseId) {
      logger.warn(`[${serverName}] Received tool_result without tool_use_id`);
      return;
    }

    const pending = this.pendingCalls.get(toolUseId);
    if (!pending) {
      logger.debug(`[${serverName}] Received tool_result for unknown call: ${toolUseId.slice(0, 8)}`);
      return;
    }

    const duration = Date.now() - pending.startTime;
    const normalized = this.normalizeBridgeResponse(msg);
    const isError = Boolean(msg.is_error) || "error" in normalized;

    // For tabs_context_mcp without a selected device, accumulate results
    if (pending.isTabsContext && !this.selectedDeviceId) {
      pending.results.push(normalized);
    } else {
      clearTimeout(pending.timer);
      this.pendingCalls.delete(toolUseId);

      if (isError) {
        const contentArr = normalized.error?.content;
        let errorMsg = "Unknown error";
        if (Array.isArray(contentArr)) {
          const textItem = contentArr.find((item) => typeof item === "object" && item !== null && "text" in item);
          if (textItem?.text) errorMsg = textItem.text.slice(0, 200);
        }
        logger.warn(`[${serverName}] Tool call error: ${pending.toolName} (${toolUseId.slice(0, 8)}) after ${duration}ms`);
        trackEvent?.("chrome_bridge_tool_call_error", {
          tool_name: pending.toolName,
          tool_use_id: toolUseId,
          duration_ms: duration,
          error_message: errorMsg,
        });
      } else {
        logger.debug(`[${serverName}] Tool call completed: ${pending.toolName} (${toolUseId.slice(0, 8)}) in ${duration}ms`);
        trackEvent?.("chrome_bridge_tool_call_completed", {
          tool_name: pending.toolName,
          tool_use_id: toolUseId,
          duration_ms: duration,
        });
      }

      pending.resolve(normalized);
    }
  }

  /**
   * Normalizes bridge response format.
   * The bridge may return { result, error } or { content, is_error }.
   */
  normalizeBridgeResponse(msg) {
    if (msg.result || msg.error) return msg;
    if (msg.content) {
      if (msg.is_error) return { error: { content: msg.content } };
      return { result: { content: msg.content } };
    }
    return msg;
  }

  /**
   * Merges tabs_context_mcp results from multiple extensions into a single response.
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
          } catch {}
        }
      }
    }

    if (allTabs.length > 0) {
      const tabList = allTabs
        .map((tab) => `  * tabId ${tab.tabId}: "${tab.title}" (${tab.url})`)
        .join("\n");
      return {
        result: {
          content: [
            { type: "text", text: JSON.stringify({ availableTabs: allTabs }) },
            { type: "text", text: `\n\nTab Context:\n- Available tabs:\n${tabList}` },
          ],
        },
      };
    }

    return results[0];
  }

  /** Exponential backoff reconnection (max 100 attempts, 30s max delay). */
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
      logger.info(`[${serverName}] Bridge reconnecting in ${Math.round(delay)}ms (attempt ${this.reconnectAttempts})`);
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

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
      for (const w of waiters) w(false);
    }
  }

  cleanup() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const [id, pending] of this.pendingCalls) {
      clearTimeout(pending.timer);
      pending.reject(new SocketConnectionError("Bridge client disconnected"));
      this.pendingCalls.delete(id);
    }
    this.closeSocket();
    this.reconnectAttempts = 0;
  }
}

/**
 * Factory for WebSocketBridgeClient.
 * Original: Je6
 */
function createWebSocketBridgeClient(context) {
  return new WebSocketBridgeClient(context);
}

// ---------------------------------------------------------------------------
// SocketClientPool (z3A) — multi-socket management with tab routing
// ---------------------------------------------------------------------------

/**
 * Manages multiple LocalSocketClient instances (one per socket file).
 * Routes tool calls to the correct socket based on tabId.
 * Aggregates tabs_context_mcp results from all connected sockets.
 *
 * Original: z3A
 */
class SocketClientPool {
  /** @type {Map<string, LocalSocketClient>} socketPath -> client */
  clients = new Map();
  /** @type {Map<number, string>} tabId -> socketPath */
  tabRoutes = new Map();
  /** @type {object} Chrome context */
  context;
  /** @type {((notification: object) => void) | null} */
  notificationHandler = null;

  constructor(context) {
    this.context = context;
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
    for (const client of this.clients.values()) {
      client.setNotificationHandler(handler);
    }
  }

  /**
   * Ensures at least one socket in the pool is connected.
   * Refreshes the client list from available socket paths first.
   * @returns {Promise<boolean>}
   */
  async ensureConnected() {
    const { logger, serverName } = this.context;
    this.refreshClients();

    const connectPromises = [];
    for (const client of this.clients.values()) {
      if (!client.isConnected()) {
        connectPromises.push(client.ensureConnected().catch(() => false));
      }
    }
    if (connectPromises.length > 0) await Promise.all(connectPromises);

    const connectedCount = this.getConnectedClients().length;
    if (connectedCount === 0) {
      logger.info(`[${serverName}] No connected sockets in pool`);
      return false;
    }
    logger.info(`[${serverName}] Socket pool: ${connectedCount} connected`);
    return true;
  }

  /**
   * Routes a tool call to the appropriate socket client.
   * tabs_context_mcp is handled specially (aggregated from all sockets).
   * Other tools are routed by tabId -> socketPath mapping.
   */
  async callTool(toolName, toolArgs, callOptions) {
    if (toolName === "tabs_context_mcp") return this.callTabsContext(toolArgs);

    const tabId = toolArgs.tabId;
    if (tabId !== undefined) {
      const routedPath = this.tabRoutes.get(tabId);
      if (routedPath) {
        const client = this.clients.get(routedPath);
        if (client?.isConnected()) return client.callTool(toolName, toolArgs);
      }
    }

    const connected = this.getConnectedClients();
    if (connected.length === 0) {
      throw new SocketConnectionError(`[${this.context.serverName}] No connected sockets available`);
    }
    return connected[0].callTool(toolName, toolArgs);
  }

  async setPermissionMode(mode, domains) {
    const connected = this.getConnectedClients();
    await Promise.all(connected.map((c) => c.setPermissionMode(mode, domains)));
  }

  isConnected() {
    return this.getConnectedClients().length > 0;
  }

  disconnect() {
    for (const client of this.clients.values()) client.disconnect();
    this.clients.clear();
    this.tabRoutes.clear();
  }

  getConnectedClients() {
    return [...this.clients.values()].filter((c) => c.isConnected());
  }

  /**
   * Calls tabs_context_mcp on all connected sockets and merges results.
   * Updates tab routing based on which socket owns which tabs.
   */
  async callTabsContext(args) {
    const { logger, serverName } = this.context;
    const connected = this.getConnectedClients();

    if (connected.length === 0) {
      throw new SocketConnectionError(`[${serverName}] No connected sockets available`);
    }

    // Single socket: simple path
    if (connected.length === 1) {
      const result = await connected[0].callTool("tabs_context_mcp", args);
      this.updateTabRoutes(result, this.getSocketPathForClient(connected[0]));
      return result;
    }

    // Multiple sockets: query all, merge tabs
    const results = await Promise.allSettled(
      connected.map(async (client) => {
        const result = await client.callTool("tabs_context_mcp", args);
        const socketPath = this.getSocketPathForClient(client);
        return { result, socketPath };
      })
    );

    const allTabs = [];
    this.tabRoutes.clear();

    for (const settledResult of results) {
      if (settledResult.status !== "fulfilled") {
        logger.info(`[${serverName}] tabs_context_mcp failed on one socket: ${settledResult.reason}`);
        continue;
      }
      const { result, socketPath } = settledResult.value;
      this.updateTabRoutes(result, socketPath);
      const tabs = this.extractTabs(result);
      if (tabs) allTabs.push(...tabs);
    }

    if (allTabs.length > 0) {
      const tabList = allTabs
        .map((tab) => `  * tabId ${tab.tabId}: "${tab.title}" (${tab.url})`)
        .join("\n");
      return {
        result: {
          content: [
            { type: "text", text: JSON.stringify({ availableTabs: allTabs }) },
            { type: "text", text: `\n\nTab Context:\n- Available tabs:\n${tabList}` },
          ],
        },
      };
    }

    // Fall back to first successful result
    for (const r of results) {
      if (r.status === "fulfilled") return r.value.result;
    }
    throw new SocketConnectionError(`[${serverName}] All sockets failed for tabs_context_mcp`);
  }

  /** Updates tabId -> socketPath mapping from a tabs_context_mcp result. */
  updateTabRoutes(result, socketPath) {
    const tabs = this.extractTabs(result);
    if (!tabs) return;
    for (const tab of tabs) {
      if (typeof tab === "object" && tab !== null && "tabId" in tab) {
        this.tabRoutes.set(tab.tabId, socketPath);
      }
    }
  }

  /** Extracts tab objects from a tabs_context_mcp result. */
  extractTabs(result) {
    if (!result || typeof result !== "object") return null;
    const content = result.result?.content;
    if (!content || !Array.isArray(content)) return null;
    for (const item of content) {
      if (item.type === "text" && item.text) {
        try {
          const parsed = JSON.parse(item.text);
          if (Array.isArray(parsed)) return parsed;
          if (parsed && Array.isArray(parsed.availableTabs)) return parsed.availableTabs;
        } catch {}
      }
    }
    return null;
  }

  getSocketPathForClient(client) {
    for (const [path, c] of this.clients.entries()) {
      if (c === client) return path;
    }
    return "";
  }

  /** Refreshes the client pool from available socket paths (add new, remove stale). */
  refreshClients() {
    const paths = this.getAvailableSocketPaths();
    const { logger, serverName } = this.context;

    for (const path of paths) {
      if (!this.clients.has(path)) {
        logger.info(`[${serverName}] Adding socket to pool: ${path}`);
        const clientContext = {
          ...this.context,
          socketPath: path,
          getSocketPath: undefined,
          getSocketPaths: undefined,
        };
        const client = createLocalSocketClient(clientContext);
        client.disableAutoReconnect = true;
        if (this.notificationHandler) client.setNotificationHandler(this.notificationHandler);
        this.clients.set(path, client);
      }
    }

    for (const [path, client] of this.clients.entries()) {
      if (!paths.includes(path)) {
        logger.info(`[${serverName}] Removing stale socket from pool: ${path}`);
        client.disconnect();
        this.clients.delete(path);
        for (const [tabId, tabPath] of this.tabRoutes.entries()) {
          if (tabPath === path) this.tabRoutes.delete(tabId);
        }
      }
    }
  }

  getAvailableSocketPaths() {
    return this.context.getSocketPaths?.() ?? [];
  }
}

/**
 * Factory for SocketClientPool.
 * Original: w3A
 */
function createSocketClientPool(context) {
  return new SocketClientPool(context);
}

// ---------------------------------------------------------------------------
// Client Factory — chooses bridge vs pool vs single socket
// ---------------------------------------------------------------------------

/**
 * Creates the appropriate client based on context configuration.
 *
 * Priority:
 * 1. If bridgeConfig exists -> WebSocketBridgeClient (remote relay)
 * 2. If getSocketPaths exists -> SocketClientPool (multiple local sockets)
 * 3. Otherwise -> LocalSocketClient (single local socket)
 *
 * Original: Yp1
 *
 * @param {object} context
 * @returns {LocalSocketClient | WebSocketBridgeClient | SocketClientPool}
 */
function createChromeSocketClient(context) {
  if (context.bridgeConfig) return createWebSocketBridgeClient(context);
  if (context.getSocketPaths) return createSocketClientPool(context);
  return createLocalSocketClient(context);
}

// ---------------------------------------------------------------------------
// LinkedTransport — in-process MCP transport pair
// ---------------------------------------------------------------------------

/**
 * A bidirectional in-process MCP transport.
 * Two LinkedTransport instances are connected as peers; send() on one
 * triggers onmessage() on the other via queueMicrotask.
 *
 * Used when the Chrome MCP server runs in-process (not as a separate stdio process).
 *
 * Original: fV8
 */
class LinkedTransport {
  /** @type {LinkedTransport | undefined} */
  peer;
  closed = false;
  onclose;
  onerror;
  onmessage;

  _setPeer(other) {
    this.peer = other;
  }

  async start() {}

  async send(message) {
    if (this.closed) throw new Error("Transport is closed");
    queueMicrotask(() => {
      this.peer?.onmessage?.(message);
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
    if (this.peer && !this.peer.closed) {
      this.peer.closed = true;
      this.peer.onclose?.();
    }
  }
}

/**
 * Creates a pair of connected LinkedTransports.
 * Returns [serverTransport, clientTransport].
 * Original: $AY
 */
function createLinkedTransportPair() {
  const a = new LinkedTransport();
  const b = new LinkedTransport();
  a._setPeer(b);
  b._setPeer(a);
  return [a, b];
}

// ---------------------------------------------------------------------------
// Chrome MCP Server Factory
// ---------------------------------------------------------------------------

/**
 * Creates an MCP server that exposes BROWSER_TOOLS and routes tool calls
 * through the Chrome extension bridge.
 *
 * Registers two MCP request handlers:
 * - `tools/list` -> returns BROWSER_TOOLS (filters switch_browser if no bridgeConfig)
 * - `tools/call` -> dispatches to executeToolCall()
 *
 * Also forwards MCP notifications from the bridge client to the MCP transport.
 *
 * Original: j61
 *
 * @param {object} context - Chrome context configuration
 * @param {object} [existingClient] - Optional pre-built bridge client
 * @returns {McpServer} An MCP server instance (from @modelcontextprotocol/sdk)
 */
function createClaudeForChromeMcpServer(context, existingClient) {
  const { serverName, logger } = context;
  const bridgeClient = existingClient ?? createChromeSocketClient(context);

  // Note: In the actual cli.js, nL6 is the McpServer class from @modelcontextprotocol/sdk.
  // This creates a server with tools and logging capabilities.
  const server = new McpServer(
    { name: serverName, version: "1.0.0" },
    { capabilities: { tools: {}, logging: {} } }
  );

  // Register tools/list handler
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (context.isDisabled?.()) return { tools: [] };
    return {
      tools: context.bridgeConfig
        ? BROWSER_TOOLS
        : BROWSER_TOOLS.filter((t) => t.name !== "switch_browser"),
    };
  });

  // Register tools/call handler
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    logger.info(`[${serverName}] Executing tool: ${request.params.name}`);
    return executeToolCall(context, bridgeClient, request.params.name, request.params.arguments || {});
  });

  // Forward notifications from bridge to MCP transport
  bridgeClient.setNotificationHandler((notification) => {
    logger.info(`[${serverName}] Forwarding MCP notification: ${notification.method}`);
    server.notification({ method: notification.method, params: notification.params }).catch((err) => {
      logger.info(`[${serverName}] Failed to forward MCP notification: ${err.message}`);
    });
  });

  return server;
}

// NOTE: McpServer, ListToolsRequestSchema, CallToolRequestSchema are imported
// from @modelcontextprotocol/sdk in the actual bundle. Placeholder references here.
let McpServer, ListToolsRequestSchema, CallToolRequestSchema;

// ---------------------------------------------------------------------------
// Chrome Context Factory
// ---------------------------------------------------------------------------

/**
 * Builds the Chrome context configuration object used by the MCP server
 * and bridge clients.
 *
 * Determines the bridge URL:
 * - Local dev:    ws://localhost:8765
 * - Staging:      wss://bridge-staging.claudeusercontent.com
 * - Production:   wss://bridge.claudeusercontent.com
 * - No bridge:    undefined (falls back to local Unix sockets)
 *
 * The bridge feature is gated behind a feature flag ("tengu_copper_bridge").
 *
 * Original: Efq
 *
 * @param {object} [envOverrides] - Optional env overrides (CLAUDE_CHROME_PERMISSION_MODE, etc.)
 * @returns {object} Chrome context
 */
function createChromeContext(envOverrides) {
  const logger = new ChromeLogger();
  const bridgeUrl = getBridgeUrl();

  logger.info(`Bridge URL: ${bridgeUrl ?? "none (using native socket)"}`);

  return {
    serverName: "Claude in Chrome",
    logger,
    socketPath: getSocketPath(),
    getSocketPaths: getAvailableSocketPaths,
    clientTypeId: "claude-code",

    onAuthenticationError: () => {
      logger.warn(
        "Authentication error occurred. Please ensure you are logged into the Claude browser extension with the same claude.ai account as Claude Code."
      );
    },

    onToolCallDisconnected: () => {
      return `Browser extension is not connected. Please ensure the Claude browser extension is installed and running (${CHROME_INSTALL_URL}), and that you are logged into claude.ai with the same account as Claude Code. If this is your first time connecting to Chrome, you may need to restart Chrome for the installation to take effect. If you continue to experience issues, please report a bug: ${BUG_REPORT_URL}`;
    },

    onExtensionPaired: (deviceId, deviceName) => {
      // Persists the paired device info to config
      logger.info(`Paired with "${deviceName}" (${deviceId.slice(0, 8)})`);
    },

    getPersistedDeviceId: () => {
      // Returns previously paired device ID from config
      return undefined; // Placeholder — actual impl reads from config store
    },

    // Bridge config (only present if feature flag is enabled)
    ...(bridgeUrl && {
      bridgeConfig: {
        url: bridgeUrl,
        getUserId: async () => {
          // Returns the OAuth account UUID from config
          return undefined; // Placeholder
        },
        getOAuthToken: async () => {
          // Returns the current OAuth access token
          return ""; // Placeholder
        },
      },
    }),

    // Permission mode override from environment
    ...((envOverrides?.CLAUDE_CHROME_PERMISSION_MODE ||
      process.env.CLAUDE_CHROME_PERMISSION_MODE) && {
      initialPermissionMode:
        envOverrides?.CLAUDE_CHROME_PERMISSION_MODE ??
        process.env.CLAUDE_CHROME_PERMISSION_MODE,
    }),

    /**
     * Tracks telemetry events for the Chrome bridge.
     * Event names and allowed property keys are constrained:
     * only "bridge_status", "error_type", "tool_name" are allowed as string props;
     * others must be boolean or number.
     */
    trackEvent: (eventName, properties) => {
      const sanitized = {};
      if (properties) {
        for (const [key, value] of Object.entries(properties)) {
          const sanitizedKey = key === "status" ? "bridge_status" : key;
          if (typeof value === "boolean" || typeof value === "number") {
            sanitized[sanitizedKey] = value;
          } else if (typeof value === "string" && ALLOWED_EVENT_STRING_KEYS.has(sanitizedKey)) {
            sanitized[sanitizedKey] = value;
          }
        }
      }
      // Forward to telemetry system (placeholder)
    },
  };
}

/**
 * Determines the WebSocket bridge URL based on feature flags and env vars.
 * Original: FMz
 */
function getBridgeUrl() {
  // Feature-gated: "tengu_copper_bridge"
  const featureEnabled = false; // Placeholder for feature flag check
  if (!featureEnabled) return undefined;

  if (process.env.USE_LOCAL_OAUTH || process.env.LOCAL_BRIDGE) {
    return "ws://localhost:8765";
  }
  if (process.env.USE_STAGING_OAUTH) {
    return "wss://bridge-staging.claudeusercontent.com";
  }
  return "wss://bridge.claudeusercontent.com";
}

// ---------------------------------------------------------------------------
// ChromeLogger — adapter from context logger to console
// ---------------------------------------------------------------------------

/**
 * Logger adapter for the Chrome MCP server context.
 * Writes to console/stderr with util.format.
 * Original: Lfq
 */
class ChromeLogger {
  silly(msg, ...args) {
    // Debug level — usually suppressed
  }
  debug(msg, ...args) {
    // Debug level
  }
  info(msg, ...args) {
    console.error(format(msg, ...args));
  }
  warn(msg, ...args) {
    console.error(format(msg, ...args));
  }
  error(msg, ...args) {
    console.error(format(msg, ...args));
  }
}

// ---------------------------------------------------------------------------
// NativeMessagingBridge (Sfq) — the native host server
// ---------------------------------------------------------------------------

/**
 * The Chrome Native Messaging Host server.
 *
 * This runs as a separate process launched by Chrome via the NativeMessagingHosts
 * manifest. It bridges between:
 *
 * 1. Chrome extension (via stdin/stdout, Chrome Native Messaging protocol)
 * 2. Claude Code MCP clients (via Unix domain socket)
 *
 * Protocol: Length-prefixed JSON (4-byte little-endian uint32 prefix).
 * This is the Chrome Native Messaging protocol on the stdio side,
 * and the same protocol is reused on the Unix socket side.
 *
 * Message flow:
 *
 *   Chrome Extension -> stdout -> NativeMessagingBridge.handleMessage()
 *     type: "ping"            -> responds with "pong"
 *     type: "get_status"      -> responds with version info
 *     type: "tool_response"   -> forwards to all MCP clients via socket
 *     type: "notification"    -> forwards to all MCP clients via socket
 *
 *   Claude Code MCP Client -> socket -> NativeMessagingBridge.handleMcpClient()
 *     { method, params }      -> forwards as "tool_request" to Chrome extension
 *
 * Socket path: /tmp/claude-mcp-browser-bridge-{username}/{pid}.sock
 * Socket permissions: 0600 (owner read/write only)
 * Directory permissions: 0700 (owner only)
 *
 * Original: Sfq
 */
class NativeMessagingBridge {
  /** @type {Map<number, {id: number, socket: net.Socket, buffer: Buffer}>} */
  mcpClients = new Map();
  nextClientId = 1;
  /** @type {net.Server | null} */
  server = null;
  running = false;
  socketPath = null;

  /**
   * Starts the Unix domain socket server.
   * Cleans up stale socket files from dead processes.
   * Sets secure permissions (0700 dir, 0600 socket).
   */
  async start() {
    if (this.running) return;

    this.socketPath = getSocketPath();

    if (platform() !== "win32") {
      const dir = getSocketDir();

      // Ensure directory exists with correct permissions
      try {
        if (!(await stat(dir)).isDirectory()) await unlink(dir);
      } catch {}

      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700).catch(() => {});

      // Clean up stale sockets from dead processes
      try {
        const entries = await readdir(dir);
        for (const entry of entries) {
          if (!entry.endsWith(".sock")) continue;
          const pid = parseInt(entry.replace(".sock", ""), 10);
          if (isNaN(pid)) continue;
          try {
            process.kill(pid, 0); // Check if process exists
          } catch {
            await unlink(join(dir, entry)).catch(() => {});
            nativeHostLog(`Removed stale socket for PID ${pid}`);
          }
        }
      } catch {}
    }

    nativeHostLog(`Creating socket listener: ${this.socketPath}`);
    this.server = createServer((socket) => this.handleMcpClient(socket));

    await new Promise((resolve, reject) => {
      this.server.listen(this.socketPath, () => {
        nativeHostLog("Socket server listening for connections");
        this.running = true;
        resolve();
      });
      this.server.on("error", (err) => {
        nativeHostLog("Socket server error:", err);
        reject(err);
      });
    });

    // Set socket file permissions
    if (platform() !== "win32") {
      try {
        await chmod(this.socketPath, 0o600);
        nativeHostLog("Socket permissions set to 0600");
      } catch (err) {
        nativeHostLog("Failed to set socket permissions:", err);
      }
    }
  }

  /** Shuts down the server and cleans up socket files. */
  async stop() {
    if (!this.running) return;

    for (const [, client] of this.mcpClients) client.socket.destroy();
    this.mcpClients.clear();

    if (this.server) {
      await new Promise((resolve) => {
        this.server.close(() => resolve());
      });
      this.server = null;
    }

    if (platform() !== "win32" && this.socketPath) {
      try {
        await unlink(this.socketPath);
        nativeHostLog("Cleaned up socket file");
      } catch {}
      try {
        const dir = getSocketDir();
        if ((await readdir(dir)).length === 0) {
          await rmdir(dir);
          nativeHostLog("Removed empty socket directory");
        }
      } catch {}
    }

    this.running = false;
  }

  /**
   * Handles messages from the Chrome extension (received via stdin).
   * Routes by message type: ping, get_status, tool_response, notification.
   */
  async handleMessage(rawMessage) {
    const msg = JSON.parse(rawMessage);
    nativeHostLog(`Handling Chrome message type: ${msg.type}`);

    switch (msg.type) {
      case "ping":
        nativeHostLog("Responding to ping");
        sendNativeMessage(JSON.stringify({ type: "pong", timestamp: Date.now() }));
        break;

      case "get_status":
        sendNativeMessage(
          JSON.stringify({ type: "status_response", native_host_version: NATIVE_HOST_VERSION })
        );
        break;

      case "tool_response": {
        if (this.mcpClients.size > 0) {
          nativeHostLog(`Forwarding tool response to ${this.mcpClients.size} MCP clients`);
          const { type, ...payload } = msg;
          const data = Buffer.from(JSON.stringify(payload), "utf-8");
          const header = Buffer.alloc(4);
          header.writeUInt32LE(data.length, 0);
          const frame = Buffer.concat([header, data]);

          for (const [clientId, client] of this.mcpClients) {
            try {
              client.socket.write(frame);
            } catch (err) {
              nativeHostLog(`Failed to send to MCP client ${clientId}:`, err);
            }
          }
        }
        break;
      }

      case "notification": {
        if (this.mcpClients.size > 0) {
          nativeHostLog(`Forwarding notification to ${this.mcpClients.size} MCP clients`);
          const { type, ...payload } = msg;
          const data = Buffer.from(JSON.stringify(payload), "utf-8");
          const header = Buffer.alloc(4);
          header.writeUInt32LE(data.length, 0);
          const frame = Buffer.concat([header, data]);

          for (const [clientId, client] of this.mcpClients) {
            try {
              client.socket.write(frame);
            } catch (err) {
              nativeHostLog(`Failed to send notification to MCP client ${clientId}:`, err);
            }
          }
        }
        break;
      }

      default:
        nativeHostLog(`Unknown message type: ${msg.type}`);
        sendNativeMessage(
          JSON.stringify({ type: "error", error: `Unknown message type: ${msg.type}` })
        );
    }
  }

  /**
   * Handles a new MCP client connection on the Unix socket.
   * Reads length-prefixed JSON requests and forwards them as
   * tool_request messages to the Chrome extension via stdout.
   */
  handleMcpClient(socket) {
    const clientId = this.nextClientId++;
    const clientState = { id: clientId, socket, buffer: Buffer.alloc(0) };

    this.mcpClients.set(clientId, clientState);
    nativeHostLog(`MCP client ${clientId} connected. Total clients: ${this.mcpClients.size}`);
    sendNativeMessage(JSON.stringify({ type: "mcp_connected" }));

    socket.on("data", (chunk) => {
      clientState.buffer = Buffer.concat([clientState.buffer, chunk]);

      while (clientState.buffer.length >= 4) {
        const msgLen = clientState.buffer.readUInt32LE(0);
        if (msgLen === 0 || msgLen > MAX_MESSAGE_SIZE) {
          nativeHostLog(`Invalid message length from MCP client ${clientId}: ${msgLen}`);
          socket.destroy();
          return;
        }
        if (clientState.buffer.length < 4 + msgLen) break;

        const msgBuf = clientState.buffer.slice(4, 4 + msgLen);
        clientState.buffer = clientState.buffer.slice(4 + msgLen);

        try {
          const request = JSON.parse(msgBuf.toString("utf-8"));
          nativeHostLog(`Forwarding tool request from MCP client ${clientId}: ${request.method}`);
          sendNativeMessage(
            JSON.stringify({
              type: "tool_request",
              method: request.method,
              params: request.params,
            })
          );
        } catch (err) {
          nativeHostLog(`Failed to parse tool request from MCP client ${clientId}:`, err);
        }
      }
    });

    socket.on("error", (err) => {
      nativeHostLog(`MCP client ${clientId} error: ${err}`);
    });

    socket.on("close", () => {
      nativeHostLog(
        `MCP client ${clientId} disconnected. Remaining clients: ${this.mcpClients.size - 1}`
      );
      this.mcpClients.delete(clientId);
      sendNativeMessage(JSON.stringify({ type: "mcp_disconnected" }));
    });
  }
}

// ---------------------------------------------------------------------------
// StdinMessageReader (hfq) — Chrome Native Messaging stdin parser
// ---------------------------------------------------------------------------

/**
 * Reads Chrome Native Messaging protocol messages from stdin.
 * Messages are length-prefixed: 4-byte LE uint32 length, then UTF-8 JSON.
 *
 * Original: hfq
 */
class StdinMessageReader {
  buffer = Buffer.alloc(0);
  /** @type {((value: string | null) => void) | null} */
  pendingResolve = null;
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

  tryProcessMessage() {
    if (!this.pendingResolve) return;
    if (this.buffer.length < 4) return;

    const msgLen = this.buffer.readUInt32LE(0);
    if (msgLen === 0 || msgLen > MAX_MESSAGE_SIZE) {
      nativeHostLog(`Invalid message length: ${msgLen}`);
      this.pendingResolve(null);
      this.pendingResolve = null;
      return;
    }

    if (this.buffer.length < 4 + msgLen) return;

    const msgBuf = this.buffer.subarray(4, 4 + msgLen);
    this.buffer = this.buffer.subarray(4 + msgLen);
    const message = msgBuf.toString("utf-8");

    this.pendingResolve(message);
    this.pendingResolve = null;
  }

  /**
   * Reads the next message from stdin.
   * Returns null when stdin is closed.
   * @returns {Promise<string | null>}
   */
  async read() {
    if (this.closed) return null;

    // Check for already buffered message
    if (this.buffer.length >= 4) {
      const msgLen = this.buffer.readUInt32LE(0);
      if (msgLen > 0 && msgLen <= MAX_MESSAGE_SIZE && this.buffer.length >= 4 + msgLen) {
        const msgBuf = this.buffer.subarray(4, 4 + msgLen);
        this.buffer = this.buffer.subarray(4 + msgLen);
        return msgBuf.toString("utf-8");
      }
    }

    return new Promise((resolve) => {
      this.pendingResolve = resolve;
      this.tryProcessMessage();
    });
  }
}

// ---------------------------------------------------------------------------
// Native Messaging I/O
// ---------------------------------------------------------------------------

/** Optional debug log file path (undefined = disabled). Original: Cfq */
let nativeHostLogPath = undefined;

/**
 * Logs a message to stderr and optionally to a debug log file.
 * Original: RH
 */
function nativeHostLog(message, ...args) {
  if (nativeHostLogPath) {
    const timestamp = new Date().toISOString();
    const suffix = args.length > 0 ? " " + JSON.stringify(args) : "";
    const line = `[${timestamp}] [Claude Chrome Native Host] ${message}${suffix}\n`;
    appendFile(nativeHostLogPath, line).catch(() => {});
  }
  console.error(`[Claude Chrome Native Host] ${message}`, ...args);
}

/**
 * Sends a Chrome Native Messaging response to stdout.
 * Format: 4-byte LE length prefix + UTF-8 JSON string.
 * Original: l26
 *
 * @param {string} jsonString - The JSON string to send
 */
function sendNativeMessage(jsonString) {
  const data = Buffer.from(jsonString, "utf-8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(data.length, 0);
  process.stdout.write(header);
  process.stdout.write(data);
}

// ---------------------------------------------------------------------------
// Native Host Entry Point
// ---------------------------------------------------------------------------

/**
 * Main entry point for the Chrome Native Messaging Host process.
 *
 * Started by Chrome when the extension sends a native message.
 * CLI invocation: `claude --chrome-native-host`
 *
 * Creates a NativeMessagingBridge (Unix socket server) and a StdinMessageReader,
 * then runs the message loop until stdin closes.
 *
 * Original: oMz
 */
async function runChromeNativeHost() {
  nativeHostLog("Initializing...");
  const bridge = new NativeMessagingBridge();
  const reader = new StdinMessageReader();

  await bridge.start();

  while (true) {
    const message = await reader.read();
    if (message === null) break;
    await bridge.handleMessage(message);
  }

  await bridge.stop();
}

// ---------------------------------------------------------------------------
// MCP Server Entry Point (stdio mode)
// ---------------------------------------------------------------------------

/**
 * Runs the Chrome MCP server as a standalone stdio process.
 *
 * CLI invocation: `claude --claude-in-chrome-mcp`
 *
 * Creates the Chrome context, builds an MCP server, and connects it
 * to a StdioServerTransport for communication with Claude Code.
 *
 * Original: QMz
 */
async function runClaudeInChromeMcpServer() {
  const context = createChromeContext();
  const server = createClaudeForChromeMcpServer(context);
  const transport = new StdioServerTransport(); // KL6 in the bundle

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exit(0);
  };

  process.stdin.on("end", () => void shutdown());
  process.stdin.on("error", () => void shutdown());

  console.error("[Claude in Chrome] Starting MCP server");
  await server.connect(transport);
  console.error("[Claude in Chrome] MCP server started");
}

// NOTE: StdioServerTransport is from @modelcontextprotocol/sdk
let StdioServerTransport;

// ---------------------------------------------------------------------------
// MCP Config Generator (for auto-enabling Chrome tools in Claude Code)
// ---------------------------------------------------------------------------

/**
 * Generates the MCP server configuration for Claude Code to auto-register
 * the Chrome extension tools.
 *
 * This is called at Claude Code startup when the Chrome feature is enabled.
 * It also installs the native messaging host manifest so Chrome can launch
 * the native host process.
 *
 * Returns:
 * - mcpConfig: MCP server definition (stdio type, command = node cli.js --claude-in-chrome-mcp)
 * - allowedTools: prefixed tool names (mcp__claude-in-chrome__*)
 * - systemPrompt: browser automation instructions
 *
 * Original: yU8
 *
 * @returns {{ mcpConfig: object, allowedTools: string[], systemPrompt: string }}
 */
function generateChromeMcpConfig() {
  const BROWSER_TOOLS = require("./chrome-bridge-tools").BROWSER_TOOLS;
  const allowedTools = BROWSER_TOOLS.map((t) => `mcp__claude-in-chrome__${t.name}`);
  const env = {};

  // In headless/non-interactive mode, skip all permission checks
  // if (isNonInteractive()) env.CLAUDE_CHROME_PERMISSION_MODE = "skip_all_permission_checks";

  return {
    mcpConfig: {
      "claude-in-chrome": {
        type: "stdio",
        command: process.execPath,
        args: ["--claude-in-chrome-mcp"],
        scope: "dynamic",
        ...(Object.keys(env).length > 0 && { env }),
      },
    },
    allowedTools,
    systemPrompt: generateChromeSystemPrompt(),
  };
}

/**
 * Generates the system prompt for Chrome browser automation.
 * Original: kU8
 */
function generateChromeSystemPrompt() {
  return `# Claude in Chrome browser automation

You have access to browser automation tools (mcp__claude-in-chrome__*) for interacting with web pages in Chrome. Follow these guidelines for effective browser automation.

## GIF recording

When performing multi-step browser interactions that the user may want to review or share, use mcp__claude-in-chrome__gif_creator to record them.

You must ALWAYS:
* Capture extra frames before and after taking actions to ensure smooth playback
* Name the file meaningfully to help the user identify it later (e.g., "login_process.gif")

## Console log debugging

You can use mcp__claude-in-chrome__read_console_messages to read console output. Console output may be verbose. If you are looking for specific log entries, use the 'pattern' parameter with a regex-compatible pattern. This filters results efficiently and avoids overwhelming output. For example, use pattern: "[MyApp]" to filter for application-specific logs rather than reading all console output.

## Alerts and dialogs

IMPORTANT: Do not trigger JavaScript alerts, confirms, prompts, or browser modal dialogs through your actions. These browser dialogs block all further browser events and will prevent the extension from receiving any subsequent commands. Instead, when possible, use console.log for debugging and then use the mcp__claude-in-chrome__read_console_messages tool to read those log messages. If a page has dialog-triggering elements:
1. Avoid clicking buttons or links that may trigger alerts (e.g., "Delete" buttons with confirmation dialogs)
2. If you must interact with such elements, warn the user first that this may interrupt the session
3. Use mcp__claude-in-chrome__javascript_tool to check for and dismiss any existing dialogs before proceeding

If you accidentally trigger a dialog and lose responsiveness, inform the user they need to manually dismiss it in the browser.

## Avoid rabbit holes and loops

When using browser automation tools, stay focused on the specific task. If you encounter any of the following, stop and ask the user for guidance:
- Unexpected complexity or tangential browser exploration
- Browser tool calls failing or returning errors after 2-3 attempts
- No response from the browser extension
- Page elements not responding to clicks or input
- Pages not loading or timing out
- Unable to complete the browser task despite multiple approaches

Explain what you attempted, what went wrong, and ask how the user would like to proceed. Do not keep retrying the same failing browser action or explore unrelated pages without checking in first.

## Tab context and session startup

IMPORTANT: At the start of each browser automation session, call mcp__claude-in-chrome__tabs_context_mcp first to get information about the user's current browser tabs. Use this context to understand what the user might want to work with before creating new tabs.

Never reuse tab IDs from a previous/other session. Follow these guidelines:
1. Only reuse an existing tab if the user explicitly asks to work with it
2. Otherwise, create a new tab with mcp__claude-in-chrome__tabs_create_mcp
3. If a tool returns an error indicating the tab doesn't exist or is invalid, call tabs_context_mcp to get fresh tab IDs
4. When a tab is closed by the user or a navigation error occurs, call tabs_context_mcp to see what tabs are available`;
}

// ---------------------------------------------------------------------------
// Utility: message type checks
// ---------------------------------------------------------------------------

/** Checks if a socket message is a tool response (has result or error key). Original: zoq */
function isToolResponse(msg) {
  return "result" in msg || "error" in msg;
}

/** Checks if a socket message is a notification (has method string). Original: woq */
function isNotification(msg) {
  return "method" in msg && typeof msg.method === "string";
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  // Constants
  NATIVE_HOST_VERSION,
  MAX_MESSAGE_SIZE,
  PEER_WAIT_TIMEOUT_MS,
  EXTENSION_DISCOVERY_TIMEOUT_MS,
  CHROME_INSTALL_URL,
  BUG_REPORT_URL,
  ALLOWED_EVENT_STRING_KEYS,

  // Socket path helpers
  getUsername,
  getSocketDir,
  getSocketPath,
  getAvailableSocketPaths,

  // Error class
  SocketConnectionError,

  // Client classes
  LocalSocketClient,
  WebSocketBridgeClient,
  SocketClientPool,

  // Client factories
  createLocalSocketClient,
  createWebSocketBridgeClient,
  createSocketClientPool,
  createChromeSocketClient,

  // Transport
  LinkedTransport,
  createLinkedTransportPair,

  // MCP Server
  createClaudeForChromeMcpServer,
  createChromeContext,
  ChromeLogger,

  // Native Host
  NativeMessagingBridge,
  StdinMessageReader,
  sendNativeMessage,
  nativeHostLog,
  runChromeNativeHost,

  // MCP entry point
  runClaudeInChromeMcpServer,

  // Config generator
  generateChromeMcpConfig,
  generateChromeSystemPrompt,

  // Utilities
  isToolResponse,
  isNotification,
};
