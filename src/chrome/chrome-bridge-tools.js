/**
 * Chrome Bridge Tool Definitions and Schemas
 *
 * Deobfuscated from cli.js — the complete set of MCP tool definitions
 * that the Claude-in-Chrome extension exposes through the bridge.
 *
 * Original obfuscated names:
 *   jQ           -> BROWSER_TOOLS (the tool definitions array)
 *   uR           -> CHROME_SERVER_NAME ("claude-in-chrome")
 *   j61          -> createClaudeForChromeMcpServer
 *   $3A          -> executeToolCall (top-level tool dispatch)
 *   C7K          -> executeToolOnBridge (send tool to bridge, format result)
 *   S7K          -> handleSetPermissionMode
 *   h7K          -> handleSwitchBrowser
 *   I7K          -> isReauthenticationError
 *   Kp1          -> makeDisconnectedResult
 *   kO4          -> createToolRenderer (UI rendering for tool results)
 *   wAY          -> renderToolResult (short summary per tool)
 *   YAY          -> renderToolUseMessage
 *   zAY          -> renderToolUseTag (tab link)
 *   _AY          -> isValidToolResult
 *
 * @module chrome-bridge-tools
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The canonical MCP server name used to register the Chrome bridge */
const CHROME_SERVER_NAME = "claude-in-chrome";

/** Maximum number of tool-use IDs cached for dedup */
const MAX_CACHED_TOOL_IDS = 200;

/** Deep link prefix for tab viewing in the Chrome extension UI */
const TAB_DEEP_LINK_PREFIX = "https://clau.de/chrome/tab/";

// ---------------------------------------------------------------------------
// Tool Definitions Array (BROWSER_TOOLS / jQ)
// ---------------------------------------------------------------------------

/**
 * Complete list of MCP tool definitions exposed by the Chrome extension bridge.
 * Each tool has a name, description, and JSON Schema for its input.
 *
 * These are served verbatim when the MCP client calls tools/list.
 * The `switch_browser` tool is filtered out when there is no bridge config
 * (i.e. local socket-only mode).
 *
 * @type {Array<{name: string, description: string, inputSchema: object}>}
 */
const BROWSER_TOOLS = [
  // -------------------------------------------------------------------------
  // 1. javascript_tool — execute JS in page context
  // -------------------------------------------------------------------------
  {
    name: "javascript_tool",
    description:
      "Execute JavaScript code in the context of the current page. The code runs in the page's context and can interact with the DOM, window object, and page variables. Returns the result of the last expression or any thrown errors. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          description: "Must be set to 'javascript_exec'",
        },
        text: {
          type: "string",
          description:
            "The JavaScript code to execute. The code will be evaluated in the page context. The result of the last expression will be returned automatically. Do NOT use 'return' statements - just write the expression you want to evaluate (e.g., 'window.myData.value' not 'return window.myData.value'). You can access and modify the DOM, call page functions, and interact with page variables.",
        },
        tabId: {
          type: "number",
          description:
            "Tab ID to execute the code in. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID.",
        },
      },
      required: ["action", "text", "tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 2. read_page — accessibility tree snapshot
  // -------------------------------------------------------------------------
  {
    name: "read_page",
    description:
      "Get an accessibility tree representation of elements on the page. By default returns all elements including non-visible ones. Output is limited to 50000 characters by default. If the output exceeds this limit, you will receive an error asking you to specify a smaller depth or focus on a specific element using ref_id. Optionally filter for only interactive elements. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    inputSchema: {
      type: "object",
      properties: {
        filter: {
          type: "string",
          enum: ["interactive", "all"],
          description:
            'Filter elements: "interactive" for buttons/links/inputs only, "all" for all elements including non-visible ones (default: all elements)',
        },
        tabId: {
          type: "number",
          description:
            "Tab ID to read from. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID.",
        },
        depth: {
          type: "number",
          description:
            "Maximum depth of the tree to traverse (default: 15). Use a smaller depth if output is too large.",
        },
        ref_id: {
          type: "string",
          description:
            "Reference ID of a parent element to read. Will return the specified element and all its children. Use this to focus on a specific part of the page when output is too large.",
        },
        max_chars: {
          type: "number",
          description:
            "Maximum characters for output (default: 50000). Set to a higher value if your client can handle large outputs.",
        },
      },
      required: ["tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 3. find — natural language element search
  // -------------------------------------------------------------------------
  {
    name: "find",
    description:
      'Find elements on the page using natural language. Can search for elements by their purpose (e.g., "search bar", "login button") or by text content (e.g., "organic mango product"). Returns up to 20 matching elements with references that can be used with other tools. If more than 20 matches exist, you\'ll be notified to use a more specific query. If you don\'t have a valid tab ID, use tabs_context_mcp first to get available tabs.',
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            'Natural language description of what to find (e.g., "search bar", "add to cart button", "product title containing organic")',
        },
        tabId: {
          type: "number",
          description:
            "Tab ID to search in. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID.",
        },
      },
      required: ["query", "tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 4. form_input — set form element values
  // -------------------------------------------------------------------------
  {
    name: "form_input",
    description:
      "Set values in form elements using element reference ID from the read_page tool. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    inputSchema: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description:
            'Element reference ID from the read_page tool (e.g., "ref_1", "ref_2")',
        },
        value: {
          type: ["string", "boolean", "number"],
          description:
            "The value to set. For checkboxes use boolean, for selects use option value or text, for other inputs use appropriate string/number",
        },
        tabId: {
          type: "number",
          description:
            "Tab ID to set form value in. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID.",
        },
      },
      required: ["ref", "value", "tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 5. computer — mouse, keyboard, screenshots
  // -------------------------------------------------------------------------
  {
    name: "computer",
    description: `Use a mouse and keyboard to interact with a web browser, and take screenshots. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.
* Whenever you intend to click on an element like an icon, you should consult a screenshot to determine the coordinates of the element before moving the cursor.
* If you tried clicking on a program or link but it failed to load, even after waiting, try adjusting your click location so that the tip of the cursor visually falls on the element that you want to click.
* Make sure to click any buttons, links, icons, etc with the cursor tip in the center of the element. Don't click boxes on their edges unless asked.`,
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "left_click",
            "right_click",
            "type",
            "screenshot",
            "wait",
            "scroll",
            "key",
            "left_click_drag",
            "double_click",
            "triple_click",
            "zoom",
            "scroll_to",
            "hover",
          ],
          description:
            "The action to perform:\n" +
            "* `left_click`: Click the left mouse button at the specified coordinates.\n" +
            "* `right_click`: Click the right mouse button at the specified coordinates to open context menus.\n" +
            "* `double_click`: Double-click the left mouse button at the specified coordinates.\n" +
            "* `triple_click`: Triple-click the left mouse button at the specified coordinates.\n" +
            "* `type`: Type a string of text.\n" +
            "* `screenshot`: Take a screenshot of the screen.\n" +
            "* `wait`: Wait for a specified number of seconds.\n" +
            "* `scroll`: Scroll up, down, left, or right at the specified coordinates.\n" +
            "* `key`: Press a specific keyboard key.\n" +
            "* `left_click_drag`: Drag from start_coordinate to coordinate.\n" +
            "* `zoom`: Take a screenshot of a specific region for closer inspection.\n" +
            "* `scroll_to`: Scroll an element into view using its element reference ID from read_page or find tools.\n" +
            "* `hover`: Move the mouse cursor to the specified coordinates or element without clicking. Useful for revealing tooltips, dropdown menus, or triggering hover states.",
        },
        coordinate: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
          description:
            "(x, y): The x (pixels from the left edge) and y (pixels from the top edge) coordinates. Required for `left_click`, `right_click`, `double_click`, `triple_click`, and `scroll`. For `left_click_drag`, this is the end position.",
        },
        text: {
          type: "string",
          description:
            'The text to type (for `type` action) or the key(s) to press (for `key` action). For `key` action: Provide space-separated keys (e.g., "Backspace Backspace Delete"). Supports keyboard shortcuts using the platform\'s modifier key (use "cmd" on Mac, "ctrl" on Windows/Linux, e.g., "cmd+a" or "ctrl+a" for select all).',
        },
        duration: {
          type: "number",
          minimum: 0,
          maximum: 30,
          description:
            "The number of seconds to wait. Required for `wait`. Maximum 30 seconds.",
        },
        scroll_direction: {
          type: "string",
          enum: ["up", "down", "left", "right"],
          description: "The direction to scroll. Required for `scroll`.",
        },
        scroll_amount: {
          type: "number",
          minimum: 1,
          maximum: 10,
          description:
            "The number of scroll wheel ticks. Optional for `scroll`, defaults to 3.",
        },
        start_coordinate: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
          description:
            "(x, y): The starting coordinates for `left_click_drag`.",
        },
        region: {
          type: "array",
          items: { type: "number" },
          minItems: 4,
          maxItems: 4,
          description:
            "(x0, y0, x1, y1): The rectangular region to capture for `zoom`. Coordinates define a rectangle from top-left (x0, y0) to bottom-right (x1, y1) in pixels from the viewport origin. Required for `zoom` action. Useful for inspecting small UI elements like icons, buttons, or text.",
        },
        repeat: {
          type: "number",
          minimum: 1,
          maximum: 100,
          description:
            "Number of times to repeat the key sequence. Only applicable for `key` action. Must be a positive integer between 1 and 100. Default is 1. Useful for navigation tasks like pressing arrow keys multiple times.",
        },
        ref: {
          type: "string",
          description:
            'Element reference ID from read_page or find tools (e.g., "ref_1", "ref_2"). Required for `scroll_to` action. Can be used as alternative to `coordinate` for click actions.',
        },
        modifiers: {
          type: "string",
          description:
            'Modifier keys for click actions. Supports: "ctrl", "shift", "alt", "cmd" (or "meta"), "win" (or "windows"). Can be combined with "+" (e.g., "ctrl+shift", "cmd+alt"). Optional.',
        },
        tabId: {
          type: "number",
          description:
            "Tab ID to execute the action on. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID.",
        },
      },
      required: ["action", "tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 6. navigate — URL navigation + history
  // -------------------------------------------------------------------------
  {
    name: "navigate",
    description:
      "Navigate to a URL, or go forward/back in browser history. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description:
            'The URL to navigate to. Can be provided with or without protocol (defaults to https://). Use "forward" to go forward in history or "back" to go back in history.',
        },
        tabId: {
          type: "number",
          description:
            "Tab ID to navigate. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID.",
        },
      },
      required: ["url", "tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 7. resize_window — change viewport size
  // -------------------------------------------------------------------------
  {
    name: "resize_window",
    description:
      "Resize the current browser window to specified dimensions. Useful for testing responsive designs or setting up specific screen sizes. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    inputSchema: {
      type: "object",
      properties: {
        width: {
          type: "number",
          description: "Target window width in pixels",
        },
        height: {
          type: "number",
          description: "Target window height in pixels",
        },
        tabId: {
          type: "number",
          description:
            "Tab ID to get the window for. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID.",
        },
      },
      required: ["width", "height", "tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 8. gif_creator — record/export animated GIFs
  // -------------------------------------------------------------------------
  {
    name: "gif_creator",
    description:
      "Manage GIF recording and export for browser automation sessions. Control when to start/stop recording browser actions (clicks, scrolls, navigation), then export as an animated GIF with visual overlays (click indicators, action labels, progress bar, watermark). All operations are scoped to the tab's group. When starting recording, take a screenshot immediately after to capture the initial state as the first frame. When stopping recording, take a screenshot immediately before to capture the final state as the last frame. For export, either provide 'coordinate' to drag/drop upload to a page element, or set 'download: true' to download the GIF.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["start_recording", "stop_recording", "export", "clear"],
          description:
            "Action to perform: 'start_recording' (begin capturing), 'stop_recording' (stop capturing but keep frames), 'export' (generate and export GIF), 'clear' (discard frames)",
        },
        tabId: {
          type: "number",
          description:
            "Tab ID to identify which tab group this operation applies to",
        },
        download: {
          type: "boolean",
          description:
            "Always set this to true for the 'export' action only. This causes the gif to be downloaded in the browser.",
        },
        filename: {
          type: "string",
          description:
            "Optional filename for exported GIF (default: 'recording-[timestamp].gif'). For 'export' action only.",
        },
        options: {
          type: "object",
          description:
            "Optional GIF enhancement options for 'export' action. Properties: showClickIndicators (bool), showDragPaths (bool), showActionLabels (bool), showProgressBar (bool), showWatermark (bool), quality (number 1-30). All default to true except quality (default: 10).",
          properties: {
            showClickIndicators: {
              type: "boolean",
              description:
                "Show orange circles at click locations (default: true)",
            },
            showDragPaths: {
              type: "boolean",
              description: "Show red arrows for drag actions (default: true)",
            },
            showActionLabels: {
              type: "boolean",
              description:
                "Show black labels describing actions (default: true)",
            },
            showProgressBar: {
              type: "boolean",
              description:
                "Show orange progress bar at bottom (default: true)",
            },
            showWatermark: {
              type: "boolean",
              description: "Show Claude logo watermark (default: true)",
            },
            quality: {
              type: "number",
              description:
                "GIF compression quality, 1-30 (lower = better quality, slower encoding). Default: 10",
            },
          },
        },
      },
      required: ["action", "tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 9. upload_image — send screenshots to file inputs / drag targets
  // -------------------------------------------------------------------------
  {
    name: "upload_image",
    description:
      "Upload a previously captured screenshot or user-uploaded image to a file input or drag & drop target. Supports two approaches: (1) ref - for targeting specific elements, especially hidden file inputs, (2) coordinate - for drag & drop to visible locations like Google Docs. Provide either ref or coordinate, not both.",
    inputSchema: {
      type: "object",
      properties: {
        imageId: {
          type: "string",
          description:
            "ID of a previously captured screenshot (from the computer tool's screenshot action) or a user-uploaded image",
        },
        ref: {
          type: "string",
          description:
            'Element reference ID from read_page or find tools (e.g., "ref_1", "ref_2"). Use this for file inputs (especially hidden ones) or specific elements. Provide either ref or coordinate, not both.',
        },
        coordinate: {
          type: "array",
          items: { type: "number" },
          description:
            "Viewport coordinates [x, y] for drag & drop to a visible location. Use this for drag & drop targets like Google Docs. Provide either ref or coordinate, not both.",
        },
        tabId: {
          type: "number",
          description:
            "Tab ID where the target element is located. This is where the image will be uploaded to.",
        },
        filename: {
          type: "string",
          description:
            'Optional filename for the uploaded file (default: "image.png")',
        },
      },
      required: ["imageId", "tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 10. get_page_text — raw text extraction
  // -------------------------------------------------------------------------
  {
    name: "get_page_text",
    description:
      "Extract raw text content from the page, prioritizing article content. Ideal for reading articles, blog posts, or other text-heavy pages. Returns plain text without HTML formatting. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: {
          type: "number",
          description:
            "Tab ID to extract text from. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID.",
        },
      },
      required: ["tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 11. tabs_context_mcp — get current tab group info
  // -------------------------------------------------------------------------
  {
    name: "tabs_context_mcp",
    title: "Tabs Context",
    description:
      "Get context information about the current MCP tab group. Returns all tab IDs inside the group if it exists. CRITICAL: You must get the context at least once before using other browser automation tools so you know what tabs exist. Each new conversation should create its own new tab (using tabs_create_mcp) rather than reusing existing tabs, unless the user explicitly asks to use an existing tab.",
    inputSchema: {
      type: "object",
      properties: {
        createIfEmpty: {
          type: "boolean",
          description:
            "Creates a new MCP tab group if none exists, creates a new Window with a new tab group containing an empty tab (which can be used for this conversation). If a MCP tab group already exists, this parameter has no effect.",
        },
      },
      required: [],
    },
  },

  // -------------------------------------------------------------------------
  // 12. tabs_create_mcp — create new tab in group
  // -------------------------------------------------------------------------
  {
    name: "tabs_create_mcp",
    title: "Tabs Create",
    description:
      "Creates a new empty tab in the MCP tab group. CRITICAL: You must get the context using tabs_context_mcp at least once before using other browser automation tools so you know what tabs exist.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },

  // -------------------------------------------------------------------------
  // 13. update_plan — permission plan approval
  // -------------------------------------------------------------------------
  {
    name: "update_plan",
    description:
      "Present a plan to the user for approval before taking actions. The user will see the domains you intend to visit and your approach. Once approved, you can proceed with actions on the approved domains without additional permission prompts.",
    inputSchema: {
      type: "object",
      properties: {
        domains: {
          type: "array",
          items: { type: "string" },
          description:
            "List of domains you will visit (e.g., ['github.com', 'stackoverflow.com']). These domains will be approved for the session when the user accepts the plan.",
        },
        approach: {
          type: "array",
          items: { type: "string" },
          description:
            "High-level description of what you will do. Focus on outcomes and key actions, not implementation details. Be concise - aim for 3-7 items.",
        },
      },
      required: ["domains", "approach"],
    },
  },

  // -------------------------------------------------------------------------
  // 14. read_console_messages — browser console output
  // -------------------------------------------------------------------------
  {
    name: "read_console_messages",
    description:
      "Read browser console messages (console.log, console.error, console.warn, etc.) from a specific tab. Useful for debugging JavaScript errors, viewing application logs, or understanding what's happening in the browser console. Returns console messages from the current domain only. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs. IMPORTANT: Always provide a pattern to filter messages - without a pattern, you may get too many irrelevant messages.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: {
          type: "number",
          description:
            "Tab ID to read console messages from. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID.",
        },
        onlyErrors: {
          type: "boolean",
          description:
            "If true, only return error and exception messages. Default is false (return all message types).",
        },
        clear: {
          type: "boolean",
          description:
            "If true, clear the console messages after reading to avoid duplicates on subsequent calls. Default is false.",
        },
        pattern: {
          type: "string",
          description:
            "Regex pattern to filter console messages. Only messages matching this pattern will be returned (e.g., 'error|warning' to find errors and warnings, 'MyApp' to filter app-specific logs). You should always provide a pattern to avoid getting too many irrelevant messages.",
        },
        limit: {
          type: "number",
          description:
            "Maximum number of messages to return. Defaults to 100. Increase only if you need more results.",
        },
      },
      required: ["tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 15. read_network_requests — HTTP request log
  // -------------------------------------------------------------------------
  {
    name: "read_network_requests",
    description:
      "Read HTTP network requests (XHR, Fetch, documents, images, etc.) from a specific tab. Useful for debugging API calls, monitoring network activity, or understanding what requests a page is making. Returns all network requests made by the current page, including cross-origin requests. Requests are automatically cleared when the page navigates to a different domain. If you don't have a valid tab ID, use tabs_context_mcp first to get available tabs.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: {
          type: "number",
          description:
            "Tab ID to read network requests from. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID.",
        },
        urlPattern: {
          type: "string",
          description:
            "Optional URL pattern to filter requests. Only requests whose URL contains this string will be returned (e.g., '/api/' to filter API calls, 'example.com' to filter by domain).",
        },
        clear: {
          type: "boolean",
          description:
            "If true, clear the network requests after reading to avoid duplicates on subsequent calls. Default is false.",
        },
        limit: {
          type: "number",
          description:
            "Maximum number of requests to return. Defaults to 100. Increase only if you need more results.",
        },
      },
      required: ["tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 16. shortcuts_list — list extension shortcuts
  // -------------------------------------------------------------------------
  {
    name: "shortcuts_list",
    description:
      "List all available shortcuts and workflows (shortcuts and workflows are interchangeable). Returns shortcuts with their commands, descriptions, and whether they are workflows. Use shortcuts_execute to run a shortcut or workflow.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: {
          type: "number",
          description:
            "Tab ID to list shortcuts from. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID.",
        },
      },
      required: ["tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 17. shortcuts_execute — run a shortcut/workflow
  // -------------------------------------------------------------------------
  {
    name: "shortcuts_execute",
    description:
      "Execute a shortcut or workflow by running it in a new sidepanel window using the current tab (shortcuts and workflows are interchangeable). Use shortcuts_list first to see available shortcuts. This starts the execution and returns immediately - it does not wait for completion.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: {
          type: "number",
          description:
            "Tab ID to execute the shortcut on. Must be a tab in the current group. Use tabs_context_mcp first if you don't have a valid tab ID.",
        },
        shortcutId: {
          type: "string",
          description: "The ID of the shortcut to execute",
        },
        command: {
          type: "string",
          description:
            "The command name of the shortcut to execute (e.g., 'debug', 'summarize'). Do not include the leading slash.",
        },
      },
      required: ["tabId"],
    },
  },

  // -------------------------------------------------------------------------
  // 18. switch_browser — change which Chrome instance is connected
  // -------------------------------------------------------------------------
  {
    name: "switch_browser",
    description:
      "Switch which Chrome browser is used for browser automation. Call this when the user wants to connect to a different Chrome browser. Broadcasts a connection request to all Chrome browsers with the extension installed -- the user clicks 'Connect' in the desired browser.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
];

// ---------------------------------------------------------------------------
// Tool Result Formatting (C7K -> executeToolOnBridge)
// ---------------------------------------------------------------------------

/**
 * Executes a tool call on the bridge client and normalises the result into
 * MCP-compliant content blocks.
 *
 * The bridge returns `{ result: { content }, error: { content } }`.
 * This function:
 *   1. Returns a default text result if the bridge returns null/undefined.
 *   2. Converts image content blocks: the bridge uses MCP's `source.data` /
 *      `source.media_type` format; this re-maps to `{ type:"image", data, mimeType }`.
 *   3. Checks for re-authentication errors in the content and triggers
 *      `context.onAuthenticationError()` when detected.
 *   4. Preserves `isError: true` on error responses.
 *
 * Original obfuscated name: C7K
 *
 * @param {object} context       - Chrome context (logger, serverName, callbacks)
 * @param {object} bridgeClient  - The socket/bridge client instance
 * @param {string} toolName      - Name of the tool being called
 * @param {object} toolArgs      - Arguments for the tool
 * @param {object} [callOptions] - Optional call options (permissionMode, etc.)
 * @returns {Promise<{content: Array, isError?: boolean}>}
 */
async function executeToolOnBridge(context, bridgeClient, toolName, toolArgs, callOptions) {
  const rawResult = await bridgeClient.callTool(toolName, toolArgs, callOptions);

  context.logger.silly(
    `[${context.serverName}] Received result from socket bridge: ${JSON.stringify(rawResult)}`
  );

  // Null / undefined guard
  if (rawResult === null || rawResult === undefined) {
    return { content: [{ type: "text", text: "Tool execution completed" }] };
  }

  const { result, error } = rawResult;
  const payload = error || result;
  const isError = !!error;

  if (!payload) {
    return { content: [{ type: "text", text: "Tool execution completed" }] };
  }

  // Check for re-authentication errors
  if (isError && isReauthenticationError(payload.content)) {
    context.onAuthenticationError();
  }

  const { content } = payload;

  if (content && Array.isArray(content)) {
    if (isError) {
      // Error path: pass through content items
      return {
        content: content.map((item) => {
          if (typeof item === "object" && item !== null && "type" in item) return item;
          return { type: "text", text: String(item) };
        }),
        isError: true,
      };
    }

    // Success path: normalise image blocks from MCP source format
    return {
      content: content.map((item) => {
        if (
          typeof item === "object" &&
          item !== null &&
          "type" in item &&
          "source" in item
        ) {
          if (
            item.type === "image" &&
            typeof item.source === "object" &&
            item.source !== null &&
            "data" in item.source
          ) {
            return {
              type: "image",
              data: item.source.data,
              mimeType:
                "media_type" in item.source
                  ? item.source.media_type || "image/png"
                  : "image/png",
            };
          }
        }
        if (typeof item === "object" && item !== null && "type" in item) return item;
        return { type: "text", text: String(item) };
      }),
      isError,
    };
  }

  // String content
  if (typeof content === "string") {
    return { content: [{ type: "text", text: content }], isError };
  }

  // Unexpected format
  context.logger.warn(
    `[${context.serverName}] Unexpected result format from socket bridge`,
    rawResult
  );
  return { content: [{ type: "text", text: JSON.stringify(rawResult) }], isError };
}

// ---------------------------------------------------------------------------
// Permission Mode (S7K -> handleSetPermissionMode)
// ---------------------------------------------------------------------------

/**
 * Valid permission modes for the Chrome bridge.
 *
 * - "ask"                       — prompt user for each action (default)
 * - "skip_all_permission_checks" — auto-approve everything (headless/CI)
 * - "follow_a_plan"             — auto-approve actions on approved domains
 *
 * @type {string[]}
 */
const VALID_PERMISSION_MODES = ["ask", "skip_all_permission_checks", "follow_a_plan"];

/**
 * Handles the `set_permission_mode` tool call.
 * Validates the mode string and forwards to the bridge client.
 *
 * Original obfuscated name: S7K
 *
 * @param {object} bridgeClient
 * @param {object} args - { mode: string, allowed_domains?: string[] }
 * @returns {{content: Array}}
 */
async function handleSetPermissionMode(bridgeClient, args) {
  const rawMode = args.mode;
  const mode = rawMode && VALID_PERMISSION_MODES.includes(rawMode) ? rawMode : "ask";

  if (bridgeClient.setPermissionMode) {
    await bridgeClient.setPermissionMode(mode, args.allowed_domains);
  }

  return { content: [{ type: "text", text: `Permission mode set to: ${mode}` }] };
}

// ---------------------------------------------------------------------------
// Browser Switching (h7K -> handleSwitchBrowser)
// ---------------------------------------------------------------------------

/**
 * Handles the `switch_browser` tool call.
 * Only available when a bridge config (WebSocket URL) is present.
 * Broadcasts a pairing request; the user clicks "Connect" in the desired browser.
 *
 * Original obfuscated name: h7K
 *
 * @param {object} context
 * @param {object} bridgeClient
 * @returns {Promise<{content: Array, isError?: boolean}>}
 */
async function handleSwitchBrowser(context, bridgeClient) {
  if (!context.bridgeConfig) {
    return {
      content: [
        {
          type: "text",
          text: "Browser switching is only available with bridge connections.",
        },
      ],
      isError: true,
    };
  }

  if (!(await bridgeClient.ensureConnected())) {
    return makeDisconnectedResult(context);
  }

  const switchResult = (await bridgeClient.switchBrowser?.()) ?? null;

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

// ---------------------------------------------------------------------------
// Top-Level Tool Dispatch ($3A -> executeToolCall)
// ---------------------------------------------------------------------------

/**
 * Top-level tool call dispatcher.
 *
 * Routes special tools (set_permission_mode, switch_browser) to dedicated
 * handlers, and everything else through the bridge client.
 *
 * If the bridge is not connected, returns a disconnected message with
 * installation/troubleshooting instructions from context.onToolCallDisconnected().
 *
 * Original obfuscated name: $3A
 *
 * @param {object} context      - Chrome context
 * @param {object} bridgeClient - Socket pool or WebSocket bridge client
 * @param {string} toolName     - MCP tool name
 * @param {object} toolArgs     - Tool arguments
 * @param {object} [callOptions]
 * @returns {Promise<{content: Array, isError?: boolean}>}
 */
async function executeToolCall(context, bridgeClient, toolName, toolArgs, callOptions) {
  // Special: permission mode change
  if (toolName === "set_permission_mode") {
    return handleSetPermissionMode(bridgeClient, toolArgs);
  }

  // Special: browser switching
  if (toolName === "switch_browser") {
    return handleSwitchBrowser(context, bridgeClient);
  }

  try {
    const connected = await bridgeClient.ensureConnected();

    context.logger.silly(
      `[${context.serverName}] Server is connected: ${connected}. Received tool call: ${toolName} with args: ${JSON.stringify(toolArgs)}.`
    );

    if (connected) {
      return await executeToolOnBridge(context, bridgeClient, toolName, toolArgs, callOptions);
    }

    return makeDisconnectedResult(context);
  } catch (err) {
    context.logger.info(`[${context.serverName}] Error calling tool:`, err);

    if (err.name === "SocketConnectionError") {
      return makeDisconnectedResult(context);
    }

    return {
      content: [
        {
          type: "text",
          text: `Error calling tool, please try again. : ${err instanceof Error ? err.message : String(err)}`,
        },
      ],
      isError: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Creates a disconnected-error result using the context's custom message.
 * Original obfuscated name: Kp1
 */
function makeDisconnectedResult(context) {
  return { content: [{ type: "text", text: context.onToolCallDisconnected() }] };
}

/**
 * Checks whether the content of an error result contains a re-authentication
 * message ("re-authenticated").
 * Original obfuscated name: I7K
 */
function isReauthenticationError(content) {
  const text = Array.isArray(content)
    ? content
        .map((item) => {
          if (typeof item === "string") return item;
          if (typeof item === "object" && item !== null && "text" in item && typeof item.text === "string")
            return item.text;
          return "";
        })
        .join(" ")
    : String(content);

  return text.toLowerCase().includes("re-authenticated");
}

// ---------------------------------------------------------------------------
// Tool Result Summary Rendering
// ---------------------------------------------------------------------------

/**
 * Short summary strings displayed in the CLI for each tool's result.
 * Original obfuscated name: wAY
 *
 * @type {Record<string, string>}
 */
const TOOL_RESULT_SUMMARIES = {
  navigate: "Navigation completed",
  tabs_create_mcp: "Tab created",
  tabs_context_mcp: "Tabs read",
  form_input: "Input completed",
  computer: "Action completed",
  resize_window: "Window resized",
  find: "Search completed",
  gif_creator: "GIF action completed",
  read_console_messages: "Console messages retrieved",
  read_network_requests: "Network requests retrieved",
  shortcuts_list: "Shortcuts retrieved",
  shortcuts_execute: "Shortcut executed",
  javascript_tool: "Script executed",
  read_page: "Page read",
  upload_image: "Image uploaded",
  get_page_text: "Page text retrieved",
  update_plan: "Plan updated",
};

// ---------------------------------------------------------------------------
// Browser Configuration
// ---------------------------------------------------------------------------

/**
 * Supported Chromium-based browsers and their platform-specific paths
 * for data directories and NativeMessagingHosts manifests.
 *
 * Original obfuscated name: $p6
 *
 * @type {Record<string, object>}
 */
const SUPPORTED_BROWSERS = {
  chrome: {
    name: "Google Chrome",
    macos: {
      appName: "Google Chrome",
      dataPath: ["Library", "Application Support", "Google", "Chrome"],
      nativeMessagingPath: [
        "Library", "Application Support", "Google", "Chrome", "NativeMessagingHosts",
      ],
    },
    linux: {
      binaries: ["google-chrome", "google-chrome-stable"],
      dataPath: [".config", "google-chrome"],
      nativeMessagingPath: [".config", "google-chrome", "NativeMessagingHosts"],
    },
    windows: {
      dataPath: ["Google", "Chrome", "User Data"],
      registryKey: "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts",
    },
  },
  brave: {
    name: "Brave",
    macos: {
      appName: "Brave Browser",
      dataPath: ["Library", "Application Support", "BraveSoftware", "Brave-Browser"],
      nativeMessagingPath: [
        "Library", "Application Support", "BraveSoftware", "Brave-Browser", "NativeMessagingHosts",
      ],
    },
    linux: {
      binaries: ["brave-browser"],
      dataPath: [".config", "BraveSoftware", "Brave-Browser"],
      nativeMessagingPath: [".config", "BraveSoftware", "Brave-Browser", "NativeMessagingHosts"],
    },
    windows: {
      dataPath: ["BraveSoftware", "Brave-Browser", "User Data"],
      registryKey: "HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts",
    },
  },
  // Arc, Chromium, Edge, Vivaldi, Opera also supported but omitted for brevity
};

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  CHROME_SERVER_NAME,
  BROWSER_TOOLS,
  VALID_PERMISSION_MODES,
  TOOL_RESULT_SUMMARIES,
  SUPPORTED_BROWSERS,
  TAB_DEEP_LINK_PREFIX,
  MAX_CACHED_TOOL_IDS,

  // Functions
  executeToolCall,
  executeToolOnBridge,
  handleSetPermissionMode,
  handleSwitchBrowser,
  makeDisconnectedResult,
  isReauthenticationError,
};
