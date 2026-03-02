/**
 * session-websocket.js — Deobfuscated from cli.js (lines ~546686–547003)
 *
 * Two classes:
 *   1. SessionsWebSocket  — Low-level WebSocket that subscribes to a session's
 *      real-time event channel and handles reconnection/ping/pong.
 *   2. RemoteSessionManager — Higher-level wrapper that routes control_request /
 *      control_response messages, manages tool-permission flows, and exposes
 *      send / interrupt / reconnect operations.
 */

import { randomUUID } from "crypto";

// ─── External helpers (provided by the runtime) ───────────────────────────────
//   log(msg)              — debug logger (originally `y`)
//   logError(err)         — error logger (originally `$6`)
//   jsonParse(str)        — JSON.parse wrapper (originally `_8`)
//   jsonStringify(obj)    — JSON.stringify wrapper (originally `p6`)
//   getConfig()           — returns { BASE_API_URL, ... } (originally `r7()`)
//   getProxyForUrl(url)   — returns HTTP agent/proxy for Node (originally `NU`)
//   getBunProxy(url)      — returns proxy string for Bun (originally `VU`)
//   sendEventToRemoteSession(sessionId, message)
//                         — POST /v1/sessions/:id/events (originally `i$8`)

// ─── Constants ────────────────────────────────────────────────────────────────

/** Delay (ms) before each automatic reconnect attempt. */
const RECONNECT_DELAY_MS = 2000;

/** Maximum number of consecutive reconnect attempts before giving up. */
const MAX_RECONNECT_ATTEMPTS = 5;

/** How often (ms) to send WebSocket ping frames to keep the connection alive. */
const PING_INTERVAL_MS = 30_000;

/**
 * WebSocket close codes that signal the connection should NOT be retried.
 *   4001 — session deleted / explicitly terminated
 *   4003 — forbidden (auth permanently revoked)
 */
const PERMANENT_CLOSE_CODES = new Set([4001, 4003]);

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Validates that a parsed message looks like a typed session event.
 * @param {unknown} message
 * @returns {boolean}
 */
function isTypedMessage(message) {
  if (typeof message !== "object" || message === null || !("type" in message))
    return false;
  return typeof message.type === "string";
}

/**
 * Returns true for messages that are NOT part of the control protocol
 * (i.e. regular session events that should be forwarded to the UI).
 * @param {object} message
 * @returns {boolean}
 */
function isRegularSessionEvent(message) {
  return message.type !== "control_request" && message.type !== "control_response";
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  SessionsWebSocket
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * @typedef {Object} SessionsWebSocketCallbacks
 * @property {(message: object) => void}  onMessage   — Fired for every valid typed message.
 * @property {() => void}                [onConnected] — Fired after a successful connection/reconnection.
 * @property {() => void}                [onClose]     — Fired when the socket is permanently closed.
 * @property {(error: Error) => void}    [onError]     — Fired on transport errors.
 */

/**
 * Subscribes to a remote Claude Code session over WebSocket.
 *
 * Endpoint:
 *   wss://<BASE_API_URL>/v1/sessions/ws/<sessionId>/subscribe?organization_uuid=<orgUuid>
 *
 * Authentication is sent as a Bearer token in the `Authorization` header (works
 * with both Bun's native WebSocket and the Node `ws` package).
 *
 * The connection is kept alive with periodic ping frames. On unexpected close it
 * will automatically reconnect up to MAX_RECONNECT_ATTEMPTS times, unless the
 * close code is in PERMANENT_CLOSE_CODES.
 */
class SessionsWebSocket {
  /** @type {string} */
  sessionId;

  /** @type {string} */
  orgUuid;

  /** @type {string} */
  accessToken;

  /** @type {SessionsWebSocketCallbacks} */
  callbacks;

  /** @type {WebSocket | null} */
  ws = null;

  /** @type {"closed" | "connecting" | "connected"} */
  state = "closed";

  /** @type {number} */
  reconnectAttempts = 0;

  /** @type {ReturnType<typeof setInterval> | null} */
  pingInterval = null;

  /** @type {ReturnType<typeof setTimeout> | null} */
  reconnectTimer = null;

  /**
   * @param {string} sessionId
   * @param {string} orgUuid
   * @param {string} accessToken
   * @param {SessionsWebSocketCallbacks} callbacks
   */
  constructor(sessionId, orgUuid, accessToken, callbacks) {
    this.sessionId = sessionId;
    this.orgUuid = orgUuid;
    this.accessToken = accessToken;
    this.callbacks = callbacks;
  }

  /**
   * Opens (or re-opens) the WebSocket connection.
   *
   * Constructs the subscribe URL from BASE_API_URL, replacing https:// with
   * wss://, and passes the access token via the Authorization header.
   *
   * Supports two runtimes:
   *   - **Bun**: uses `globalThis.WebSocket` with `{ headers, proxy }`.
   *   - **Node**: dynamically imports the `ws` package and passes
   *     `{ headers, agent }`.
   */
  async connect() {
    if (this.state === "connecting") {
      log("[SessionsWebSocket] Already connecting");
      return;
    }
    this.state = "connecting";

    const wsUrl =
      `${getConfig().BASE_API_URL.replace("https://", "wss://")}/v1/sessions/ws/${this.sessionId}/subscribe?organization_uuid=${this.orgUuid}`;
    log(`[SessionsWebSocket] Connecting to ${wsUrl}`);

    const headers = {
      Authorization: `Bearer ${this.accessToken}`,
      "anthropic-version": "2023-06-01",
    };

    if (typeof Bun !== "undefined") {
      // ── Bun runtime ──────────────────────────────────────────────────────
      const socket = new globalThis.WebSocket(wsUrl, {
        headers,
        proxy: getBunProxy(wsUrl),
      });
      this.ws = socket;

      socket.addEventListener("open", () => {
        log("[SessionsWebSocket] Connection opened, authenticated via headers");
        this.state = "connected";
        this.reconnectAttempts = 0;
        this.startPingInterval();
        this.callbacks.onConnected?.();
      });

      socket.addEventListener("message", (event) => {
        const data = typeof event.data === "string" ? event.data : String(event.data);
        this.handleMessage(data);
      });

      socket.addEventListener("error", () => {
        const err = new Error("[SessionsWebSocket] WebSocket error");
        logError(err);
        this.callbacks.onError?.(err);
      });

      socket.addEventListener("close", (event) => {
        log(`[SessionsWebSocket] Closed: code=${event.code} reason=${event.reason}`);
        this.handleClose(event.code);
      });

      socket.addEventListener("pong", () => {
        log("[SessionsWebSocket] Pong received");
      });
    } else {
      // ── Node.js runtime (dynamic import of `ws`) ────────────────────────
      const { default: WebSocketImpl } = await import("ws");
      const socket = new WebSocketImpl(wsUrl, {
        headers,
        agent: getProxyForUrl(wsUrl),
      });
      this.ws = socket;

      socket.on("open", () => {
        log("[SessionsWebSocket] Connection opened, authenticated via headers");
        this.state = "connected";
        this.reconnectAttempts = 0;
        this.startPingInterval();
        this.callbacks.onConnected?.();
      });

      socket.on("message", (rawData) => {
        this.handleMessage(rawData.toString());
      });

      socket.on("error", (err) => {
        logError(new Error(`[SessionsWebSocket] Error: ${err.message}`));
        this.callbacks.onError?.(err);
      });

      socket.on("close", (code, reason) => {
        log(`[SessionsWebSocket] Closed: code=${code} reason=${reason.toString()}`);
        this.handleClose(code);
      });

      socket.on("pong", () => {
        log("[SessionsWebSocket] Pong received");
      });
    }
  }

  /**
   * Parses and dispatches an incoming raw WebSocket message string.
   * Invalid JSON or messages without a `type` field are silently discarded.
   * @param {string} rawMessage
   */
  handleMessage(rawMessage) {
    try {
      const parsed = JSON.parse(rawMessage);
      if (isTypedMessage(parsed)) {
        this.callbacks.onMessage(parsed);
      } else {
        log(
          `[SessionsWebSocket] Ignoring message type: ${
            typeof parsed === "object" && parsed !== null && "type" in parsed
              ? String(parsed.type)
              : "unknown"
          }`,
        );
      }
    } catch (err) {
      logError(
        new Error(
          `[SessionsWebSocket] Failed to parse message: ${
            err instanceof Error ? err.message : String(err)
          }`,
        ),
      );
    }
  }

  /**
   * Handles a WebSocket close event.
   *
   * - If the close code is in PERMANENT_CLOSE_CODES (4001 session deleted,
   *   4003 forbidden), no reconnection is attempted.
   * - Otherwise, if the socket was previously in "connected" state and we
   *   haven't exhausted MAX_RECONNECT_ATTEMPTS, schedule an automatic
   *   reconnect after RECONNECT_DELAY_MS.
   * - If reconnection is not possible, calls onClose.
   *
   * @param {number} closeCode
   */
  handleClose(closeCode) {
    this.stopPingInterval();
    if (this.state === "closed") return;

    this.ws = null;
    const previousState = this.state;
    this.state = "closed";

    if (PERMANENT_CLOSE_CODES.has(closeCode)) {
      log(`[SessionsWebSocket] Permanent close code ${closeCode}, not reconnecting`);
      this.callbacks.onClose?.();
      return;
    }

    if (previousState === "connected" && this.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
      this.reconnectAttempts++;
      log(
        `[SessionsWebSocket] Scheduling reconnect (attempt ${this.reconnectAttempts}/${MAX_RECONNECT_ATTEMPTS})`,
      );
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, RECONNECT_DELAY_MS);
    } else {
      log("[SessionsWebSocket] Not reconnecting");
      this.callbacks.onClose?.();
    }
  }

  /**
   * Begins sending periodic ping frames to keep the connection alive.
   * Automatically stops any previously running interval.
   */
  startPingInterval() {
    this.stopPingInterval();
    this.pingInterval = setInterval(() => {
      if (this.ws && this.state === "connected") {
        try {
          this.ws.ping?.();
        } catch {
          // swallow — will be caught by close/error handlers
        }
      }
    }, PING_INTERVAL_MS);
  }

  /** Stops the ping interval if one is running. */
  stopPingInterval() {
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
  }

  /**
   * Sends a **control_response** message over the WebSocket.
   *
   * Control responses are replies to control_request messages (e.g. answering
   * a `can_use_tool` permission prompt).
   *
   * @param {object} controlResponse — Full typed envelope:
   *   {
   *     type: "control_response",
   *     response: {
   *       subtype: "success" | "error",
   *       request_id: string,
   *       response?: { behavior, updatedInput?, message? },
   *       error?: string,
   *     }
   *   }
   */
  sendControlResponse(controlResponse) {
    if (!this.ws || this.state !== "connected") {
      logError(new Error("[SessionsWebSocket] Cannot send: not connected"));
      return;
    }
    log("[SessionsWebSocket] Sending control response");
    this.ws.send(JSON.stringify(controlResponse));
  }

  /**
   * Sends a **control_request** message over the WebSocket.
   *
   * A unique `request_id` (UUID v4) is generated automatically.
   *
   * Known subtypes:
   *   - `"interrupt"` — request the remote session to cancel its current turn.
   *
   * @param {object} request — The inner request payload, e.g. `{ subtype: "interrupt" }`.
   */
  sendControlRequest(request) {
    if (!this.ws || this.state !== "connected") {
      logError(new Error("[SessionsWebSocket] Cannot send: not connected"));
      return;
    }
    const envelope = {
      type: "control_request",
      request_id: randomUUID(),
      request,
    };
    log(`[SessionsWebSocket] Sending control request: ${request.subtype}`);
    this.ws.send(JSON.stringify(envelope));
  }

  /**
   * @returns {boolean} Whether the WebSocket is currently in the "connected" state.
   */
  isConnected() {
    return this.state === "connected";
  }

  /**
   * Permanently closes the WebSocket. No reconnection will be attempted.
   * Clears all timers and nullifies the socket reference.
   */
  close() {
    log("[SessionsWebSocket] Closing connection");
    this.state = "closed";
    this.stopPingInterval();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  /**
   * Forces a reconnection regardless of the current reconnect counter.
   * Closes the existing socket, resets reconnectAttempts to 0, then
   * schedules a new connect() after a short 500 ms delay.
   */
  reconnect() {
    log("[SessionsWebSocket] Force reconnecting");
    this.reconnectAttempts = 0;
    this.close();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 500);
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  RemoteSessionManager
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * @typedef {Object} RemoteSessionConfig
 * @property {string}  sessionId
 * @property {string}  accessToken
 * @property {string}  orgUuid
 * @property {boolean} [hasInitialPrompt=false]
 */

/**
 * @typedef {Object} RemoteSessionCallbacks
 * @property {(message: object) => void}                       onMessage
 * @property {(request: object, requestId: string) => void}    onPermissionRequest
 * @property {() => void}                                     [onConnected]
 * @property {() => void}                                     [onDisconnected]
 * @property {(error: Error) => void}                         [onError]
 */

/**
 * @typedef {Object} PermissionResponse
 * @property {"allow" | "deny"} behavior
 * @property {object}          [updatedInput]  — Present when behavior === "allow"
 * @property {string}          [message]       — Present when behavior === "deny"
 */

/**
 * Creates a RemoteSessionConfig.
 * @param {string}  sessionId
 * @param {string}  accessToken
 * @param {string}  orgUuid
 * @param {boolean} [hasInitialPrompt=false]
 * @returns {RemoteSessionConfig}
 */
function createRemoteSessionConfig(sessionId, accessToken, orgUuid, hasInitialPrompt = false) {
  return { sessionId, accessToken, orgUuid, hasInitialPrompt };
}

/**
 * High-level manager for a remote Claude Code session.
 *
 * Wraps a SessionsWebSocket and provides:
 *   - Routing of incoming `control_request` messages (currently only
 *     `can_use_tool` is handled — anything else gets an error response).
 *   - A permission-request/response flow for tool usage approval.
 *   - Sending user messages to the session via the REST API.
 *   - Interrupt (cancel) and reconnect operations.
 */
class RemoteSessionManager {
  /** @type {RemoteSessionConfig} */
  config;

  /** @type {RemoteSessionCallbacks} */
  callbacks;

  /** @type {SessionsWebSocket | null} */
  websocket = null;

  /**
   * Tracks permission requests that have been received from the remote
   * session but not yet answered by the local user.
   * @type {Map<string, object>}  requestId -> request payload
   */
  pendingPermissionRequests = new Map();

  /**
   * @param {RemoteSessionConfig}   config
   * @param {RemoteSessionCallbacks} callbacks
   */
  constructor(config, callbacks) {
    this.config = config;
    this.callbacks = callbacks;
  }

  /**
   * Opens the WebSocket connection to the subscribe channel.
   */
  connect() {
    log(`[RemoteSessionManager] Connecting to session ${this.config.sessionId}`);

    /** @type {SessionsWebSocketCallbacks} */
    const wsCallbacks = {
      onMessage: (message) => this.handleMessage(message),
      onConnected: () => {
        log("[RemoteSessionManager] Connected");
        this.callbacks.onConnected?.();
      },
      onClose: () => {
        log("[RemoteSessionManager] Disconnected");
        this.callbacks.onDisconnected?.();
      },
      onError: (err) => {
        logError(err);
        this.callbacks.onError?.(err);
      },
    };

    this.websocket = new SessionsWebSocket(
      this.config.sessionId,
      this.config.orgUuid,
      this.config.accessToken,
      wsCallbacks,
    );
    this.websocket.connect();
  }

  /**
   * Top-level message dispatcher. Three paths:
   *   1. `control_request`  — routed to handleControlRequest
   *   2. `control_response` — logged and discarded (we initiated the request,
   *      but don't currently process responses)
   *   3. Everything else    — forwarded to the caller via onMessage
   *
   * @param {object} message
   */
  handleMessage(message) {
    if (message.type === "control_request") {
      this.handleControlRequest(message);
      return;
    }
    if (message.type === "control_response") {
      log("[RemoteSessionManager] Received control response");
      return;
    }
    if (isRegularSessionEvent(message)) {
      this.callbacks.onMessage(message);
    }
  }

  /**
   * Handles an incoming control_request from the remote session.
   *
   * Currently the only known subtype is `can_use_tool`, which asks the local
   * user whether the remote agent is allowed to invoke a particular tool.
   *
   * For any unknown subtype, an error response is sent back immediately.
   *
   * Message shape (incoming):
   *   {
   *     type: "control_request",
   *     request_id: string,
   *     request: {
   *       subtype: "can_use_tool",
   *       tool_name: string,
   *       // ...additional tool metadata
   *     }
   *   }
   *
   * @param {object} controlRequestEnvelope
   */
  handleControlRequest(controlRequestEnvelope) {
    const { request_id: requestId, request } = controlRequestEnvelope;

    if (request.subtype === "can_use_tool") {
      log(`[RemoteSessionManager] Permission request for tool: ${request.tool_name}`);
      this.pendingPermissionRequests.set(requestId, request);
      this.callbacks.onPermissionRequest(request, requestId);
    } else {
      log(
        `[RemoteSessionManager] Unsupported control request subtype: ${request.subtype}`,
      );
      const errorResponse = {
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: `Unsupported control request subtype: ${request.subtype}`,
        },
      };
      this.websocket?.sendControlResponse(errorResponse);
    }
  }

  /**
   * Sends a user message to the remote session via the REST API
   * (POST /v1/sessions/:id/events).
   *
   * @param {string} message
   * @returns {Promise<boolean>}
   */
  async sendMessage(message) {
    log(
      `[RemoteSessionManager] Sending message to session ${this.config.sessionId}`,
    );
    const success = await sendEventToRemoteSession(this.config.sessionId, message);
    if (!success) {
      logError(
        new Error(
          `[RemoteSessionManager] Failed to send message to session ${this.config.sessionId}`,
        ),
      );
    }
    return success;
  }

  /**
   * Responds to a pending tool-permission request.
   *
   * @param {string}             requestId         — The request_id from the original control_request.
   * @param {PermissionResponse} permissionResponse — Either allow (with updatedInput) or deny (with message).
   *
   * Outgoing control_response shape:
   *   {
   *     type: "control_response",
   *     response: {
   *       subtype: "success",
   *       request_id: string,
   *       response: {
   *         behavior: "allow" | "deny",
   *         updatedInput?: object,   // when behavior === "allow"
   *         message?: string,        // when behavior === "deny"
   *       }
   *     }
   *   }
   */
  respondToPermissionRequest(requestId, permissionResponse) {
    if (!this.pendingPermissionRequests.get(requestId)) {
      logError(
        new Error(
          `[RemoteSessionManager] No pending permission request with ID: ${requestId}`,
        ),
      );
      return;
    }
    this.pendingPermissionRequests.delete(requestId);

    const controlResponse = {
      type: "control_response",
      response: {
        subtype: "success",
        request_id: requestId,
        response: {
          behavior: permissionResponse.behavior,
          ...(permissionResponse.behavior === "allow"
            ? { updatedInput: permissionResponse.updatedInput }
            : { message: permissionResponse.message }),
        },
      },
    };

    log(`[RemoteSessionManager] Sending permission response: ${permissionResponse.behavior}`);
    this.websocket?.sendControlResponse(controlResponse);
  }

  /**
   * @returns {boolean} Whether the underlying WebSocket is currently connected.
   */
  isConnected() {
    return this.websocket?.isConnected() ?? false;
  }

  /**
   * Sends an `interrupt` control_request to the remote session, asking it to
   * cancel the currently running turn.
   */
  cancelSession() {
    log("[RemoteSessionManager] Sending interrupt signal");
    this.websocket?.sendControlRequest({ subtype: "interrupt" });
  }

  /**
   * @returns {string} The session ID this manager is connected to.
   */
  getSessionId() {
    return this.config.sessionId;
  }

  /**
   * Tears down the WebSocket connection and clears all pending state.
   */
  disconnect() {
    log("[RemoteSessionManager] Disconnecting");
    this.websocket?.close();
    this.websocket = null;
    this.pendingPermissionRequests.clear();
  }

  /**
   * Forces the underlying WebSocket to reconnect (resets the attempt counter).
   */
  reconnect() {
    log("[RemoteSessionManager] Reconnecting WebSocket");
    this.websocket?.reconnect();
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Exports
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

export {
  // Constants
  RECONNECT_DELAY_MS,
  MAX_RECONNECT_ATTEMPTS,
  PING_INTERVAL_MS,
  PERMANENT_CLOSE_CODES,

  // Helpers
  isTypedMessage,
  isRegularSessionEvent,

  // Classes
  SessionsWebSocket,
  RemoteSessionManager,
  createRemoteSessionConfig,
};
