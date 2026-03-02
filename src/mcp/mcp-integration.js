/**
 * Claude Code - MCP Tool Registration & Server Connection
 *
 * Deobfuscated from cli.js (v2.1.63, build 2026-02-28)
 *
 * This module contains the MCP integration layer:
 *
 *   1. connectToMcpServer  (cli.js: gR, lines ~283029-283679)
 *      Cached connection factory that creates transports and clients for
 *      each server type (stdio, sse, http, ws, claudeai-proxy, chrome in-process).
 *
 *   2. fetchMcpTools       (cli.js: nk, lines ~283680-283840)
 *      Fetches tools from a connected MCP server and wraps each as a Claude tool
 *      with the `mcp__<server>__<tool>` naming convention.
 *
 *   3. callMcpTool         (cli.js: mO4, lines ~282766-282882)
 *      Low-level tool call executor with timeout and progress reporting.
 *
 *   4. callMcpToolWithRetry (cli.js: EAY, lines ~282642-282765)
 *      Wraps callMcpTool with URL elicitation handling and session recovery retry.
 *
 *   5. ensureConnectedClient (cli.js: cW6, lines ~282327-282336)
 *      Ensures a server connection is alive, reconnecting if needed.
 *
 *   6. Helper functions:
 *      - sanitizeServerName (cli.js: tO)      : Sanitize server name for tool naming
 *      - buildMcpToolName   (cli.js: uK8)     : Build `mcp__<server>__<tool>` name
 *      - buildMcpPrefix     (cli.js: Vh)       : Build `mcp__<server>__` prefix
 *      - isChromeServer     (cli.js: J96)      : Check if server is the chrome integration
 *      - buildConnectionKey (cli.js: VV8)      : Build cache key for server+config
 *      - getToolUseId       (cli.js: LAY)      : Extract tool_use_id from a message
 */

// =============================================================================
// Imports (references to SDK/MCP types; these would come from @anthropic-ai/sdk)
// =============================================================================

/*
  In the real codebase, these come from the MCP SDK:
    - Client (tX1): MCP client instance
    - StdioClientTransport (XN8): transport for stdio-based servers
    - SSEClientTransport (PM1): transport for Server-Sent Events
    - StreamableHTTPClientTransport (WM1): transport for HTTP streamable
    - WebSocketClientTransport (SM1): transport for WebSocket
    - McpError (Hq): MCP error class with code
    - ErrorCode (sq): error codes including UrlElicitationRequired
    - CallToolResultSchema (zu): schema for tool call results
    - ListToolsResultSchema (aE6): schema for tool listing
    - ListRootsRequestSchema (eB1): schema for roots request
    - ListToolsRequestSchema (oE6): schema for tool listing request
    - CallToolRequestSchema (A76): schema for tool call request
    - Server (nL6): MCP server instance
    - UserError (CL): user-facing error class
*/

// =============================================================================
// Constants
// =============================================================================

/** Name used to identify the Chrome in-process MCP server */
const CHROME_SERVER_SANITIZED_NAME = "claude-in-chrome";

/** Cache TTL for tool/resource/prompt lists (seconds) */
const CACHE_TTL_SECONDS = 20;

/** Default timeout for MCP tool calls (ms) */
const DEFAULT_TOOL_TIMEOUT_MS = 60000;

/** Tools from IDE servers that are allowed through the filter */
const ALLOWED_IDE_TOOLS = ["mcp__ide__executeCode", "mcp__ide__getDiagnostics"];

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Sanitize a server name for use in tool naming.
 * Replaces non-alphanumeric characters (except _ and -) with underscores.
 * For "claude.ai " prefixed names, collapses repeated underscores.
 *
 * Original: tO (cli.js line ~125593)
 *
 * @param {string} name - Raw server name
 * @returns {string} Sanitized name safe for tool identifiers
 *
 * @example
 *   sanitizeServerName("my-server") // => "my-server"
 *   sanitizeServerName("claude.ai My Server") // => "claude_ai_My_Server"
 */
function sanitizeServerName(name) {
  let sanitized = name.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (name.startsWith("claude.ai ")) {
    sanitized = sanitized.replace(/_+/g, "_").replace(/^_|_$/g, "");
  }
  return sanitized;
}

/**
 * Build the MCP tool name prefix: `mcp__<sanitizedServer>__`
 *
 * Original: Vh (cli.js line ~125606)
 *
 * @param {string} serverName
 * @returns {string}
 */
function buildMcpPrefix(serverName) {
  return `mcp__${sanitizeServerName(serverName)}__`;
}

/**
 * Build a fully qualified MCP tool name: `mcp__<server>__<tool>`
 *
 * Original: uK8 (cli.js line ~125609)
 *
 * @param {string} serverName - The MCP server name
 * @param {string} toolName - The tool name from the server
 * @returns {string} e.g., "mcp__my_server__read_file"
 */
function buildMcpToolName(serverName, toolName) {
  return `${buildMcpPrefix(serverName)}${sanitizeServerName(toolName)}`;
}

/**
 * Check if a server name corresponds to the Chrome in-process server.
 *
 * Original: J96 (cli.js line ~277708)
 *
 * @param {string} serverName
 * @returns {boolean}
 */
function isChromeServer(serverName) {
  return sanitizeServerName(serverName) === CHROME_SERVER_SANITIZED_NAME;
}

/**
 * Build a cache key for a server connection (name + serialized config).
 *
 * Original: VV8 (cli.js line ~282313)
 *
 * @param {string} serverName
 * @param {object} config
 * @returns {string}
 */
function buildConnectionKey(serverName, config) {
  return `${serverName}-${JSON.stringify(config)}`;
}

/**
 * Extract the tool_use_id from the first content block of a message,
 * if it is a tool_use block.
 *
 * Original: LAY (cli.js line ~282883)
 *
 * @param {object} turnContext - The turn context containing message.content
 * @returns {string | undefined} The tool_use_id, or undefined
 */
function getToolUseId(turnContext) {
  if (turnContext.message.content[0]?.type !== "tool_use") return undefined;
  return turnContext.message.content[0].id;
}

/**
 * Filter function: exclude IDE-specific tools unless they're in the allowlist.
 *
 * Original: NAY (cli.js line ~282310)
 *
 * @param {object} tool - Tool descriptor with a `name` property
 * @returns {boolean} true if the tool should be included
 */
function shouldIncludeTool(tool) {
  return !tool.name.startsWith("mcp__ide__") || ALLOWED_IDE_TOOLS.includes(tool.name);
}

// =============================================================================
// 1. MCP Server Connection Factory
// =============================================================================

/**
 * Connect to an MCP server and return a connection descriptor.
 *
 * This is a **cached** function (via `T8` / memoize with key = buildConnectionKey).
 * Multiple calls with the same server name + config return the same connection.
 *
 * Supported transport types:
 *   - **stdio**: Spawns a subprocess, communicates via stdin/stdout
 *   - **sse**: Server-Sent Events transport (legacy)
 *   - **sse-ide**: SSE transport for IDE integrations
 *   - **ws-ide**: WebSocket transport for IDE integrations
 *   - **ws**: Standard WebSocket transport with auth
 *   - **http**: Streamable HTTP transport (modern MCP protocol)
 *   - **claudeai-proxy**: HTTP transport through claude.ai's MCP proxy
 *   - **chrome in-process**: Special case for `claude-in-chrome` server,
 *     creates an in-process MCP server with linked transport pair
 *
 * The function also:
 *   - Sets up error/close handlers with reconnection logic
 *   - Handles session expiry detection (404 with session-not-found)
 *   - Tracks connection metrics via telemetry events
 *   - Handles authentication (OAuth tokens, session auth)
 *
 * Original: gR (cli.js lines ~283029-283679)
 *
 * @param {string} serverName - The human-readable server name
 * @param {object} serverConfig - Configuration object with type, url, command, args, env, etc.
 * @param {object} [connectionStats] - Optional stats about total servers being connected
 * @returns {Promise<{
 *   name: string,
 *   type: "connected" | "failed" | "needs-auth",
 *   client?: McpClient,
 *   capabilities?: object,
 *   serverInfo?: object,
 *   instructions?: string,
 *   config: object,
 *   cleanup?: () => Promise<void>,
 *   error?: string
 * }>}
 */
async function connectToMcpServer(serverName, serverConfig, connectionStats) {
  const startTime = Date.now();
  let inProcessServer; // only used for chrome in-process servers
  let transport;
  let sessionAuthToken;

  try {
    // --- Transport creation by type ---

    if (serverConfig.type === "sse") {
      // SSE (Server-Sent Events) transport
      const authProvider = new OAuthProvider(serverName, serverConfig);
      const customHeaders = await getCustomHeaders(serverName, serverConfig);
      const proxyOptions = getProxyOptions();

      const sseOptions = {
        authProvider,
        fetch: wrapFetch(getGlobalFetch()),
        requestInit: {
          headers: {
            "User-Agent": getUserAgent(),
            ...customHeaders,
          },
        },
      };

      // Custom fetch for SSE event source to include auth headers
      sseOptions.eventSourceInit = {
        fetch: async (url, init) => {
          const authHeaders = {};
          const tokens = await authProvider.tokens();
          if (tokens) authHeaders.Authorization = `Bearer ${tokens.access_token}`;
          const proxyOpts = getProxyOptions();
          return fetch(url, {
            ...init,
            ...proxyOpts,
            headers: {
              "User-Agent": getUserAgent(),
              ...authHeaders,
              ...init?.headers,
              ...customHeaders,
              Accept: "text/event-stream",
            },
          });
        },
      };

      transport = new SSEClientTransport(new URL(serverConfig.url), sseOptions);

    } else if (serverConfig.type === "sse-ide") {
      // SSE-IDE: simpler SSE for IDE integrations (no OAuth)
      const proxyOptions = getProxyOptions();
      const fetchOptions = proxyOptions.dispatcher
        ? {
            eventSourceInit: {
              fetch: async (url, init) => {
                return fetch(url, {
                  ...init,
                  ...proxyOptions,
                  headers: { "User-Agent": getUserAgent(), ...init?.headers },
                });
              },
            },
          }
        : {};
      transport = new SSEClientTransport(
        new URL(serverConfig.url),
        Object.keys(fetchOptions).length > 0 ? fetchOptions : undefined
      );

    } else if (serverConfig.type === "ws-ide") {
      // WebSocket IDE transport
      const tlsOptions = getTlsOptions();
      const headers = {
        "User-Agent": getUserAgent(),
        ...(serverConfig.authToken && {
          "X-Claude-Code-Ide-Authorization": serverConfig.authToken,
        }),
      };

      let websocket;
      if (typeof Bun !== "undefined") {
        websocket = new globalThis.WebSocket(serverConfig.url, {
          protocols: ["mcp"],
          headers,
          proxy: getProxyUrl(serverConfig.url),
          tls: tlsOptions || undefined,
        });
      } else {
        websocket = await createNodeWebSocket(serverConfig.url, {
          headers,
          agent: getHttpAgent(serverConfig.url),
          ...(tlsOptions || {}),
        });
      }
      transport = new WebSocketClientTransport(websocket);

    } else if (serverConfig.type === "ws") {
      // Standard WebSocket transport with optional auth
      const customHeaders = await getCustomHeaders(serverName, serverConfig);
      const tlsOptions = getTlsOptions();
      const headers = {
        "User-Agent": getUserAgent(),
        ...(sessionAuthToken && { Authorization: `Bearer ${sessionAuthToken}` }),
        ...customHeaders,
      };

      let websocket;
      if (typeof Bun !== "undefined") {
        websocket = new globalThis.WebSocket(serverConfig.url, {
          protocols: ["mcp"],
          headers,
          proxy: getProxyUrl(serverConfig.url),
          tls: tlsOptions || undefined,
        });
      } else {
        websocket = await createNodeWebSocket(serverConfig.url, {
          headers,
          agent: getHttpAgent(serverConfig.url),
          ...(tlsOptions || {}),
        });
      }
      transport = new WebSocketClientTransport(websocket);

    } else if (serverConfig.type === "http") {
      // Streamable HTTP transport (modern MCP)
      const authProvider = new OAuthProvider(serverName, serverConfig);
      const customHeaders = await getCustomHeaders(serverName, serverConfig);
      const proxyOptions = getProxyOptions();

      const httpOptions = {
        authProvider,
        fetch: wrapFetch(getGlobalFetch()),
        requestInit: {
          ...proxyOptions,
          headers: {
            "User-Agent": getUserAgent(),
            ...(sessionAuthToken && { Authorization: `Bearer ${sessionAuthToken}` }),
            ...customHeaders,
          },
        },
      };

      transport = new StreamableHTTPClientTransport(new URL(serverConfig.url), httpOptions);

    } else if (serverConfig.type === "sdk") {
      // SDK servers are handled elsewhere
      throw Error("SDK servers should be handled in print.ts");

    } else if (serverConfig.type === "claudeai-proxy") {
      // claude.ai MCP proxy transport
      const oauthToken = getClaudeAiOAuthToken();
      if (!oauthToken) throw Error("No claude.ai OAuth token found");

      const apiConfig = getApiConfig();
      const proxyUrl = `${apiConfig.MCP_PROXY_URL}${apiConfig.MCP_PROXY_PATH.replace("{server_id}", serverConfig.id)}`;

      // Custom fetch that injects the OAuth token
      const authenticatedFetch = async (url, init) => {
        await refreshOAuthToken();
        const token = getClaudeAiOAuthToken();
        if (!token) throw Error("No claude.ai OAuth token available");
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${token.accessToken}`);
        return globalThis.fetch(url, { ...init, headers });
      };

      const proxyOptions = getProxyOptions();
      const httpOptions = {
        fetch: wrapFetch(authenticatedFetch),
        requestInit: {
          ...proxyOptions,
          headers: {
            "User-Agent": getUserAgent(),
            "X-Mcp-Client-Session-Id": getSessionId(),
          },
        },
      };

      transport = new StreamableHTTPClientTransport(new URL(proxyUrl), httpOptions);

    } else if ((serverConfig.type === "stdio" || !serverConfig.type) && isChromeServer(serverName)) {
      // Chrome in-process server: create linked transport pair
      const { createChromeContext } = await import("./chrome-context.js");
      const { createClaudeForChromeMcpServer } = await import("../bridge/chrome-mcp-server.js");
      const { createLinkedTransportPair } = await import("./linked-transport.js");

      const chromeContext = createChromeContext(serverConfig.env);
      inProcessServer = createClaudeForChromeMcpServer(chromeContext);

      const [clientTransport, serverTransport] = createLinkedTransportPair();
      await inProcessServer.connect(serverTransport);
      transport = clientTransport;

    } else if (serverConfig.type === "stdio" || !serverConfig.type) {
      // Standard stdio transport: spawn subprocess
      const command = process.env.CLAUDE_CODE_SHELL_PREFIX || serverConfig.command;
      const args = process.env.CLAUDE_CODE_SHELL_PREFIX
        ? [[serverConfig.command, ...serverConfig.args].join(" ")]
        : serverConfig.args;

      transport = new StdioClientTransport({
        command,
        args,
        env: { ...process.env, ...serverConfig.env },
        stderr: "pipe",
      });

    } else {
      throw Error(
        `Unsupported server type: ${serverConfig.type}. claude.ai MCP servers are enabled by default (GrowthBook-gated). To opt out, set ENABLE_CLAUDEAI_MCP_SERVERS=false.`
      );
    }

    // --- Set up stderr capture for stdio transports ---
    let stderrHandler;
    let stderrOutput = "";
    if (serverConfig.type === "stdio" || !serverConfig.type) {
      const stdioTransport = transport;
      if (stdioTransport.stderr) {
        stderrHandler = (chunk) => {
          if (stderrOutput.length < 67108864) { // 64 MB max
            try {
              stderrOutput += chunk.toString();
            } catch {}
          }
        };
        stdioTransport.stderr.on("data", stderrHandler);
      }
    }

    // --- Create MCP client ---
    const supportsElicitation = hasElicitationSupport();
    const mcpClient = new McpClient(
      {
        name: "claude-code",
        version: "2.1.63",
      },
      {
        capabilities: {
          roots: {},
          ...(supportsElicitation ? { elicitation: { form: {}, url: {} } } : {}),
        },
      }
    );

    // Handle ListRoots requests from the server
    mcpClient.setRequestHandler(ListRootsRequestSchema, async () => {
      return { roots: [{ uri: `file://${getCurrentWorkingDirectory()}` }] };
    });

    // --- Connect with timeout ---
    const connectionTimeoutMs = getConnectionTimeoutMs();

    const connectionPromise = mcpClient.connect(transport);
    const timeoutPromise = new Promise((_, reject) => {
      const timer = setTimeout(() => {
        const elapsed = Date.now() - startTime;
        if (inProcessServer) inProcessServer.close().catch(() => {});
        transport.close().catch(() => {});
        reject(
          new UserError(
            `MCP server "${serverName}" connection timed out after ${connectionTimeoutMs}ms`,
            "MCP connection timeout"
          )
        );
      }, connectionTimeoutMs);

      connectionPromise.then(
        () => clearTimeout(timer),
        () => clearTimeout(timer)
      );
    });

    try {
      await Promise.race([connectionPromise, timeoutPromise]);
      if (stderrOutput) {
        logServerWarning(serverName, `Server stderr: ${stderrOutput}`);
        stderrOutput = "";
      }
      const elapsedMs = Date.now() - startTime;
      logServerDebug(serverName, `Successfully connected to ${serverConfig.type} server in ${elapsedMs}ms`);
    } catch (connectionError) {
      const elapsedMs = Date.now() - startTime;

      // Handle auth-required responses
      if (
        (serverConfig.type === "sse" || serverConfig.type === "http") &&
        connectionError instanceof AuthRequiredError
      ) {
        return { name: serverName, type: "needs-auth", config: serverConfig };
      }

      if (
        serverConfig.type === "claudeai-proxy" &&
        connectionError instanceof Error &&
        connectionError.code === 401
      ) {
        return { name: serverName, type: "needs-auth", config: serverConfig };
      }

      if (inProcessServer) inProcessServer.close().catch(() => {});
      transport.close().catch(() => {});
      if (stderrOutput) logServerWarning(serverName, `Server stderr: ${stderrOutput}`);
      throw connectionError;
    }

    // --- Post-connection setup ---
    const capabilities = mcpClient.getServerCapabilities();
    const serverInfo = mcpClient.getServerVersion();
    const instructions = mcpClient.getInstructions();

    // Set up elicitation handler during init
    if (supportsElicitation) {
      mcpClient.setRequestHandler(ElicitationRequestSchema, async (request) => {
        return { action: "cancel" };
      });
    }

    // --- Connection health monitoring ---
    const connectedAt = Date.now();
    let hadErrors = false;
    const originalOnError = mcpClient.onerror;
    const originalOnClose = mcpClient.onclose;
    let consecutiveTerminalErrors = 0;
    const maxConsecutiveErrors = 3;

    /**
     * Check if an error message indicates a terminal/transient network issue.
     * @param {string} msg
     * @returns {boolean}
     */
    const isTerminalNetworkError = (msg) => {
      return (
        msg.includes("ECONNRESET") ||
        msg.includes("ETIMEDOUT") ||
        msg.includes("EPIPE") ||
        msg.includes("EHOSTUNREACH") ||
        msg.includes("ECONNREFUSED") ||
        msg.includes("Body Timeout Error") ||
        msg.includes("terminated")
      );
    };

    // Error handler: log diagnostics and trigger reconnection if needed
    mcpClient.onerror = (error) => {
      const uptimeMs = Date.now() - connectedAt;
      hadErrors = true;
      const transportType = serverConfig.type || "stdio";

      logServerDebug(
        serverName,
        `${transportType.toUpperCase()} connection dropped after ${Math.floor(uptimeMs / 1000)}s uptime`
      );

      // Log specific error diagnostics
      if (error.message) {
        if (error.message.includes("ECONNRESET")) {
          logServerDebug(serverName, "Connection reset - server may have crashed or restarted");
        } else if (error.message.includes("ETIMEDOUT")) {
          logServerDebug(serverName, "Connection timeout - network issue or server unresponsive");
        } else if (error.message.includes("ECONNREFUSED")) {
          logServerDebug(serverName, "Connection refused - server may be down");
        } else if (error.message.includes("EPIPE")) {
          logServerDebug(serverName, "Broken pipe - server closed connection unexpectedly");
        } else if (error.message.includes("EHOSTUNREACH")) {
          logServerDebug(serverName, "Host unreachable - network connectivity issue");
        } else if (error.message.includes("ESRCH")) {
          logServerDebug(serverName, "Process not found - stdio server process terminated");
        } else if (error.message.includes("spawn")) {
          logServerDebug(serverName, "Failed to spawn process - check command and permissions");
        } else {
          logServerDebug(serverName, `Connection error: ${error.message}`);
        }
      }

      // Session expiry detection for HTTP/claudeai-proxy
      if ((transportType === "http" || transportType === "claudeai-proxy") && isSessionExpiredError(error)) {
        logServerDebug(
          serverName,
          "MCP session expired (server returned 404 with session-not-found), triggering reconnection"
        );
        mcpClient.onclose?.();
        if (originalOnError) originalOnError(error);
        return;
      }

      // Consecutive terminal errors -> trigger reconnection
      if (transportType === "sse" || transportType === "http" || transportType === "claudeai-proxy") {
        if (isTerminalNetworkError(error.message)) {
          consecutiveTerminalErrors++;
          if (consecutiveTerminalErrors >= maxConsecutiveErrors) {
            logServerDebug(
              serverName,
              "Max consecutive errors reached, triggering reconnection via onclose"
            );
            consecutiveTerminalErrors = 0;
            mcpClient.onclose?.();
          }
        } else {
          consecutiveTerminalErrors = 0;
        }
      }

      if (originalOnError) originalOnError(error);
    };

    // Close handler: clear caches so next access triggers reconnection
    mcpClient.onclose = () => {
      const uptimeMs = Date.now() - connectedAt;
      const transportType = serverConfig.type ?? "unknown";

      logServerDebug(
        serverName,
        `${transportType.toUpperCase()} connection closed after ${Math.floor(uptimeMs / 1000)}s (${hadErrors ? "with errors" : "cleanly"})`
      );

      const cacheKey = buildConnectionKey(serverName, serverConfig);

      // Clear all caches to force re-fetch on next access
      fetchMcpTools.cache.delete(serverName);
      fetchMcpResources.cache.delete(serverName);
      fetchMcpPrompts.cache.delete(serverName);
      connectToMcpServer.cache.delete(cacheKey);

      logServerDebug(serverName, "Cleared connection cache for reconnection");
      if (originalOnClose) originalOnClose();
    };

    // --- Build cleanup function ---
    const cleanupConnection = async () => {
      if (inProcessServer) {
        try { await inProcessServer.close(); } catch (e) { logServerDebug(serverName, `Error closing in-process server: ${e}`); }
        try { await mcpClient.close(); } catch (e) { logServerDebug(serverName, `Error closing client: ${e}`); }
        return;
      }

      // Remove stderr handler
      if (stderrHandler && (serverConfig.type === "stdio" || !serverConfig.type)) {
        transport.stderr?.off("data", stderrHandler);
      }

      // For stdio: graceful shutdown with SIGINT -> SIGTERM -> SIGKILL
      if (serverConfig.type === "stdio") {
        try {
          const pid = transport.pid;
          if (pid) {
            logServerDebug(serverName, "Sending SIGINT to MCP server process");
            try {
              process.kill(pid, "SIGINT");
            } catch (e) {
              logServerDebug(serverName, `Error sending SIGINT: ${e}`);
              return;
            }

            // Wait for process to exit with escalating signals
            await new Promise(async (resolve) => {
              let resolved = false;

              // Poll for process exit
              const pollInterval = setInterval(() => {
                try {
                  process.kill(pid, 0); // check if alive
                } catch {
                  if (!resolved) {
                    resolved = true;
                    clearInterval(pollInterval);
                    clearTimeout(hardTimeout);
                    logServerDebug(serverName, "MCP server process exited cleanly");
                    resolve();
                  }
                }
              }, 50);

              // Hard timeout
              const hardTimeout = setTimeout(() => {
                if (!resolved) {
                  resolved = true;
                  clearInterval(pollInterval);
                  logServerDebug(serverName, "Cleanup timeout reached, stopping process monitoring");
                  resolve();
                }
              }, 600);

              // Escalate: SIGTERM after 100ms
              try {
                await new Promise((r) => setTimeout(r, 100));
                if (!resolved) {
                  try {
                    process.kill(pid, 0); // still alive?
                    logServerDebug(serverName, "SIGINT failed, sending SIGTERM to MCP server process");
                    process.kill(pid, "SIGTERM");
                  } catch {
                    // already dead
                    resolved = true;
                    clearInterval(pollInterval);
                    clearTimeout(hardTimeout);
                    resolve();
                    return;
                  }

                  // Escalate: SIGKILL after another 400ms
                  await new Promise((r) => setTimeout(r, 400));
                  if (!resolved) {
                    try {
                      process.kill(pid, 0);
                      logServerDebug(serverName, "SIGTERM failed, sending SIGKILL to MCP server process");
                      process.kill(pid, "SIGKILL");
                    } catch {
                      resolved = true;
                      clearInterval(pollInterval);
                      clearTimeout(hardTimeout);
                      resolve();
                    }
                  }
                }
              } catch {
                if (!resolved) {
                  resolved = true;
                  clearInterval(pollInterval);
                  clearTimeout(hardTimeout);
                  resolve();
                }
              }
            });
          }
        } catch (e) {
          logServerDebug(serverName, `Error terminating process: ${e}`);
        }
      }

      try {
        await mcpClient.close();
      } catch (e) {
        logServerDebug(serverName, `Error closing client: ${e}`);
      }
    };

    // Register cleanup for process exit
    const removeExitHandler = registerExitHandler(cleanupConnection);

    const fullCleanup = async () => {
      removeExitHandler?.();
      await cleanupConnection();
    };

    const totalElapsedMs = Date.now() - startTime;

    trackEvent("tengu_mcp_server_connection_succeeded", {
      connectionDurationMs: totalElapsedMs,
      transportType: serverConfig.type ?? "stdio",
      totalServers: connectionStats?.totalServers,
      stdioCount: connectionStats?.stdioCount,
      sseCount: connectionStats?.sseCount,
      httpCount: connectionStats?.httpCount,
      sseIdeCount: connectionStats?.sseIdeCount,
      wsIdeCount: connectionStats?.wsIdeCount,
    });

    return {
      name: serverName,
      client: mcpClient,
      type: "connected",
      capabilities: capabilities ?? {},
      serverInfo,
      instructions,
      config: serverConfig,
      cleanup: fullCleanup,
    };

  } catch (error) {
    const elapsedMs = Date.now() - startTime;

    trackEvent("tengu_mcp_server_connection_failed", {
      connectionDurationMs: elapsedMs,
      transportType: serverConfig.type ?? "stdio",
    });

    logServerDebug(
      serverName,
      `Connection failed after ${elapsedMs}ms: ${error instanceof Error ? error.message : String(error)}`
    );
    logServerWarning(
      serverName,
      `Connection failed: ${error instanceof Error ? error.message : String(error)}`
    );

    if (inProcessServer) inProcessServer.close().catch(() => {});

    return {
      name: serverName,
      type: "failed",
      config: serverConfig,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// Mark as cached (in the original, wrapped with T8/memoize using buildConnectionKey)
connectToMcpServer.cache = new Map();

// =============================================================================
// 2. MCP Tool Registration
// =============================================================================

/**
 * Fetch tools from a connected MCP server and wrap them as Claude tool descriptors.
 *
 * Each tool gets:
 *   - Name: `mcp__<sanitizedServer>__<sanitizedTool>` (unless SDK with NO_PREFIX env)
 *   - mcpInfo: { serverName, toolName } for reverse lookup
 *   - Annotations from the server (readOnlyHint, destructiveHint, openWorldHint)
 *   - Permission check that suggests adding an allow rule
 *   - call() method that invokes the tool via callMcpToolWithRetry
 *   - Progress reporting via onProgress callback
 *   - Automatic retry on session expiry (McpSessionExpiredError)
 *
 * Results are cached with a TTL.
 *
 * Original: nk (cli.js lines ~283680-283840)
 *
 * @param {object} connection - A connected MCP server descriptor
 * @returns {Promise<object[]>} Array of Claude tool descriptors
 */
async function fetchMcpTools(connection) {
  if (connection.type !== "connected") return [];

  try {
    if (!connection.capabilities?.tools) return [];

    // Request tool list from server
    const listResult = await connection.client.request(
      { method: "tools/list" },
      ListToolsResultSchema
    );

    const tools = deepFreeze(listResult.tools);

    // Check if this is an SDK server with NO_PREFIX env set
    const skipPrefix =
      connection.config.type === "sdk" &&
      isTruthy(process.env.CLAUDE_AGENT_SDK_MCP_NO_PREFIX);

    return tools
      .map((serverTool) => {
        const qualifiedName = buildMcpToolName(connection.name, serverTool.name);

        return {
          // Base tool descriptor (spread from a default template P$4)
          ...BASE_TOOL_DESCRIPTOR,

          /** The tool name exposed to Claude */
          name: skipPrefix ? serverTool.name : qualifiedName,

          /** Metadata for reverse lookup */
          mcpInfo: { serverName: connection.name, toolName: serverTool.name },

          /** Flag: this is an MCP tool */
          isMcp: true,

          /**
           * Get the tool's description.
           * @returns {Promise<string>}
           */
          async description() {
            return serverTool.description ?? "";
          },

          /**
           * Get the tool's prompt (same as description for MCP tools).
           * @returns {Promise<string>}
           */
          async prompt() {
            return serverTool.description ?? "";
          },

          /**
           * Whether this tool is safe for concurrent execution.
           * Based on the server's readOnlyHint annotation.
           * @returns {boolean}
           */
          isConcurrencySafe() {
            return serverTool.annotations?.readOnlyHint ?? false;
          },

          /**
           * Whether this tool is read-only (no side effects).
           * @returns {boolean}
           */
          isReadOnly() {
            return serverTool.annotations?.readOnlyHint ?? false;
          },

          /**
           * Whether this tool performs destructive operations.
           * @returns {boolean}
           */
          isDestructive() {
            return serverTool.annotations?.destructiveHint ?? false;
          },

          /**
           * Whether this tool accesses external/open-world resources.
           * @returns {boolean}
           */
          isOpenWorld() {
            return serverTool.annotations?.openWorldHint ?? false;
          },

          /** JSON Schema for the tool's input */
          inputJSONSchema: serverTool.inputSchema,

          /**
           * Check permissions for this tool.
           * Returns a passthrough behavior with a suggestion to add an allow rule.
           * @returns {Promise<object>}
           */
          async checkPermissions() {
            return {
              behavior: "passthrough",
              message: "MCPTool requires permission.",
              suggestions: [
                {
                  type: "addRules",
                  rules: [{ toolName: qualifiedName, ruleContent: undefined }],
                  behavior: "allow",
                  destination: "localSettings",
                },
              ],
            };
          },

          /**
           * Execute the tool.
           *
           * @param {object} args - Tool arguments
           * @param {object} toolContext - Context with abortController, setAppState, handleElicitation
           * @param {object} _options - Unused
           * @param {object} turnContext - Turn context for extracting tool_use_id
           * @param {Function} [onProgress] - Progress callback
           * @returns {Promise<{ data: object, mcpMeta?: object }>}
           */
          async call(args, toolContext, _options, turnContext, onProgress) {
            const toolUseId = getToolUseId(turnContext);
            const metaHeaders = toolUseId ? { "claudecode/toolUseId": toolUseId } : {};

            // Report start
            if (onProgress && toolUseId) {
              onProgress({
                toolUseID: toolUseId,
                data: {
                  type: "mcp_progress",
                  status: "started",
                  serverName: connection.name,
                  toolName: serverTool.name,
                },
              });
            }

            const callStartTime = Date.now();
            const MAX_RETRIES = 1;

            for (let attempt = 0; ; attempt++) {
              try {
                // Ensure we have a live connection (may reconnect)
                const activeConnection = await ensureConnectedClient(connection);

                const result = await callMcpToolWithRetry({
                  client: activeConnection,
                  clientConnection: connection,
                  tool: serverTool.name,
                  args,
                  meta: metaHeaders,
                  signal: toolContext.abortController.signal,
                  setAppState: toolContext.setAppState,
                  onProgress:
                    onProgress && toolUseId
                      ? (progressData) => {
                          onProgress({ toolUseID: toolUseId, data: progressData });
                        }
                      : undefined,
                  handleElicitation: toolContext.handleElicitation,
                });

                // Report completion
                if (onProgress && toolUseId) {
                  onProgress({
                    toolUseID: toolUseId,
                    data: {
                      type: "mcp_progress",
                      status: "completed",
                      serverName: connection.name,
                      toolName: serverTool.name,
                      elapsedTimeMs: Date.now() - callStartTime,
                    },
                  });
                }

                return {
                  data: result.content,
                  ...(result._meta || result.structuredContent
                    ? {
                        mcpMeta: {
                          ...(result._meta && { _meta: result._meta }),
                          ...(result.structuredContent && {
                            structuredContent: result.structuredContent,
                          }),
                        },
                      }
                    : {}),
                };
              } catch (error) {
                // Retry on session expiry
                if (error instanceof McpSessionExpiredError && attempt < MAX_RETRIES) {
                  logServerDebug(
                    connection.name,
                    `Retrying tool '${serverTool.name}' after session recovery`
                  );
                  continue;
                }

                // Report failure
                if (onProgress && toolUseId) {
                  onProgress({
                    toolUseID: toolUseId,
                    data: {
                      type: "mcp_progress",
                      status: "failed",
                      serverName: connection.name,
                      toolName: serverTool.name,
                      elapsedTimeMs: Date.now() - callStartTime,
                    },
                  });
                }

                // Normalize errors to UserError
                if (error instanceof Error && !(error instanceof UserError)) {
                  const errorType = error.constructor.name;
                  if (errorType === "Error") {
                    throw new UserError(error.message, error.message.slice(0, 200));
                  }
                  if (errorType === "McpError" && "code" in error && typeof error.code === "number") {
                    throw new UserError(error.message, `McpError ${error.code}`);
                  }
                }
                throw error;
              }
            }
          },

          /**
           * Human-readable name for display.
           * @returns {string}
           */
          userFacingName() {
            const displayName = serverTool.annotations?.title || serverTool.name;
            return `${connection.name} - ${displayName} (MCP)`;
          },

          // Add Chrome-specific overrides if this is the Chrome server
          ...(isChromeServer(connection.name) ? getChromeToolOverrides(serverTool.name) : {}),
        };
      })
      .filter(shouldIncludeTool);
  } catch (error) {
    logServerWarning(
      connection.name,
      `Failed to fetch tools: ${error instanceof Error ? error.message : String(error)}`
    );
    return [];
  }
}

// Mark as cached (in the original, wrapped with S0/cached with TTL)
fetchMcpTools.cache = new Map();

// =============================================================================
// 3. Low-Level Tool Call Executor
// =============================================================================

/**
 * Execute a single MCP tool call with timeout and progress reporting.
 *
 * Features:
 *   - Configurable timeout (from getToolTimeoutMs())
 *   - Periodic logging every 30s while tool is running
 *   - Progress callback forwarding
 *   - Error classification (auth errors, session expiry)
 *   - Elapsed time logging on completion
 *
 * Original: mO4 (cli.js lines ~282766-282882)
 *
 * @param {object} params
 * @param {object} params.client - Connected MCP client descriptor { client, name, config }
 * @param {string} params.tool - Tool name
 * @param {object} params.args - Tool arguments
 * @param {object} [params.meta] - Metadata headers (e.g., claudecode/toolUseId)
 * @param {AbortSignal} [params.signal] - Abort signal
 * @param {Function} [params.onProgress] - Progress callback
 * @returns {Promise<{ content: any, _meta?: object, structuredContent?: object }>}
 */
async function callMcpTool({
  client: { client: mcpClient, name: serverName, config: serverConfig },
  tool: toolName,
  args,
  meta,
  signal,
  onProgress,
}) {
  const startTime = Date.now();
  let periodicLogger;

  try {
    logServerDebug(serverName, `Calling MCP tool: ${toolName}`);

    // Log every 30 seconds while the tool is running
    periodicLogger = setInterval(() => {
      const elapsed = Date.now() - startTime;
      const formatted = `${Math.floor(elapsed / 1000)}s`;
      logServerDebug(serverName, `Tool '${toolName}' still running (${formatted} elapsed)`);
    }, 30000);

    const timeoutMs = getToolTimeoutMs();

    // Set up timeout race
    let timeoutTimer;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutTimer = setTimeout(() => {
        reject(
          new UserError(
            `MCP server "${serverName}" tool "${toolName}" timed out after ${Math.floor(timeoutMs / 1000)}s`,
            "MCP tool timeout"
          )
        );
      }, timeoutMs);
    });

    // Execute the tool call
    const result = await Promise.race([
      mcpClient.callTool(
        { name: toolName, arguments: args, _meta: meta },
        CallToolResultSchema,
        {
          signal,
          timeout: timeoutMs,
          onprogress: onProgress
            ? (progress) => {
                onProgress({
                  type: "mcp_progress",
                  status: "progress",
                  serverName,
                  toolName,
                  progress: progress.progress,
                  total: progress.total,
                  progressMessage: progress.message,
                });
              }
            : undefined,
        }
      ),
      timeoutPromise,
    ]).finally(() => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    });

    // Check for tool-level errors
    if ("isError" in result && result.isError) {
      let errorMessage = "Unknown error";
      if ("content" in result && Array.isArray(result.content) && result.content.length > 0) {
        const firstItem = result.content[0];
        if (firstItem && typeof firstItem === "object" && "text" in firstItem) {
          errorMessage = firstItem.text;
        }
      } else if ("error" in result) {
        errorMessage = String(result.error);
      }
      logServerWarning(serverName, errorMessage);
      throw new UserError(errorMessage, "MCP tool returned error");
    }

    // Log success with formatted duration
    const elapsed = Date.now() - startTime;
    const formattedDuration =
      elapsed < 1000
        ? `${elapsed}ms`
        : elapsed < 60000
          ? `${Math.floor(elapsed / 1000)}s`
          : `${Math.floor(elapsed / 60000)}m ${Math.floor((elapsed % 60000) / 1000)}s`;
    logServerDebug(serverName, `Tool '${toolName}' completed successfully in ${formattedDuration}`);

    return {
      content: await processToolContent(result, toolName, serverName),
      _meta: result._meta,
      structuredContent: result.structuredContent,
    };
  } catch (error) {
    if (periodicLogger !== undefined) clearInterval(periodicLogger);

    const elapsed = Date.now() - startTime;
    if (error instanceof Error && error.name !== "AbortError") {
      logServerDebug(serverName, `Tool '${toolName}' failed after ${Math.floor(elapsed / 1000)}s: ${error.message}`);
    }

    if (error instanceof Error) {
      // Check for auth errors (401 or AuthRequired)
      const errorCode = "code" in error ? error.code : undefined;
      if (errorCode === 401 || error instanceof AuthRequiredError) {
        throw new McpAuthError(
          serverName,
          `MCP server "${serverName}" requires re-authorization (token expired)`
        );
      }

      // Check for session expiry
      const isSessionExpired = isSessionExpiredError(error);
      const isConnectionClosed =
        "code" in error &&
        error.code === -32000 &&
        error.message.includes("Connection closed") &&
        (serverConfig.type === "http" || serverConfig.type === "claudeai-proxy");

      if (isSessionExpired || isConnectionClosed) {
        logServerDebug(
          serverName,
          `MCP session expired during tool call, clearing connection cache for re-initialization`
        );
        await clearConnectionCache(serverName, serverConfig);
        throw new McpSessionExpiredError(serverName);
      }
    }

    // Swallow AbortErrors, rethrow everything else
    if (!(error instanceof Error) || error.name !== "AbortError") throw error;
    return { content: undefined };
  } finally {
    if (periodicLogger !== undefined) clearInterval(periodicLogger);
  }
}

// =============================================================================
// 4. Tool Call with URL Elicitation Retry
// =============================================================================

/**
 * Wrapper around callMcpTool that handles URL elicitation errors.
 *
 * Some MCP tools return error code -32042 (UrlElicitationRequired) when they
 * need the user to visit a URL (e.g., for OAuth). This function:
 *
 *   1. Catches -32042 errors
 *   2. Extracts URL elicitation requests from the error data
 *   3. Presents them to the user (via hooks or UI)
 *   4. Retries the tool call up to 3 times
 *
 * Original: EAY (cli.js lines ~282642-282765)
 *
 * @param {object} params - Same as callMcpTool, plus:
 * @param {object} params.clientConnection - The connection descriptor
 * @param {Function} [params.callToolFn=callMcpTool] - The underlying call function
 * @param {Function} [params.handleElicitation] - UI handler for URL elicitations
 * @returns {Promise<{ content: any, _meta?: object, structuredContent?: object }>}
 */
async function callMcpToolWithRetry({
  client,
  clientConnection,
  tool: toolName,
  args,
  meta,
  signal,
  setAppState,
  onProgress,
  callToolFn = callMcpTool,
  handleElicitation,
}) {
  const MAX_ELICITATION_RETRIES = 3;

  for (let attempt = 0; ; attempt++) {
    try {
      return await callToolFn({
        client,
        tool: toolName,
        args,
        meta,
        signal,
        onProgress,
      });
    } catch (error) {
      // Only handle UrlElicitationRequired errors
      if (!(error instanceof McpError) || error.code !== ErrorCode.UrlElicitationRequired) {
        throw error;
      }

      if (attempt >= MAX_ELICITATION_RETRIES) throw error;
      if (!hasElicitationSupport()) throw error;

      // Extract URL elicitation requests from the error data
      const errorData = error.data;
      const elicitations = (
        errorData != null &&
        typeof errorData === "object" &&
        "elicitations" in errorData &&
        Array.isArray(errorData.elicitations)
          ? errorData.elicitations
          : []
      ).filter((item) => {
        if (item == null || typeof item !== "object") return false;
        return (
          item.mode === "url" &&
          typeof item.url === "string" &&
          typeof item.elicitationId === "string" &&
          typeof item.message === "string"
        );
      });

      const connectionName = clientConnection.type === "connected" ? clientConnection.name : "unknown";

      if (elicitations.length === 0) {
        logServerDebug(
          connectionName,
          `Tool '${toolName}' returned -32042 but no valid elicitations in error data`
        );
        throw error;
      }

      logServerDebug(
        connectionName,
        `Tool '${toolName}' requires URL elicitation (error -32042, attempt ${attempt + 1}), processing ${elicitations.length} elicitation(s)`
      );

      // Process each elicitation
      for (const elicitation of elicitations) {
        const { elicitationId } = elicitation;

        // Try hook-based handling first
        const hookResult = await tryElicitationHook(connectionName, elicitation, signal);
        if (hookResult) {
          logServerDebug(connectionName, `URL elicitation ${elicitationId} resolved by hook`);
          if (hookResult.action !== "accept") {
            return {
              content: `URL elicitation was ${hookResult.action === "decline" ? "declined" : hookResult.action + "ed"} by a hook. The tool "${toolName}" could not complete because it requires the user to open a URL.`,
            };
          }
          continue;
        }

        // Fall through to UI-based handling
        let userResponse;
        if (handleElicitation) {
          userResponse = await handleElicitation(connectionName, elicitation, signal);
        } else {
          // Default UI: show a waiting state with retry/cancel
          const waitingOptions = { actionLabel: "Retry now", showCancel: true };
          userResponse = await new Promise((resolve) => {
            const onAbort = () => resolve({ action: "cancel" });
            if (signal.aborted) { onAbort(); return; }
            signal.addEventListener("abort", onAbort);
            setAppState((state) => ({
              ...state,
              elicitation: {
                queue: [
                  ...state.elicitation.queue,
                  {
                    serverName: connectionName,
                    requestId: `error-elicit-${elicitationId}`,
                    params: elicitation,
                    signal,
                    waitingState: waitingOptions,
                    respond: (response) => {
                      if (response.action === "accept") return; // keep waiting
                      signal.removeEventListener("abort", onAbort);
                      resolve(response);
                    },
                    onWaitingDismiss: (action) => {
                      signal.removeEventListener("abort", onAbort);
                      if (action === "retry") resolve({ action: "accept" });
                      else resolve({ action: "cancel" });
                    },
                  },
                ],
              },
            }));
          });
        }

        // Process the user's response through post-elicitation hook
        await processElicitationResponse(connectionName, userResponse, signal, "url", elicitationId);
      }
    }
  }
}

// =============================================================================
// 5. Ensure Connected Client
// =============================================================================

/**
 * Ensure a server connection is alive, reconnecting if needed.
 *
 * For SDK servers, returns the connection as-is (they handle reconnection internally).
 * For other servers, calls connectToMcpServer which is cached -- if the cached
 * connection is still alive, it's returned immediately.
 *
 * Original: cW6 (cli.js lines ~282327-282336)
 *
 * @param {object} connection - The existing connection descriptor
 * @returns {Promise<object>} A connected connection descriptor
 * @throws {UserError} if the server is not connected
 */
async function ensureConnectedClient(connection) {
  if (connection.config.type === "sdk") return connection;

  const freshConnection = await connectToMcpServer(connection.name, connection.config);
  if (freshConnection.type !== "connected") {
    throw new UserError(
      `MCP server "${connection.name}" is not connected`,
      "MCP server not connected"
    );
  }
  return freshConnection;
}

// =============================================================================
// Placeholder references (these exist elsewhere in the codebase)
// =============================================================================

/*
  The following functions/classes are referenced but defined in other modules:

  -- SDK/Protocol types --
  McpClient (tX1): MCP client from @modelcontextprotocol/sdk
  StdioClientTransport (XN8): stdio transport
  SSEClientTransport (PM1): SSE transport
  StreamableHTTPClientTransport (WM1): HTTP transport
  WebSocketClientTransport (SM1): WebSocket transport
  McpError (Hq): MCP protocol error
  ErrorCode (sq): { UrlElicitationRequired: -32042 }
  CallToolResultSchema (zu), ListToolsResultSchema (aE6), etc.

  -- Error classes --
  UserError (CL): User-facing error with display message
  McpAuthError (aM1): Auth required error
  McpSessionExpiredError (kV8): Session expired error
  AuthRequiredError (xM): HTTP auth required

  -- Utility functions --
  logServerDebug ($8): Debug logging for a server
  logServerWarning (mY): Warning logging for a server
  trackEvent (n): Telemetry event tracking
  getUserAgent (Qs): Build User-Agent string
  getProxyOptions (Hq6): HTTP proxy config
  getProxyUrl (VU): Get proxy URL for a given target
  getHttpAgent (NU): Get HTTP agent with proxy support
  getTlsOptions (_a1): TLS certificate options
  getConnectionTimeoutMs (rM1): Connection timeout
  getToolTimeoutMs (HAY): Tool call timeout
  getSessionId (d1): Session UUID
  getCurrentWorkingDirectory (HA): Current CWD
  getApiConfig (r7): API configuration
  getClaudeAiOAuthToken (z4): OAuth token for claude.ai
  refreshOAuthToken (HO): Refresh expired OAuth token
  wrapFetch (NV8): Wrap fetch with middleware
  getGlobalFetch (H96): Get the global fetch function
  deepFreeze (he): Deep freeze an object
  isTruthy (X1): Check if env var is truthy
  registerExitHandler (Xq): Register process exit handler
  hasElicitationSupport (hc): Check if elicitation is supported
  isSessionExpiredError (hO4): Check for session-not-found 404
  getCustomHeaders (nM1): Get custom headers for a server
  clearConnectionCache (ik): Clear all caches for a connection
  createNodeWebSocket (RO4): Create WebSocket in Node.js
  processToolContent (kAY): Process and normalize tool response content
  tryElicitationHook (zp6): Try hook-based elicitation handling
  processElicitationResponse (wp6): Post-process elicitation response
  getChromeToolOverrides (kO4): Chrome-specific tool overrides
  OAuthProvider (M96): OAuth provider for MCP servers

  -- Templates --
  BASE_TOOL_DESCRIPTOR (P$4): Default tool descriptor template
  ListRootsRequestSchema (eB1), ElicitationRequestSchema (_Q), etc.
*/

// =============================================================================
// Exports
// =============================================================================

export {
  // Connection factory
  connectToMcpServer,

  // Tool registration
  fetchMcpTools,

  // Tool execution
  callMcpTool,
  callMcpToolWithRetry,

  // Client management
  ensureConnectedClient,

  // Helpers
  sanitizeServerName,
  buildMcpPrefix,
  buildMcpToolName,
  isChromeServer,
  buildConnectionKey,
  getToolUseId,
  shouldIncludeTool,

  // Constants
  CHROME_SERVER_SANITIZED_NAME,
  CACHE_TTL_SECONDS,
  DEFAULT_TOOL_TIMEOUT_MS,
  ALLOWED_IDE_TOOLS,
};
