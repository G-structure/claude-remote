/**
 * WebSocket Bridge Client for Claude in Chrome
 *
 * Extracted and deobfuscated from cli.js (class je6, lines 17886-18565).
 *
 * This module implements the WebSocket-based bridge that connects Claude Code
 * (the CLI) to Chrome browser extensions. It handles:
 *   - Connecting to the bridge relay server via WebSocket
 *   - OAuth authentication
 *   - Extension discovery and pairing (multi-device support)
 *   - Tool call dispatch and result collection
 *   - Permission request proxying
 *   - Automatic reconnection with exponential backoff
 *   - Tab context aggregation from multiple extensions
 */

import WebSocket from "ws";

// ─── Constants ──────────────────────────────────────────────────────────────

/** Timeout (ms) for the `list_extensions` discovery query. */
const EXTENSION_DISCOVERY_TIMEOUT_MS = 5000; // was _oq

/** How long (ms) to wait for a `peer_connected` event before giving up. */
const PEER_WAIT_TIMEOUT_MS = 10_000; // was r8A (1e4)

/** Maximum reconnection attempts before giving up entirely. */
const MAX_RECONNECT_ATTEMPTS = 100;

/** Base delay (ms) for exponential-backoff reconnect. */
const RECONNECT_BASE_DELAY_MS = 2000;

/** Ceiling (ms) for reconnect delay. */
const RECONNECT_MAX_DELAY_MS = 30_000;

/** Connection timeout when waiting for ensureConnected() to resolve. */
const CONNECTION_TIMEOUT_MS = 10_000;

/** Default timeout for extension tool calls. */
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 120_000;

/** Timeout for the switch-browser pairing flow. */
const SWITCH_BROWSER_TIMEOUT_MS = 120_000;

// ─── Error Class ────────────────────────────────────────────────────────────

/**
 * Thrown when a socket/bridge connection fails or times out.
 */
class SocketConnectionError extends Error {
  constructor(message) {
    super(message);
    this.name = "SocketConnectionError";
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Returns a human-readable OS platform string matching what the Chrome
 * extension reports via `navigator.platform`.
 * @returns {"macOS" | "Windows" | "Linux"}
 */
function getOSPlatformLabel() {
  return process.platform === "darwin"
    ? "macOS"
    : process.platform === "win32"
      ? "Windows"
      : "Linux";
}

// ─── WebSocketBridgeClient ──────────────────────────────────────────────────

/**
 * Client that connects to the Claude bridge relay server over WebSocket,
 * discovers Chrome extensions, pairs with one, and dispatches tool calls
 * to it. Results flow back through the same WebSocket channel.
 *
 * Lifecycle:
 *   1. `connect()` — opens a WS to `bridgeConfig.url/chrome/<userId>`
 *   2. On WS open, sends a `connect` message with either a dev user ID
 *      or an OAuth token.
 *   3. Server responds with `paired` (extension already online) or
 *      `waiting` (extension not yet connected).
 *   4. Once paired, `callTool()` serialises tool invocations over the WS
 *      and returns a Promise that resolves with the extension's response.
 *   5. If the connection drops, `scheduleReconnect()` retries with
 *      exponential backoff up to MAX_RECONNECT_ATTEMPTS.
 *
 * @typedef {Object} BridgeContext
 * @property {Object}   logger                  - Logger with .info/.debug/.warn/.error
 * @property {string}   serverName              - Human-readable server label for logs
 * @property {string}   clientTypeId            - Identifies this client (e.g. "claude-code")
 * @property {Object}   [bridgeConfig]          - Bridge connection config
 * @property {string}   [bridgeConfig.url]      - WebSocket bridge URL
 * @property {Function} [bridgeConfig.getUserId] - Async fn returning the user UUID
 * @property {Function} [bridgeConfig.getOAuthToken] - Async fn returning an OAuth access token
 * @property {string}   [bridgeConfig.devUserId] - Dev-mode user ID (skips OAuth)
 * @property {string}   [initialPermissionMode] - "ask" | "auto" | etc.
 * @property {Function} [trackEvent]            - Analytics callback (eventName, props)
 * @property {Function} [onAuthenticationError] - Called when auth fails
 * @property {Function} [onRemoteExtensionWarning] - Called when extension is on a different OS
 * @property {Function} [onExtensionPaired]     - Called with (deviceId, name) on pairing
 * @property {Function} [getPersistedDeviceId]  - Returns previously paired device ID
 */
class WebSocketBridgeClient {
  /** @type {WebSocket | null} */
  ws = null;

  /** Whether the WebSocket transport is open. */
  connected = false;

  /** Whether we have received a `paired` or `waiting` ack from the bridge. */
  authenticated = false;

  /** True while a `connect()` attempt is in progress. */
  connecting = false;

  /** Handle for the reconnect setTimeout, if scheduled. */
  reconnectTimer = null;

  /** How many consecutive reconnection attempts we have made. */
  reconnectAttempts = 0;

  /**
   * Map of outstanding tool calls, keyed by tool_use_id (UUID).
   * @type {Map<string, PendingToolCall>}
   *
   * @typedef {Object} PendingToolCall
   * @property {Function}  resolve            - Promise resolve
   * @property {Function}  reject             - Promise reject
   * @property {number}    timer              - setTimeout handle for the call timeout
   * @property {Array}     results            - Accumulated partial results (for tabs_context aggregation)
   * @property {boolean}   isTabsContext       - True if this is a tabs_context_mcp call
   * @property {Function}  [onPermissionRequest] - Optional callback for permission prompts
   * @property {number}    startTime          - Date.now() when the call was sent
   * @property {string}    toolName           - Tool name for logging / telemetry
   */
  pendingCalls = new Map();

  /** Handler for MCP notifications pushed from the extension. */
  notificationHandler = null;

  /** @type {BridgeContext} */
  context;

  /** Current permission mode ("ask", "auto", etc.) */
  permissionMode = "ask";

  /** List of domains the extension is allowed to operate on without asking. */
  allowedDomains;

  /** Timeout (ms) for the tabs_context_mcp collection phase. */
  tabsContextCollectionTimeoutMs = 2000;

  /** Timeout (ms) for regular tool calls. */
  toolCallTimeoutMs = DEFAULT_TOOL_CALL_TIMEOUT_MS;

  /** Timestamp when the current connection attempt started. */
  connectionStartTime = null;

  /** Timestamp when the connection was fully established (paired/waiting). */
  connectionEstablishedTime = null;

  /** The device ID of the currently selected Chrome extension. */
  selectedDeviceId;

  /** Whether initial extension discovery has completed. */
  discoveryComplete = false;

  /** A pending discovery promise (deduplicated). */
  discoveryPromise = null;

  /**
   * Pending discovery state object.
   * @type {{ resolve: Function, timeout: number } | null}
   */
  pendingDiscovery = null;

  /** The device ID that was selected before a switch-browser operation. */
  previousSelectedDeviceId;

  /**
   * Callbacks waiting for a `peer_connected` event.
   * @type {Array<Function>}
   */
  peerConnectedWaiters = [];

  /** UUID of the current outstanding pairing request. */
  pendingPairingRequestId;

  /** Whether a pairing broadcast is in progress. */
  pairingInProgress = false;

  /** Device ID loaded from persisted config (last paired extension). */
  persistedDeviceId;

  /** Resolve callback for a pending `switchBrowser()` promise. */
  pendingSwitchResolve = null;

  // ── Constructor ──────────────────────────────────────────────────────────

  /**
   * @param {BridgeContext} context
   */
  constructor(context) {
    this.context = context;
    if (context.initialPermissionMode) {
      this.permissionMode = context.initialPermissionMode;
    }
  }

  // ── Public API ───────────────────────────────────────────────────────────

  /**
   * Ensure the bridge is connected and authenticated. If not already
   * connected, kicks off `connect()` and polls until authenticated or
   * a 10-second timeout expires.
   *
   * @returns {Promise<boolean>} True if connected + authenticated.
   */
  async ensureConnected() {
    const { logger, serverName } = this.context;

    logger.info(
      `[${serverName}] ensureConnected called, connected=${this.connected}, ` +
        `authenticated=${this.authenticated}, wsState=${this.ws?.readyState}`,
    );

    // Fast path: already good.
    if (
      this.connected &&
      this.authenticated &&
      this.ws?.readyState === WebSocket.OPEN
    ) {
      logger.info(`[${serverName}] Already connected and authenticated`);
      return true;
    }

    // Kick off a connection if one isn't in progress.
    if (!this.connecting) {
      logger.info(`[${serverName}] Not connecting, starting connection...`);
      await this.connect();
    } else {
      logger.info(`[${serverName}] Already connecting, waiting...`);
    }

    // Poll until connected+authenticated, or timeout.
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        logger.info(
          `[${serverName}] Connection timeout, connected=${this.connected}, ` +
            `authenticated=${this.authenticated}`,
        );
        resolve(false);
      }, CONNECTION_TIMEOUT_MS);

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
   * Send a tool call to the paired Chrome extension and wait for a result.
   *
   * If no extension has been selected yet, triggers discovery first.
   * The call is tracked in `pendingCalls` and resolved when a matching
   * `tool_result` message arrives over the WebSocket.
   *
   * @param {string}  toolName   - Name of the tool to invoke (e.g. "read_page")
   * @param {Object}  toolArgs   - Arguments to pass to the tool
   * @param {Object}  [options]  - Optional overrides
   * @param {string}  [options.permissionMode]     - Override permission mode for this call
   * @param {string[]} [options.allowedDomains]    - Override allowed domains for this call
   * @param {Function} [options.onPermissionRequest] - Callback when extension asks for permission
   * @returns {Promise<Object>} The tool result (or error) from the extension.
   * @throws {SocketConnectionError} If the bridge is not connected.
   */
  async callTool(toolName, toolArgs, options) {
    const { logger, serverName, trackEvent } = this.context;

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new SocketConnectionError(`[${serverName}] Bridge not connected`);
    }

    // If we haven't discovered an extension yet, do so now.
    if (!this.selectedDeviceId && !this.discoveryComplete) {
      this.discoveryPromise ??= this.discoverAndSelectExtension().finally(
        () => {
          this.discoveryPromise = null;
        },
      );
      await this.discoveryPromise;
    }

    const toolUseId = crypto.randomUUID();
    const isTabsContext = toolName === "tabs_context_mcp";
    const startTime = Date.now();
    const timeoutMs = isTabsContext
      ? this.tabsContextCollectionTimeoutMs
      : this.toolCallTimeoutMs;

    trackEvent?.("chrome_bridge_tool_call_started", {
      tool_name: toolName,
      tool_use_id: toolUseId,
    });

    const effectivePermissionMode =
      options?.permissionMode ?? this.permissionMode;
    const effectiveAllowedDomains =
      options?.allowedDomains ?? this.allowedDomains;

    return new Promise((resolve, reject) => {
      // Set up the timeout for this tool call.
      const callTimeout = setTimeout(() => {
        const pendingCall = this.pendingCalls.get(toolUseId);
        if (pendingCall) {
          this.pendingCalls.delete(toolUseId);
          const elapsedMs = Date.now() - pendingCall.startTime;

          // Special case: tabs_context_mcp may have partial results from
          // multiple extensions. If we got at least one, merge and return.
          if (isTabsContext && pendingCall.results.length > 0) {
            trackEvent?.("chrome_bridge_tool_call_completed", {
              tool_name: toolName,
              tool_use_id: toolUseId,
              duration_ms: elapsedMs,
            });
            resolve(this.mergeTabsResults(pendingCall.results));
          } else {
            logger.warn(
              `[${serverName}] Tool call timeout: ${toolName} ` +
                `(${toolUseId.slice(0, 8)}) after ${elapsedMs}ms, ` +
                `pending calls: ${this.pendingCalls.size}`,
            );
            trackEvent?.("chrome_bridge_tool_call_timeout", {
              tool_name: toolName,
              tool_use_id: toolUseId,
              duration_ms: elapsedMs,
              timeout_ms: timeoutMs,
            });
            reject(
              new SocketConnectionError(
                `[${serverName}] Tool call timed out: ${toolName}`,
              ),
            );
          }
        }
      }, timeoutMs);

      // Track this pending call.
      this.pendingCalls.set(toolUseId, {
        resolve,
        reject,
        timer: callTimeout,
        results: [],
        isTabsContext,
        onPermissionRequest: options?.onPermissionRequest,
        startTime,
        toolName,
      });

      // Build and send the tool_call message.
      const message = {
        type: "tool_call",
        tool_use_id: toolUseId,
        client_type: this.context.clientTypeId,
        tool: toolName,
        args: toolArgs,
      };

      if (this.selectedDeviceId) {
        message.target_device_id = this.selectedDeviceId;
      }
      if (effectivePermissionMode) {
        message.permission_mode = effectivePermissionMode;
      }
      if (effectiveAllowedDomains?.length) {
        message.allowed_domains = effectiveAllowedDomains;
      }
      if (options?.onPermissionRequest) {
        message.handle_permission_prompts = true;
      }

      logger.debug(
        `[${serverName}] Sending tool_call: ${toolName} (${toolUseId.slice(0, 8)})`,
      );
      this.ws.send(JSON.stringify(message));
    });
  }

  /**
   * @returns {boolean} Whether the bridge is fully connected and authenticated.
   */
  isConnected() {
    return (
      this.connected &&
      this.authenticated &&
      this.ws?.readyState === WebSocket.OPEN
    );
  }

  /**
   * Gracefully disconnect and clean up all resources.
   */
  disconnect() {
    this.cleanup();
  }

  /**
   * Register a handler for MCP notifications from the extension.
   * @param {Function} handler - Called with { method, params }
   */
  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /**
   * Update the permission mode and allowed domains.
   * @param {string}   mode    - e.g. "ask", "auto"
   * @param {string[]} [domains] - Domains allowed without prompting
   */
  async setPermissionMode(mode, domains) {
    this.permissionMode = mode;
    this.allowedDomains = domains;
  }

  // ── Extension Discovery & Pairing ───────────────────────────────────────

  /**
   * Discover connected Chrome extensions and select one to pair with.
   *
   * Strategy:
   *   1. Query the bridge for all connected extensions.
   *   2. If none found, wait up to PEER_WAIT_TIMEOUT_MS for one to appear.
   *   3. If exactly one extension, auto-select it (warn if remote).
   *   4. If a previously-persisted device ID matches, auto-select it.
   *   5. Otherwise, broadcast a pairing request and wait for user to
   *      click "Connect" in one of the extensions.
   */
  async discoverAndSelectExtension() {
    const { logger, serverName } = this.context;

    // Load the persisted device ID from config (last successfully paired device).
    this.persistedDeviceId ??= this.context.getPersistedDeviceId?.();

    let extensions = await this.queryBridgeExtensions();

    // If no extensions yet, wait for one to connect.
    if (extensions.length === 0) {
      logger.info(
        `[${serverName}] No extensions connected, waiting up to ` +
          `${PEER_WAIT_TIMEOUT_MS}ms for peer_connected`,
      );
      if (await this.waitForPeerConnected(PEER_WAIT_TIMEOUT_MS)) {
        extensions = await this.queryBridgeExtensions();
      }
    }

    this.discoveryComplete = true;

    if (extensions.length === 0) {
      logger.info(`[${serverName}] No extensions found after waiting`);
      return;
    }

    // Single extension: auto-select.
    if (extensions.length === 1) {
      const extension = extensions[0];
      if (!this.isLocalExtension(extension)) {
        this.context.onRemoteExtensionWarning?.(extension);
      }
      this.selectExtension(extension.deviceId);
      return;
    }

    // Multiple extensions: check if persisted device is among them.
    if (this.persistedDeviceId) {
      const persisted = extensions.find(
        (ext) => ext.deviceId === this.persistedDeviceId,
      );
      if (persisted) {
        logger.info(
          `[${serverName}] Auto-connecting to persisted extension: ` +
            `${persisted.name || persisted.deviceId.slice(0, 8)}`,
        );
        this.selectExtension(persisted.deviceId);
        return;
      }
    }

    // Multiple extensions, no match: broadcast a pairing request.
    this.broadcastPairingRequest();
    this.pairingInProgress = true;
  }

  /**
   * Send a `list_extensions` message to the bridge and wait for the
   * `extensions_list` response. Deduplicates by deviceId, keeping
   * the most recently connected entry.
   *
   * @returns {Promise<Array<{deviceId: string, name: string, connectedAt: number, osPlatform: string}>>}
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

    // Deduplicate by deviceId, keeping the most recently connected.
    const byDeviceId = new Map();
    for (const ext of rawExtensions) {
      const existing = byDeviceId.get(ext.deviceId);
      if (!existing || ext.connectedAt > existing.connectedAt) {
        byDeviceId.set(ext.deviceId, ext);
      }
    }
    return [...byDeviceId.values()];
  }

  /**
   * Mark a device as the currently selected extension.
   * @param {string} deviceId
   */
  selectExtension(deviceId) {
    const { logger, serverName } = this.context;
    this.selectedDeviceId = deviceId;
    this.previousSelectedDeviceId = undefined;
    logger.info(
      `[${serverName}] Selected Chrome extension: ${deviceId.slice(0, 8)}...`,
    );
  }

  /**
   * Check whether an extension is running on the same OS as this CLI.
   * @param {{ osPlatform?: string }} extension
   * @returns {boolean}
   */
  isLocalExtension(extension) {
    if (!extension.osPlatform) return false;
    return extension.osPlatform === getOSPlatformLabel();
  }

  /**
   * Wait for a `peer_connected` event within the given timeout.
   * @param {number} timeoutMs
   * @returns {Promise<boolean>} True if a peer connected, false on timeout.
   */
  waitForPeerConnected(timeoutMs) {
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        this.peerConnectedWaiters = this.peerConnectedWaiters.filter(
          (waiter) => waiter !== onPeerConnected,
        );
        resolve(false);
      }, timeoutMs);

      const onPeerConnected = (didConnect) => {
        clearTimeout(timeout);
        resolve(didConnect);
      };

      this.peerConnectedWaiters.push(onPeerConnected);
    });
  }

  /**
   * Broadcast a pairing request to all connected extensions. The first
   * extension where the user clicks "Connect" will respond with a
   * `pairing_response` message.
   */
  broadcastPairingRequest() {
    const requestId = crypto.randomUUID();
    this.pendingPairingRequestId = requestId;
    this.ws?.send(
      JSON.stringify({
        type: "pairing_request",
        request_id: requestId,
        client_type: this.context.clientTypeId,
      }),
    );
  }

  /**
   * Switch to a different Chrome browser. Deselects the current extension,
   * broadcasts a new pairing request, and waits for a user to click
   * "Connect" in a different browser.
   *
   * @returns {Promise<{deviceId: string, name: string} | "no_other_browsers" | null>}
   *   - The newly selected device, or "no_other_browsers", or null on timeout.
   */
  async switchBrowser() {
    const extensions = await this.queryBridgeExtensions();
    const currentOrPrevious =
      this.selectedDeviceId ?? this.previousSelectedDeviceId;

    // Nothing to switch to.
    if (
      extensions.length === 0 ||
      (extensions.length === 1 &&
        (!currentOrPrevious || extensions[0].deviceId === currentOrPrevious))
    ) {
      return "no_other_browsers";
    }

    // Deselect current extension.
    this.previousSelectedDeviceId = this.selectedDeviceId;
    this.selectedDeviceId = undefined;
    this.discoveryComplete = false;
    this.pairingInProgress = false;

    const requestId = crypto.randomUUID();
    this.pendingPairingRequestId = requestId;

    if (this.ws?.readyState !== WebSocket.OPEN) {
      return null;
    }

    // Broadcast the pairing request.
    this.ws.send(
      JSON.stringify({
        type: "pairing_request",
        request_id: requestId,
        client_type: this.context.clientTypeId,
      }),
    );

    // If there's already a pending switch, cancel it.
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
      }, SWITCH_BROWSER_TIMEOUT_MS);

      this.pendingSwitchResolve = (result) => {
        clearTimeout(timeout);
        this.pendingSwitchResolve = null;
        resolve(result);
      };
    });
  }

  // ── Connection ──────────────────────────────────────────────────────────

  /**
   * Open a WebSocket connection to the bridge relay server.
   *
   * Flow:
   *   1. Obtain a userId (from devUserId or bridgeConfig.getUserId).
   *   2. Obtain an OAuth token (unless dev mode).
   *   3. Connect to `bridgeConfig.url/chrome/<userId>`.
   *   4. On WS open, send a `connect` message with auth credentials.
   *   5. Set up message, close, and error handlers.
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

    let userId;
    let oauthToken;

    // --- Resolve credentials ---
    if (bridgeConfig.devUserId) {
      userId = bridgeConfig.devUserId;
      logger.debug(
        `[${serverName}] Using dev user ID for bridge connection`,
      );
    } else {
      logger.debug(
        `[${serverName}] Fetching user ID for bridge connection`,
      );
      const fetchedUserId = await bridgeConfig.getUserId();
      if (!fetchedUserId) {
        const elapsedMs = Date.now() - this.connectionStartTime;
        logger.error(
          `[${serverName}] No user ID available after ${elapsedMs}ms`,
        );
        trackEvent?.("chrome_bridge_connection_failed", {
          duration_ms: elapsedMs,
          error_type: "no_user_id",
          reconnect_attempt: this.reconnectAttempts,
        });
        this.connecting = false;
        this.context.onAuthenticationError?.();
        return;
      }

      userId = fetchedUserId;
      logger.debug(
        `[${serverName}] Fetching OAuth token for bridge connection`,
      );
      oauthToken = await bridgeConfig.getOAuthToken();

      if (!oauthToken) {
        const elapsedMs = Date.now() - this.connectionStartTime;
        logger.error(
          `[${serverName}] No OAuth token available after ${elapsedMs}ms`,
        );
        trackEvent?.("chrome_bridge_connection_failed", {
          duration_ms: elapsedMs,
          error_type: "no_oauth_token",
          reconnect_attempt: this.reconnectAttempts,
        });
        this.connecting = false;
        this.context.onAuthenticationError?.();
        return;
      }
    }

    // --- Connect WebSocket ---
    const wsUrl = `${bridgeConfig.url}/chrome/${userId}`;
    logger.info(`[${serverName}] Connecting to bridge: ${wsUrl}`);
    trackEvent?.("chrome_bridge_connection_started", { bridge_url: wsUrl });

    try {
      this.ws = new WebSocket(wsUrl);
    } catch (err) {
      const elapsedMs = Date.now() - this.connectionStartTime;
      logger.error(
        `[${serverName}] Failed to create WebSocket after ${elapsedMs}ms:`,
        err,
      );
      trackEvent?.("chrome_bridge_connection_failed", {
        duration_ms: elapsedMs,
        error_type: "websocket_error",
        reconnect_attempt: this.reconnectAttempts,
      });
      this.connecting = false;
      this.scheduleReconnect();
      return;
    }

    // --- WS event handlers ---

    this.ws.on("open", () => {
      logger.info(
        `[${serverName}] WebSocket connected, sending connect message`,
      );
      const connectMsg = {
        type: "connect",
        client_type: this.context.clientTypeId,
      };
      if (bridgeConfig.devUserId) {
        connectMsg.dev_user_id = bridgeConfig.devUserId;
      } else {
        connectMsg.oauth_token = oauthToken;
      }
      this.ws?.send(JSON.stringify(connectMsg));
    });

    this.ws.on("message", (rawData) => {
      try {
        const message = JSON.parse(rawData.toString());
        logger.debug(
          `[${serverName}] Bridge received: ${JSON.stringify(message)}`,
        );
        this.handleMessage(message);
      } catch (err) {
        logger.error(
          `[${serverName}] Failed to parse bridge message:`,
          err,
        );
      }
    });

    this.ws.on("close", (closeCode) => {
      const durationSinceEstablished = this.connectionEstablishedTime
        ? Date.now() - this.connectionEstablishedTime
        : 0;
      logger.info(
        `[${serverName}] Bridge connection closed ` +
          `(code: ${closeCode}, duration: ${durationSinceEstablished}ms)`,
      );
      trackEvent?.("chrome_bridge_disconnected", {
        close_code: closeCode,
        duration_since_connect_ms: durationSinceEstablished,
        reconnect_attempt: this.reconnectAttempts + 1,
      });
      this.connected = false;
      this.authenticated = false;
      this.connecting = false;
      this.connectionEstablishedTime = null;
      this.scheduleReconnect();
    });

    this.ws.on("error", (err) => {
      const elapsedMs = this.connectionStartTime
        ? Date.now() - this.connectionStartTime
        : 0;
      logger.error(
        `[${serverName}] Bridge WebSocket error after ${elapsedMs}ms: ${err.message}`,
      );
      trackEvent?.("chrome_bridge_connection_failed", {
        duration_ms: elapsedMs,
        error_type: "websocket_error",
        reconnect_attempt: this.reconnectAttempts,
      });
      this.connected = false;
      this.authenticated = false;
      this.connecting = false;
    });
  }

  // ── Message Handling ────────────────────────────────────────────────────

  /**
   * Central message dispatcher. Routes incoming bridge messages to the
   * appropriate handler based on the `type` field.
   *
   * @param {Object} message - Parsed JSON message from the bridge.
   */
  handleMessage(message) {
    const { logger, serverName, trackEvent } = this.context;

    switch (message.type) {
      // ── Server confirmed we are paired with an extension ──
      case "paired": {
        const elapsedMs = this.connectionStartTime
          ? Date.now() - this.connectionStartTime
          : 0;
        logger.info(
          `[${serverName}] Paired with Chrome extension (duration: ${elapsedMs}ms)`,
        );
        this.connected = true;
        this.authenticated = true;
        this.connecting = false;
        this.reconnectAttempts = 0;
        this.connectionEstablishedTime = Date.now();
        trackEvent?.("chrome_bridge_connection_succeeded", {
          duration_ms: elapsedMs,
          status: "paired",
        });
        break;
      }

      // ── Server accepted auth but no extension is online yet ──
      case "waiting": {
        const elapsedMs = this.connectionStartTime
          ? Date.now() - this.connectionStartTime
          : 0;
        logger.info(
          `[${serverName}] Waiting for Chrome extension to connect ` +
            `(duration: ${elapsedMs}ms)`,
        );
        this.connected = true;
        this.authenticated = true;
        this.connecting = false;
        this.reconnectAttempts = 0;
        this.connectionEstablishedTime = Date.now();
        trackEvent?.("chrome_bridge_connection_succeeded", {
          duration_ms: elapsedMs,
          status: "waiting",
        });
        break;
      }

      // ── A Chrome extension just connected to the bridge ──
      case "peer_connected":
        logger.info(`[${serverName}] Chrome extension connected to bridge`);
        trackEvent?.("chrome_bridge_peer_connected", null);

        // Reset discovery so the next tool call triggers re-discovery.
        if (!this.selectedDeviceId) {
          this.discoveryComplete = false;
        }

        // If our previously-selected extension reconnected (and we aren't
        // in the middle of a switch), auto-reselect it.
        if (
          this.previousSelectedDeviceId &&
          message.deviceId === this.previousSelectedDeviceId &&
          !this.pendingSwitchResolve
        ) {
          logger.info(
            `[${serverName}] Previously selected extension reconnected, auto-reselecting`,
          );
          this.selectExtension(this.previousSelectedDeviceId);
          this.previousSelectedDeviceId = undefined;
        }

        // Wake up any waiters.
        if (this.peerConnectedWaiters.length > 0) {
          const waiters = this.peerConnectedWaiters;
          this.peerConnectedWaiters = [];
          for (const waiter of waiters) {
            waiter(true);
          }
        }
        break;

      // ── A Chrome extension disconnected from the bridge ──
      case "peer_disconnected":
        logger.info(
          `[${serverName}] Chrome extension disconnected from bridge`,
        );
        trackEvent?.("chrome_bridge_peer_disconnected", null);

        if (
          message.deviceId &&
          message.deviceId === this.selectedDeviceId
        ) {
          logger.info(
            `[${serverName}] Selected extension disconnected, clearing selection`,
          );
          this.previousSelectedDeviceId = this.selectedDeviceId;
          this.selectedDeviceId = undefined;
          this.discoveryComplete = false;
        }
        break;

      // ── Response to a `list_extensions` query ──
      case "extensions_list":
        if (this.pendingDiscovery) {
          clearTimeout(this.pendingDiscovery.timeout);
          this.pendingDiscovery.resolve(message.extensions ?? []);
          this.pendingDiscovery = null;
        }
        break;

      // ── A Chrome extension accepted a pairing request ──
      case "pairing_response": {
        const { request_id: requestId, device_id: deviceId, name } = message;

        if (
          this.pendingPairingRequestId === requestId &&
          deviceId &&
          name
        ) {
          this.pendingPairingRequestId = undefined;
          this.pairingInProgress = false;
          this.selectExtension(deviceId);
          this.context.onExtensionPaired?.(deviceId, name);

          logger.info(
            `[${serverName}] Paired with "${name}" (${deviceId.slice(0, 8)})`,
          );

          // Resolve any pending switchBrowser() promise.
          if (this.pendingSwitchResolve) {
            this.pendingSwitchResolve({ deviceId, name });
            this.pendingSwitchResolve = null;
          }
        }
        break;
      }

      // ── Keep-alive ping/pong ──
      case "ping":
        this.ws?.send(JSON.stringify({ type: "pong" }));
        break;
      case "pong":
        break;

      // ── Tool execution result from the extension ──
      case "tool_result":
        this.handleToolResult(message);
        break;

      // ── Extension asking for user permission ──
      case "permission_request":
        this.handlePermissionRequest(message);
        break;

      // ── MCP notification from the extension ──
      case "notification":
        if (this.notificationHandler) {
          this.notificationHandler({
            method: message.method,
            params: message.params,
          });
        }
        break;

      // ── Bridge-level error ──
      case "error":
        logger.warn(`[${serverName}] Bridge error: ${message.error}`);
        if (this.selectedDeviceId) {
          this.selectedDeviceId = undefined;
          this.discoveryComplete = false;
        }
        break;

      default:
        logger.warn(
          `[${serverName}] Unrecognized bridge message type: ${message.type}`,
        );
    }
  }

  // ── Permission Handling ─────────────────────────────────────────────────

  /**
   * Handle a `permission_request` from the extension. Looks up the
   * corresponding pending tool call and invokes its `onPermissionRequest`
   * callback, then sends the allow/deny response back through the bridge.
   *
   * @param {Object} message
   * @param {string} message.tool_use_id
   * @param {string} message.request_id
   * @param {string} [message.tool_type]
   * @param {string} [message.url]
   * @param {*}      [message.action_data]
   */
  async handlePermissionRequest(message) {
    const { logger, serverName } = this.context;
    const toolUseId = message.tool_use_id;
    const requestId = message.request_id;

    if (!toolUseId || !requestId) {
      logger.warn(
        `[${serverName}] permission_request missing tool_use_id or request_id`,
      );
      return;
    }

    const pendingCall = this.pendingCalls.get(toolUseId);
    if (!pendingCall?.onPermissionRequest) {
      logger.debug(
        `[${serverName}] Ignoring permission_request for unknown ` +
          `tool_use_id ${toolUseId.slice(0, 8)} (not our call)`,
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
    } catch (err) {
      logger.error(
        `[${serverName}] Error handling permission request:`,
        err,
      );
      this.sendPermissionResponse(requestId, false);
    }
  }

  /**
   * Send a permission allow/deny response back to the bridge.
   * @param {string}  requestId
   * @param {boolean} allowed
   */
  sendPermissionResponse(requestId, allowed) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      const response = {
        type: "permission_response",
        request_id: requestId,
        allowed,
      };
      if (this.selectedDeviceId) {
        response.target_device_id = this.selectedDeviceId;
      }
      this.ws.send(JSON.stringify(response));
    }
  }

  // ── Tool Result Handling ────────────────────────────────────────────────

  /**
   * Process a `tool_result` message from the extension. Resolves the
   * corresponding pending call promise.
   *
   * For `tabs_context_mcp` calls without a selected device, results are
   * accumulated (since multiple extensions may respond) and merged on
   * timeout.
   *
   * @param {Object} message - The tool_result message
   */
  handleToolResult(message) {
    const { logger, serverName, trackEvent } = this.context;
    const toolUseId = message.tool_use_id;

    if (!toolUseId) {
      logger.warn(
        `[${serverName}] Received tool_result without tool_use_id`,
      );
      return;
    }

    const pendingCall = this.pendingCalls.get(toolUseId);
    if (!pendingCall) {
      logger.debug(
        `[${serverName}] Received tool_result for unknown call: ${toolUseId.slice(0, 8)}`,
      );
      return;
    }

    const elapsedMs = Date.now() - pendingCall.startTime;
    const normalizedResponse = this.normalizeBridgeResponse(message);
    const isError =
      Boolean(message.is_error) || "error" in normalizedResponse;

    // tabs_context_mcp without a selected device: accumulate results
    // from all extensions and merge on timeout.
    if (pendingCall.isTabsContext && !this.selectedDeviceId) {
      pendingCall.results.push(normalizedResponse);
    } else {
      clearTimeout(pendingCall.timer);
      this.pendingCalls.delete(toolUseId);

      if (isError) {
        const errorContent = normalizedResponse.error?.content;
        let errorMessage = "Unknown error";
        if (Array.isArray(errorContent)) {
          const textItem = errorContent.find(
            (item) =>
              typeof item === "object" && item !== null && "text" in item,
          );
          if (textItem?.text) {
            errorMessage = textItem.text.slice(0, 200);
          }
        }
        logger.warn(
          `[${serverName}] Tool call error: ${pendingCall.toolName} ` +
            `(${toolUseId.slice(0, 8)}) after ${elapsedMs}ms`,
        );
        trackEvent?.("chrome_bridge_tool_call_error", {
          tool_name: pendingCall.toolName,
          tool_use_id: toolUseId,
          duration_ms: elapsedMs,
          error_message: errorMessage,
        });
      } else {
        logger.debug(
          `[${serverName}] Tool call completed: ${pendingCall.toolName} ` +
            `(${toolUseId.slice(0, 8)}) in ${elapsedMs}ms`,
        );
        trackEvent?.("chrome_bridge_tool_call_completed", {
          tool_name: pendingCall.toolName,
          tool_use_id: toolUseId,
          duration_ms: elapsedMs,
        });
      }

      pendingCall.resolve(normalizedResponse);
    }
  }

  /**
   * Normalize a bridge response into the standard `{ result, error }` shape.
   *
   * The extension can send responses in several formats:
   *   - `{ result: ... }` or `{ error: ... }` (already normalized)
   *   - `{ content: ..., is_error: true }` -> `{ error: { content } }`
   *   - `{ content: ... }` -> `{ result: { content } }`
   *
   * @param {Object} response
   * @returns {Object}
   */
  normalizeBridgeResponse(response) {
    if (response.result || response.error) return response;
    if (response.content) {
      if (response.is_error) return { error: { content: response.content } };
      return { result: { content: response.content } };
    }
    return response;
  }

  /**
   * Merge multiple tabs_context_mcp results from different extensions
   * into a single unified response listing all available tabs.
   *
   * Each result may contain tab data as JSON arrays or objects with
   * an `availableTabs` key.
   *
   * @param {Array<Object>} results - Array of normalized bridge responses
   * @returns {Object} Merged response with all tabs combined
   */
  mergeTabsResults(results) {
    const allTabs = [];

    for (const result of results) {
      const contentItems = result.result?.content;
      if (!contentItems || !Array.isArray(contentItems)) continue;

      for (const item of contentItems) {
        if (item.type === "text" && item.text) {
          try {
            const parsed = JSON.parse(item.text);
            if (Array.isArray(parsed)) {
              allTabs.push(...parsed);
            } else if (
              parsed?.availableTabs &&
              Array.isArray(parsed.availableTabs)
            ) {
              allTabs.push(...parsed.availableTabs);
            }
          } catch {
            // Ignore unparseable text content.
          }
        }
      }
    }

    if (allTabs.length > 0) {
      const tabSummary = allTabs
        .map((tab) => {
          return `  \u2022 tabId ${tab.tabId}: "${tab.title}" (${tab.url})`;
        })
        .join("\n");

      return {
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({ availableTabs: allTabs }),
            },
            {
              type: "text",
              text: `\n\nTab Context:\n- Available tabs:\n${tabSummary}`,
            },
          ],
        },
      };
    }

    // Fallback: return the first result as-is.
    return results[0];
  }

  // ── Reconnection ────────────────────────────────────────────────────────

  /**
   * Schedule a reconnection attempt with exponential backoff.
   *
   * Backoff formula: min(2000 * 1.5^(attempt-1), 30000)
   * Gives up entirely after MAX_RECONNECT_ATTEMPTS (100).
   */
  scheduleReconnect() {
    const { logger, serverName, trackEvent } = this.context;

    if (this.reconnectTimer) return;

    this.reconnectAttempts++;

    if (this.reconnectAttempts > MAX_RECONNECT_ATTEMPTS) {
      logger.warn(
        `[${serverName}] Giving up bridge reconnection after ` +
          `${MAX_RECONNECT_ATTEMPTS} attempts`,
      );
      trackEvent?.("chrome_bridge_reconnect_exhausted", {
        total_attempts: MAX_RECONNECT_ATTEMPTS,
      });
      this.reconnectAttempts = 0;
      return;
    }

    const delayMs = Math.min(
      RECONNECT_BASE_DELAY_MS *
        Math.pow(1.5, this.reconnectAttempts - 1),
      RECONNECT_MAX_DELAY_MS,
    );

    // Log frequently at first, then only every 10th attempt.
    if (
      this.reconnectAttempts <= 10 ||
      this.reconnectAttempts % 10 === 0
    ) {
      logger.info(
        `[${serverName}] Bridge reconnecting in ${Math.round(delayMs)}ms ` +
          `(attempt ${this.reconnectAttempts})`,
      );
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
  }

  // ── Teardown ────────────────────────────────────────────────────────────

  /**
   * Close the WebSocket and reset all connection state.
   * Resolves/rejects any pending discovery or switch promises.
   */
  closeSocket() {
    // Tear down the WebSocket.
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.close();
      this.ws = null;
    }

    // Reset connection state.
    this.connected = false;
    this.authenticated = false;
    this.selectedDeviceId = undefined;
    this.discoveryComplete = false;
    this.pendingPairingRequestId = undefined;
    this.pairingInProgress = false;

    // Cancel any pending browser switch.
    if (this.pendingSwitchResolve) {
      this.pendingSwitchResolve(null);
      this.pendingSwitchResolve = null;
    }

    // Cancel any pending discovery.
    if (this.pendingDiscovery) {
      clearTimeout(this.pendingDiscovery.timeout);
      this.pendingDiscovery.resolve([]);
      this.pendingDiscovery = null;
    }

    // Reject any peer-connected waiters.
    if (this.peerConnectedWaiters.length > 0) {
      const waiters = this.peerConnectedWaiters;
      this.peerConnectedWaiters = [];
      for (const waiter of waiters) {
        waiter(false);
      }
    }
  }

  /**
   * Full cleanup: cancel reconnect timer, reject all pending tool calls,
   * close the socket, and reset the reconnect counter.
   */
  cleanup() {
    // Cancel scheduled reconnect.
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // Reject all pending tool calls.
    for (const [toolUseId, pendingCall] of this.pendingCalls) {
      clearTimeout(pendingCall.timer);
      pendingCall.reject(
        new SocketConnectionError("Bridge client disconnected"),
      );
      this.pendingCalls.delete(toolUseId);
    }

    this.closeSocket();
    this.reconnectAttempts = 0;
  }
}

// ─── Factory ────────────────────────────────────────────────────────────────

/**
 * Create a new WebSocketBridgeClient instance.
 * @param {BridgeContext} context
 * @returns {WebSocketBridgeClient}
 */
function createWebSocketBridgeClient(context) {
  return new WebSocketBridgeClient(context);
}

// ─── Bridge URL Selection ───────────────────────────────────────────────────

/**
 * Determine the WebSocket bridge URL based on feature flags and
 * environment variables.
 *
 * Checks:
 *   1. Feature flag `tengu_copper_bridge` must be enabled.
 *   2. If `USE_LOCAL_OAUTH` or `LOCAL_BRIDGE` env var is truthy,
 *      use the local dev bridge.
 *   3. If `USE_STAGING_OAUTH` is truthy, use the staging bridge.
 *   4. Otherwise, use the production bridge.
 *
 * @returns {string | undefined} The bridge WebSocket URL, or undefined
 *   if the bridge feature is not enabled (falls back to native socket).
 */
function getBridgeUrl() {
  // Gate on the "tengu_copper_bridge" feature flag.
  if (!isFeatureEnabled("tengu_copper_bridge", false)) return;

  if (isTruthyEnvVar(process.env.USE_LOCAL_OAUTH) ||
      isTruthyEnvVar(process.env.LOCAL_BRIDGE)) {
    return "ws://localhost:8765";
  }

  if (isTruthyEnvVar(process.env.USE_STAGING_OAUTH)) {
    return "wss://bridge-staging.claudeusercontent.com";
  }

  return "wss://bridge.claudeusercontent.com";
}

/**
 * Check whether the local bridge should be used (for dev mode).
 * @returns {boolean}
 */
function isLocalBridge() {
  return (
    isTruthyEnvVar(process.env.USE_LOCAL_OAUTH) ||
    isTruthyEnvVar(process.env.LOCAL_BRIDGE)
  );
}

// ─── Chrome Context Factory ─────────────────────────────────────────────────

/** URL for the Chrome extension installation page. */
const CHROME_EXTENSION_URL = "https://claude.ai/chrome";

/** URL for filing bugs against claude-in-chrome. */
const BUG_REPORT_URL =
  "https://github.com/anthropics/claude-code/issues/new?labels=bug,claude-in-chrome";

/** Event properties that are allowed to be forwarded as strings. */
const ALLOWED_STRING_EVENT_PROPS = new Set([
  "bridge_status",
  "error_type",
  "tool_name",
]);

/**
 * Build a complete Chrome bridge context object suitable for passing
 * to `createWebSocketBridgeClient()` or the MCP server factory.
 *
 * Wires up:
 *   - Logging (via the internal `BridgeLogger`)
 *   - Bridge URL and OAuth credential retrieval
 *   - Extension pairing persistence
 *   - Analytics event tracking
 *   - Socket paths for native-host fallback
 *
 * @param {Object} [options]
 * @param {string} [options.CLAUDE_CHROME_PERMISSION_MODE] - Override env var
 * @returns {BridgeContext}
 */
function createChromeContext(options) {
  const logger = new BridgeLogger();
  const bridgeUrl = getBridgeUrl();

  logger.info(`Bridge URL: ${bridgeUrl ?? "none (using native socket)"}`);

  return {
    serverName: "Claude in Chrome",
    logger,
    socketPath: getDefaultSocketPath(),
    getSocketPaths: getAllSocketPaths,
    clientTypeId: "claude-code",

    /**
     * Called when authentication fails (no user ID or OAuth token).
     */
    onAuthenticationError: () => {
      logger.warn(
        "Authentication error occurred. Please ensure you are logged " +
          "into the Claude browser extension with the same claude.ai " +
          "account as Claude Code.",
      );
    },

    /**
     * Returns a user-facing error message when the tool call finds
     * the extension disconnected.
     * @returns {string}
     */
    onToolCallDisconnected: () => {
      return (
        `Browser extension is not connected. Please ensure the Claude ` +
        `browser extension is installed and running (${CHROME_EXTENSION_URL}), ` +
        `and that you are logged into claude.ai with the same account as ` +
        `Claude Code. If this is your first time connecting to Chrome, you ` +
        `may need to restart Chrome for the installation to take effect. ` +
        `If you continue to experience issues, please report a bug: ${BUG_REPORT_URL}`
      );
    },

    /**
     * Called when a Chrome extension accepts a pairing request.
     * Persists the device ID + name to the global config file.
     *
     * @param {string} deviceId
     * @param {string} deviceName
     */
    onExtensionPaired: (deviceId, deviceName) => {
      updateConfig((config) => {
        if (
          config.chromeExtension?.pairedDeviceId === deviceId &&
          config.chromeExtension?.pairedDeviceName === deviceName
        ) {
          return config;
        }
        return {
          ...config,
          chromeExtension: {
            pairedDeviceId: deviceId,
            pairedDeviceName: deviceName,
          },
        };
      });
      logger.info(
        `Paired with "${deviceName}" (${deviceId.slice(0, 8)})`,
      );
    },

    /**
     * Retrieve the previously-paired device ID from persisted config.
     * @returns {string | undefined}
     */
    getPersistedDeviceId: () => {
      return getConfig().chromeExtension?.pairedDeviceId;
    },

    // Bridge config (only present when WebSocket bridge is enabled).
    ...(bridgeUrl && {
      bridgeConfig: {
        url: bridgeUrl,

        /**
         * Get the current user's account UUID from persisted config.
         * @returns {Promise<string | undefined>}
         */
        getUserId: async () => {
          return getConfig().oauthAccount?.accountUuid;
        },

        /**
         * Get the current OAuth access token.
         * @returns {Promise<string>}
         */
        getOAuthToken: async () => {
          return getOAuthCredentials()?.accessToken ?? "";
        },

        // In local dev mode, skip OAuth entirely.
        ...(isLocalBridge() && { devUserId: "dev_user_local" }),
      },
    }),

    // Permission mode override from env or options.
    ...((options?.CLAUDE_CHROME_PERMISSION_MODE ||
      process.env.CLAUDE_CHROME_PERMISSION_MODE) && {
      initialPermissionMode:
        options?.CLAUDE_CHROME_PERMISSION_MODE ??
        process.env.CLAUDE_CHROME_PERMISSION_MODE,
    }),

    /**
     * Forward analytics events, filtering to safe property types.
     *
     * @param {string} eventName
     * @param {Object} [properties]
     */
    trackEvent: (eventName, properties) => {
      const safeProps = {};
      if (properties) {
        for (const [key, value] of Object.entries(properties)) {
          // Rename "status" to avoid collision with reserved analytics field.
          const propKey = key === "status" ? "bridge_status" : key;
          if (typeof value === "boolean" || typeof value === "number") {
            safeProps[propKey] = value;
          } else if (
            typeof value === "string" &&
            ALLOWED_STRING_EVENT_PROPS.has(propKey)
          ) {
            safeProps[propKey] = value;
          }
        }
      }
      trackAnalyticsEvent(eventName, safeProps);
    },
  };
}

// ─── Bridge Logger ──────────────────────────────────────────────────────────

/**
 * Simple logger that delegates to the CLI's internal logging function.
 * All bridge log lines pass through `format()` from Node's `util` module.
 */
class BridgeLogger {
  silly(message, ...args) {
    logInternal(format(message, ...args), { level: "debug" });
  }
  debug(message, ...args) {
    logInternal(format(message, ...args), { level: "debug" });
  }
  info(message, ...args) {
    logInternal(format(message, ...args), { level: "info" });
  }
  warn(message, ...args) {
    logInternal(format(message, ...args), { level: "warn" });
  }
  error(message, ...args) {
    logInternal(format(message, ...args), { level: "error" });
  }
}

// ─── Utility Stubs (reference the real implementations in cli.js) ───────────
//
// These functions are called from createChromeContext() and represent
// dependencies that are defined elsewhere in the codebase. In the actual
// cli.js bundle, they're resolved by the module system.
//
// Documented here so readers understand the contract.

/**
 * Check a feature flag value from GrowthBook.
 * @param {string} flagName
 * @param {*} defaultValue
 * @returns {*}
 * @stub jA(flagName, defaultValue)
 */
// function isFeatureEnabled(flagName, defaultValue) { ... }

/**
 * Check if an env var value is truthy ("1", "true", "yes", "on").
 * @param {*} value
 * @returns {boolean}
 * @stub X1(value)
 */
// function isTruthyEnvVar(value) { ... }

/**
 * Read the persisted CLI config from disk (with caching).
 * @returns {Object}
 * @stub k1()
 */
// function getConfig() { ... }

/**
 * Update the persisted CLI config atomically.
 * @param {Function} updater - (config) => newConfig
 * @stub J8(updater)
 */
// function updateConfig(updater) { ... }

/**
 * Get the current OAuth credentials (access token, etc.).
 * @returns {{ accessToken: string } | null}
 * @stub z4()
 */
// function getOAuthCredentials() { ... }

/**
 * Get the default Unix socket path for the native host bridge.
 * @returns {string}
 * @stub kM1()
 */
// function getDefaultSocketPath() { ... }

/**
 * Get all possible socket paths for the native host bridge.
 * @returns {string[]}
 * @stub c_4()
 */
// function getAllSocketPaths() { ... }

/**
 * Internal logging function used throughout the CLI.
 * @param {string} message
 * @param {{ level: string }} [options]
 * @stub y(message, options)
 */
// function logInternal(message, options) { ... }

/**
 * Track an analytics event.
 * @param {string} eventName
 * @param {Object} properties
 * @stub n(eventName, properties)
 */
// function trackAnalyticsEvent(eventName, properties) { ... }

// ─── Exports ────────────────────────────────────────────────────────────────

export {
  WebSocketBridgeClient,
  createWebSocketBridgeClient,
  getBridgeUrl,
  isLocalBridge,
  createChromeContext,
  BridgeLogger,
  SocketConnectionError,
  getOSPlatformLabel,

  // Constants
  EXTENSION_DISCOVERY_TIMEOUT_MS,
  PEER_WAIT_TIMEOUT_MS,
  MAX_RECONNECT_ATTEMPTS,
  RECONNECT_BASE_DELAY_MS,
  RECONNECT_MAX_DELAY_MS,
  CHROME_EXTENSION_URL,
  BUG_REPORT_URL,
};
