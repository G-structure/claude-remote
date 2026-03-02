/**
 * Claude Code Hook System — Deobfuscated
 *
 * Extracted from cli.js (600k lines, minified/obfuscated).
 * This file documents the complete hook configuration, matching,
 * execution model, and integration with the permission system.
 *
 * Source locations reference line numbers in the original cli.js.
 */

// =============================================================================
// 1. HOOK EVENT TYPES
// =============================================================================

/**
 * All supported hook event names.
 * Hooks can be configured to fire on any of these events.
 *
 * cli.js ~125842 (Wm)
 *
 * @enum {string}
 */
const HOOK_EVENT_NAMES = [
  "PreToolUse",          // Before a tool is executed — can allow/deny/modify input
  "PostToolUse",         // After a tool succeeds — can inject context, stop continuation
  "PostToolUseFailure",  // After a tool fails — can inject context
  "Notification",        // On system notifications — purely observational
  "UserPromptSubmit",    // When user submits a prompt — can block/transform
  "SessionStart",        // When a session starts — initialization hooks
  "SessionEnd",          // When a session ends — cleanup hooks
  "Stop",                // When the main agent stops — can provide feedback
  "SubagentStart",       // When a subagent is spawned
  "SubagentStop",        // When a subagent finishes (converted from Stop for subagents)
  "PreCompact",          // Before conversation compaction
  "PermissionRequest",   // When permission dialog would be shown (headless mode)
  "Setup",               // During initial setup/configuration
  "TeammateIdle",        // When a teammate agent becomes idle
  "TaskCompleted",       // When a background task completes
  "Elicitation",         // When MCP server requests user input
  "ElicitationResult",   // After elicitation is resolved
  "ConfigChange",        // When settings/config files change
  "WorktreeCreate",      // When a git worktree is created
  "WorktreeRemove",      // When a git worktree is removed
];

// =============================================================================
// 2. HOOK TYPE SCHEMAS
// =============================================================================

/**
 * Four hook types are supported: command, prompt, http, agent.
 * Each has a different execution model.
 *
 * cli.js ~125870-125989 (Gv5)
 */

/**
 * @typedef {Object} BashCommandHook
 * @property {"command"} type
 * @property {string} command - Shell command to execute
 * @property {number} [timeout] - Timeout in seconds
 * @property {string} [statusMessage] - Custom spinner message
 * @property {boolean} [once] - If true, runs once then auto-removes
 * @property {boolean} [async] - If true, runs in background without blocking
 *
 * Command hooks run as shell commands via child_process.
 * They receive hook input as JSON via stdin.
 * They output a JSON response on stdout.
 */

/**
 * @typedef {Object} PromptHook
 * @property {"prompt"} type
 * @property {string} prompt - LLM prompt to evaluate. Use $ARGUMENTS for hook input JSON.
 * @property {number} [timeout] - Timeout in seconds
 * @property {string} [model] - Model to use (e.g. "claude-sonnet-4-6"). Default: small fast model.
 * @property {string} [statusMessage] - Custom spinner message
 * @property {boolean} [once] - If true, runs once then auto-removes
 *
 * Prompt hooks send the prompt to an LLM model with the hook input
 * as context. The LLM's response is parsed as the hook result.
 */

/**
 * @typedef {Object} HttpHook
 * @property {"http"} type
 * @property {string} url - URL to POST the hook input JSON to
 * @property {number} [timeout] - Timeout in seconds
 * @property {Record<string, string>} [headers] - Additional headers.
 *   Values may reference env vars: "Authorization": "Bearer $MY_TOKEN"
 * @property {string[]} [allowedEnvVars] - Env vars that may be interpolated in headers
 * @property {string} [statusMessage] - Custom spinner message
 * @property {boolean} [once] - If true, runs once then auto-removes
 *
 * HTTP hooks POST the hook input JSON to the URL and parse the response.
 * NOTE: HTTP hooks are NOT supported for SessionStart or Setup events.
 */

/**
 * @typedef {Object} AgentHook
 * @property {"agent"} type
 * @property {string} prompt - What to verify (e.g. "Verify that unit tests passed.")
 *   Use $ARGUMENTS for hook input JSON.
 * @property {number} [timeout] - Timeout in seconds for agent execution (default: 60)
 * @property {string} [model] - Model for agent (e.g. "claude-sonnet-4-6"). Default: Haiku.
 * @property {string} [statusMessage] - Custom spinner message
 * @property {boolean} [once] - If true, runs once then auto-removes
 *
 * Agent hooks spawn a sub-agent to evaluate the prompt. The agent has
 * access to the same tools and can read files, run commands, etc.
 */

/**
 * Internal-only hook types (not user-configurable):
 *
 * @typedef {Object} CallbackHook
 * @property {"callback"} type
 * @property {Function} callback - Direct JS function callback
 * @property {boolean} [internal] - If true, skipped in telemetry
 *
 * @typedef {Object} FunctionHook
 * @property {"function"} type
 * @property {string} id - Unique ID
 * @property {number} timeout - Timeout in ms
 * @property {Function} callback - Async function to call
 * @property {string} [errorMessage] - Error message if hook fails
 */

// =============================================================================
// 3. HOOK CONFIGURATION FORMAT
// =============================================================================

/**
 * Hook configuration in settings.json:
 *
 * ```json
 * {
 *   "hooks": {
 *     "PreToolUse": [
 *       {
 *         "matcher": "BashTool",
 *         "hooks": [
 *           {
 *             "type": "command",
 *             "command": "echo checking..."
 *           }
 *         ]
 *       }
 *     ],
 *     "PostToolUse": [
 *       {
 *         "matcher": "Write",
 *         "hooks": [
 *           {
 *             "type": "command",
 *             "command": "prettier --write $FILE"
 *           }
 *         ]
 *       }
 *     ]
 *   }
 * }
 * ```
 *
 * Each event has an array of matchers. Each matcher has:
 * - matcher: string pattern to match against (tool name, event source, etc.)
 * - hooks: array of hook definitions to execute when matched
 *
 * cli.js ~126004 (d_7): matcher schema
 * cli.js ~126015 (Zy):  full hooks config schema = Record<HookEventName, MatcherEntry[]>
 */

/**
 * @typedef {Object} HookMatcherEntry
 * @property {string} [matcher] - Pattern to match. Empty/undefined = match all.
 * @property {Array<BashCommandHook|PromptHook|HttpHook|AgentHook>} hooks
 */

// =============================================================================
// 4. HOOK INPUT — What hooks receive
// =============================================================================

/**
 * Every hook receives a JSON object with these base fields plus event-specific fields.
 *
 * Base fields (from U$ helper):
 * - session_id: string
 * - transcript_path: string (path to conversation transcript)
 * - cwd: string (current working directory)
 *
 * Event-specific fields:
 *
 * PreToolUse:
 *   hook_event_name: "PreToolUse"
 *   tool_name: string        - Name of the tool being called
 *   tool_input: object       - The tool's input parameters
 *   tool_use_id: string      - Unique ID for this tool invocation
 *
 * PostToolUse:
 *   hook_event_name: "PostToolUse"
 *   tool_name: string
 *   tool_input: object
 *   tool_response: string    - The tool's output
 *   tool_use_id: string
 *
 * PostToolUseFailure:
 *   hook_event_name: "PostToolUseFailure"
 *   tool_name: string
 *   tool_input: object
 *   tool_use_id: string
 *   error: string            - Error message
 *   is_interrupt: boolean    - Whether it was user-interrupted
 *
 * Notification:
 *   hook_event_name: "Notification"
 *   message: string
 *   title: string
 *   notification_type: string
 *
 * UserPromptSubmit:
 *   hook_event_name: "UserPromptSubmit"
 *   prompt: string           - The user's prompt text
 *
 * SessionStart:
 *   hook_event_name: "SessionStart"
 *   source: string           - "interactive" | "prompt" | etc.
 *   agent_type: string
 *   model: string
 *
 * Stop / SubagentStop:
 *   hook_event_name: "Stop" | "SubagentStop"
 *   stop_hook_active: boolean
 *   last_assistant_message: string
 *   agent_id?: string        (SubagentStop only)
 *   agent_transcript_path?: string
 *   agent_type?: string
 *
 * PermissionRequest:
 *   hook_event_name: "PermissionRequest"
 *   tool_name: string
 *   tool_input: object
 *   permission_suggestions: Array  - Suggested permission updates
 *
 * Setup:
 *   hook_event_name: "Setup"
 *   trigger: string
 *
 * PreCompact:
 *   hook_event_name: "PreCompact"
 *   trigger: string
 *
 * SubagentStart:
 *   hook_event_name: "SubagentStart"
 *   agent_id: string
 *   agent_type: string
 *
 * TeammateIdle:
 *   hook_event_name: "TeammateIdle"
 *   teammate_name: string
 *   team_name: string
 *
 * TaskCompleted:
 *   hook_event_name: "TaskCompleted"
 *   task_id: string
 *   task_subject: string
 *   task_description: string
 *   teammate_name: string
 *   team_name: string
 *
 * ConfigChange:
 *   hook_event_name: "ConfigChange"
 *   source: string
 *   file_path: string
 *
 * Elicitation / ElicitationResult:
 *   hook_event_name: "Elicitation" | "ElicitationResult"
 *   mcp_server_name: string
 *   ... (additional fields)
 */

// =============================================================================
// 5. HOOK OUTPUT — What hooks return
// =============================================================================

/**
 * Hooks output JSON on stdout. The output is parsed and can produce
 * these effects:
 *
 * For ALL hook types:
 * - message: attachment message injected into the conversation
 * - blockingError: error that blocks the operation
 * - additionalContexts: array of context strings injected into conversation
 *
 * For PreToolUse specifically:
 * - permissionBehavior: "allow" | "deny" | "ask"
 *     Controls whether the tool is allowed to execute
 * - hookPermissionDecisionReason: string
 *     Explanation for the permission decision
 * - updatedInput: object
 *     Modified tool input (e.g. rewriting a command)
 * - preventContinuation: boolean
 *     If true, stops the entire conversation loop
 * - stopReason: string
 *     Reason for stopping (when preventContinuation is true)
 *
 * For PostToolUse:
 * - preventContinuation: boolean
 * - stopReason: string
 * - updatedMCPToolOutput: string
 *     Replace the tool output for MCP tools
 *
 * For PermissionRequest:
 * - permissionRequestResult.behavior: "allow" | "deny"
 * - permissionRequestResult.updatedInput: object
 * - permissionRequestResult.updatedPermissions: PermissionUpdate[]
 * - permissionRequestResult.message: string
 * - permissionRequestResult.interrupt: boolean
 *     If true on deny, aborts the entire session
 */

// =============================================================================
// 6. HOOK REGISTRY — Where hooks are stored
// =============================================================================

/**
 * Hooks come from three sources, merged at runtime:
 *
 * 1. MANAGED/SETTINGS HOOKS (from settings files)
 *    - Stored in settings.json under the "hooks" key
 *    - Loaded via Gy1() (managed hooks) and mk6() (user/project hooks)
 *    - Can be restricted to managed-only via managedHooksOnly setting
 *    - cli.js ~127294: hooks field in settings schema
 *
 * 2. PLUGIN HOOKS (from enabled plugins)
 *    - Loaded from plugin manifests (hooks/hooks.json or manifest hooks field)
 *    - Each plugin can provide hooks for any event
 *    - Hot-reloaded when enabledPlugins changes
 *    - cli.js ~269213 (ea9): plugin hook loader
 *    - cli.js ~269285 (_g): main plugin hook loading function
 *
 * 3. SESSION HOOKS (from frontmatter, skills, and runtime registration)
 *    - Registered dynamically via _W1 (registerSessionHook)
 *    - Stored in appState.sessionHooks[sessionId].hooks[eventName]
 *    - Includes hooks from agent frontmatter (converted by KM4)
 *    - Includes function hooks (internal callbacks)
 *    - Scoped to a session ID; cleaned up when session ends
 *    - cli.js ~299351 (_W1): register hook
 *    - cli.js ~299389 (eX4): remove hook
 *    - cli.js ~299469 (cG6): clear all hooks for a session
 *
 * The merge function EDz (cli.js ~532344) combines all three:
 * ```
 * function getMergedHooks(appState, sessionId) {
 *   const result = {};
 *   // 1. Add managed hooks (from policy settings)
 *   const managed = getManagedHooks();
 *   for (const [event, matchers] of Object.entries(managed))
 *     result[event] = matchers.map(m => ({ matcher: m.matcher, hooks: m.hooks }));
 *
 *   // 2. Add user/project/local hooks (unless managedHooksOnly)
 *   const isManagedOnly = isManagedHooksOnly();
 *   const userHooks = getUserAndProjectHooks();
 *   for (const [event, matchers] of Object.entries(userHooks)) {
 *     if (!result[event]) result[event] = [];
 *     for (const matcher of matchers) {
 *       if (isManagedOnly && "pluginRoot" in matcher) continue; // Skip plugin hooks in managed mode
 *       result[event].push(matcher);
 *     }
 *   }
 *
 *   // 3. Add session hooks (if not managed-only)
 *   if (!isManagedOnly && appState !== undefined) {
 *     const sessionHooks = getSessionHooks(appState, sessionId);
 *     for (const [event, matchers] of sessionHooks.entries()) {
 *       if (!result[event]) result[event] = [];
 *       for (const matcher of matchers) result[event].push(matcher);
 *     }
 *     // Also add function hooks
 *     const funcHooks = getFunctionHooks(appState, sessionId);
 *     for (const [event, matchers] of funcHooks.entries()) {
 *       if (!result[event]) result[event] = [];
 *       for (const matcher of matchers)
 *         result[event].push({ matcher: matcher.matcher, hooks: matcher.hooks });
 *     }
 *   }
 *   return result;
 * }
 * ```
 */

// =============================================================================
// 7. HOOK MATCHING — Which hooks fire for which events
// =============================================================================

/**
 * Determine which hooks should fire for a given event.
 *
 * cli.js ~532374 (Lc8 / getMatchingHooks)
 *
 * @param {object} appState - Full application state
 * @param {string} sessionId - Current session ID
 * @param {string} eventName - Hook event name (e.g. "PreToolUse")
 * @param {object} hookInput - The hook input object
 * @returns {Array<{hook: object, pluginRoot?: string, pluginId?: string, skillRoot?: string}>}
 */
function getMatchingHooks(appState, sessionId, eventName, hookInput) {
  // Get all merged hooks for this event
  const allHooks = getMergedHooks(appState, sessionId);
  const eventMatchers = allHooks[eventName] ?? [];

  // Determine the match query based on event type
  let matchQuery = undefined;
  switch (hookInput.hook_event_name) {
    case "PreToolUse":
    case "PostToolUse":
    case "PostToolUseFailure":
    case "PermissionRequest":
      matchQuery = hookInput.tool_name;
      break;
    case "SessionStart":
      matchQuery = hookInput.source;
      break;
    case "Setup":
    case "PreCompact":
      matchQuery = hookInput.trigger;
      break;
    case "Notification":
      matchQuery = hookInput.notification_type;
      break;
    case "SessionEnd":
      matchQuery = hookInput.reason;
      break;
    case "SubagentStart":
    case "SubagentStop":
      matchQuery = hookInput.agent_type;
      break;
    case "Elicitation":
    case "ElicitationResult":
      matchQuery = hookInput.mcp_server_name;
      break;
    case "ConfigChange":
      matchQuery = hookInput.source;
      break;
    default:
      break;
  }

  // Filter matchers by match query
  const matched = matchQuery
    ? eventMatchers.filter((m) => !m.matcher || matchesPattern(matchQuery, m.matcher))
    : eventMatchers;

  // Flatten to individual hooks, preserving metadata
  const expanded = matched.flatMap((m) => {
    const pluginRoot = "pluginRoot" in m ? m.pluginRoot : undefined;
    const pluginId   = "pluginId"   in m ? m.pluginId   : undefined;
    const skillRoot  = "skillRoot"  in m ? m.skillRoot   : undefined;
    return m.hooks.map((hook) => ({ hook, pluginRoot, pluginId, skillRoot }));
  });

  // Deduplicate: by command (for command hooks), prompt (for prompt hooks), url (for http hooks)
  const dedupedCommands = Array.from(
    new Map(expanded.filter((e) => e.hook.type === "command").map((e) => [e.hook.command, e])).values()
  );
  const dedupedPrompts = Array.from(
    new Map(expanded.filter((e) => e.hook.type === "prompt").map((e) => [e.hook.prompt, e])).values()
  );
  const dedupedAgents = Array.from(
    new Map(expanded.filter((e) => e.hook.type === "agent").map((e) => [e.hook.prompt([]), e])).values()
  );
  const dedupedHttp = Array.from(
    new Map(expanded.filter((e) => e.hook.type === "http").map((e) => [e.hook.url, e])).values()
  );
  const callbacks = expanded.filter((e) => e.hook.type === "callback");
  const functions = expanded.filter((e) => e.hook.type === "function");

  let result = [...dedupedCommands, ...dedupedPrompts, ...dedupedAgents, ...dedupedHttp, ...callbacks, ...functions];

  // HTTP hooks not supported for SessionStart/Setup
  if (eventName === "SessionStart" || eventName === "Setup") {
    result = result.filter((e) => {
      if (e.hook.type === "http") return false;
      return true;
    });
  }

  return result;
}

/**
 * Match a query string against a matcher pattern.
 *
 * cli.js ~532306 (kDz)
 *
 * Patterns can be:
 * - "*" or empty: matches everything
 * - "ToolA|ToolB": pipe-separated list (exact match on each)
 * - "Write|Read": matches either tool name (with alias normalization)
 * - A regex pattern (e.g. "^mcp__.*"): tested as RegExp
 *
 * @param {string} query - The value to test (e.g. tool name)
 * @param {string} pattern - The matcher pattern
 * @returns {boolean}
 */
function matchesPattern(query, pattern) {
  if (!pattern || pattern === "*") return true;

  // Simple alphanumeric + pipe pattern: split on pipe, exact match
  if (/^[a-zA-Z0-9_|]+$/.test(pattern)) {
    if (pattern.includes("|")) {
      return pattern
        .split("|")
        .map((p) => normalizeToolName(p.trim()))
        .includes(query);
    }
    return query === normalizeToolName(pattern);
  }

  // Regex pattern
  try {
    const regex = new RegExp(pattern);
    if (regex.test(query)) return true;
    // Also test aliases
    for (const alias of getToolAliases(query)) {
      if (regex.test(alias)) return true;
    }
    return false;
  } catch {
    console.warn(`Invalid regex pattern in hook matcher: ${pattern}`);
    return false;
  }
}

/**
 * Get all aliases for a tool name (reverse lookup).
 * cli.js ~125540 (b_7)
 */
function getToolAliases(canonicalName) {
  const TOOL_NAME_ALIASES = {
    Task: "Agent",
    KillShell: "TaskStop",
    AgentOutputTool: "TaskOutput",
    BashOutputTool: "TaskOutput",
  };
  const aliases = [];
  for (const [alias, canonical] of Object.entries(TOOL_NAME_ALIASES)) {
    if (canonical === canonicalName) aliases.push(alias);
  }
  return aliases;
}

function normalizeToolName(name) {
  const TOOL_NAME_ALIASES = {
    Task: "Agent",
    KillShell: "TaskStop",
    AgentOutputTool: "TaskOutput",
    BashOutputTool: "TaskOutput",
  };
  return TOOL_NAME_ALIASES[name] ?? name;
}

// =============================================================================
// 8. HOOK EXECUTION ENGINE
// =============================================================================

/**
 * Execute all matching hooks for an event.
 * This is the core execution function that all event-specific functions delegate to.
 *
 * cli.js ~532510 (fb / executeHooks)
 *
 * @param {Object} params
 * @param {object} params.hookInput - The hook input JSON
 * @param {string} params.toolUseID - ID of the current tool use
 * @param {string} [params.matchQuery] - Query to match against hook matchers
 * @param {AbortSignal} params.signal - Abort signal
 * @param {number} params.timeoutMs - Default timeout in milliseconds
 * @param {object} [params.toolUseContext] - Runtime context
 * @param {Array} [params.messages] - Conversation messages (needed for function/agent hooks)
 * @param {boolean} [params.forceSyncExecution] - Force synchronous execution
 * @param {Function} [params.requestPrompt] - Prompt request function
 * @param {string} [params.toolInputSummary] - Summary of tool input
 * @yields {HookResult}
 */
async function* executeHooks({
  hookInput,
  toolUseID,
  matchQuery,
  signal,
  timeoutMs = DEFAULT_HOOK_TIMEOUT_MS,
  toolUseContext,
  messages,
  forceSyncExecution,
  requestPrompt,
  toolInputSummary,
}) {
  // Early exits
  if (isHooksDisabled()) return;
  if (isSimpleMode()) return;

  const eventName = hookInput.hook_event_name;
  const hookLabel = matchQuery ? `${eventName}:${matchQuery}` : eventName;

  // Check workspace trust
  if (isWorkspaceTrustNotAccepted()) {
    console.log(`Skipping ${hookLabel} hook execution — workspace trust not accepted`);
    return;
  }

  // Get matching hooks
  const appState = toolUseContext ? await toolUseContext.getAppState() : undefined;
  const sessionId = toolUseContext?.agentId ?? getMainSessionId();
  const matchedHooks = getMatchingHooks(appState, sessionId, eventName, hookInput);

  if (matchedHooks.length === 0) return;
  if (signal?.aborted) return;

  // Emit progress events for each hook
  for (const { hook } of matchedHooks) {
    yield {
      message: {
        type: "progress",
        data: {
          type: "hook_progress",
          hookEvent: eventName,
          hookName: hookLabel,
          command: getHookDescription(hook),
          ...(hook.type === "prompt" ? { promptText: hook.prompt } : {}),
          ...("statusMessage" in hook && hook.statusMessage != null
            ? { statusMessage: hook.statusMessage }
            : {}),
        },
        parentToolUseID: toolUseID,
        toolUseID: toolUseID,
        timestamp: new Date().toISOString(),
        uuid: generateId(),
      },
    };
  }

  // Execute each hook in parallel
  const hookExecutors = matchedHooks.map(async function* ({ hook, pluginRoot, skillRoot }, index) {
    // Callback hooks (internal)
    if (hook.type === "callback") {
      const timeout = hook.timeout ? hook.timeout * 1000 : timeoutMs;
      const { signal: combinedSignal, cleanup } = combineSignals(AbortSignal.timeout(timeout), signal);
      yield executeCallbackHook({
        toolUseID,
        hook,
        hookEvent: eventName,
        hookInput,
        signal: combinedSignal,
        hookIndex: index,
        toolUseContext,
      }).finally(cleanup);
      return;
    }

    // Function hooks (internal)
    if (hook.type === "function") {
      if (!messages) {
        yield {
          message: createHookAttachment({
            type: "hook_error_during_execution",
            hookName: hookLabel,
            toolUseID,
            hookEvent: eventName,
            content: "Messages not provided for function hook",
          }),
          outcome: "non_blocking_error",
          hook,
        };
        return;
      }
      yield executeFunctionHook({
        hook, messages, hookName: hookLabel, toolUseID, hookEvent: eventName,
        timeoutMs, signal,
      });
      return;
    }

    // Command, prompt, http, agent hooks
    const hookTimeout = hook.timeout ? hook.timeout * 1000 : timeoutMs;
    const { signal: combinedSignal, cleanup } = combineSignals(AbortSignal.timeout(hookTimeout), signal);

    try {
      const inputJson = JSON.stringify(hookInput);

      if (hook.type === "prompt") {
        // Execute prompt hook
        if (!toolUseContext) throw Error("ToolUseContext is required for prompt hooks.");
        const result = await executePromptHook(hook, hookLabel, eventName, inputJson, combinedSignal, toolUseContext, messages, toolUseID);
        yield result;
        cleanup?.();
        return;
      }

      if (hook.type === "agent") {
        // Execute agent hook
        if (!toolUseContext) throw Error("ToolUseContext is required for agent hooks.");
        if (!messages) throw Error("Messages are required for agent hooks.");
        const result = await executeAgentHook(hook, hookLabel, eventName, inputJson, combinedSignal, toolUseContext, toolUseID, messages);
        yield result;
        cleanup?.();
        return;
      }

      if (hook.type === "http") {
        // Execute HTTP hook
        const result = await executeHttpHook(hook, eventName, inputJson, signal);
        cleanup?.();
        yield result;
        return;
      }

      // Command hook (default)
      const result = await executeCommandHook(hook, hookLabel, eventName, inputJson, combinedSignal, pluginRoot, skillRoot);
      cleanup?.();
      yield result;
    } catch (err) {
      cleanup?.();
      yield {
        message: createHookAttachment({
          type: "hook_error_during_execution",
          hookName: hookLabel,
          toolUseID,
          hookEvent: eventName,
          content: err instanceof Error ? err.message : String(err),
        }),
        outcome: "non_blocking_error",
        hook,
      };
    }
  });

  // Yield results from all hook executors
  const results = await Promise.all(hookExecutors);
  // (results is an array of async generators — must be iterated)
}

/**
 * Default hook timeout: 60 seconds (configurable per-hook).
 */
const DEFAULT_HOOK_TIMEOUT_MS = 60000;

// =============================================================================
// 9. EVENT-SPECIFIC HOOK EXECUTORS
// =============================================================================

/**
 * Execute PreToolUse hooks.
 * Called before every tool execution to allow hooks to allow/deny/modify.
 *
 * cli.js ~533338 (UB8)
 *
 * @param {string} toolName
 * @param {string} toolUseId
 * @param {any} toolInput
 * @param {object} toolUseContext
 * @param {string} permissionMode
 * @param {AbortSignal} signal
 * @param {number} [timeoutMs]
 * @param {Function} [requestPrompt]
 * @param {string} [toolInputSummary]
 * @yields {HookResult}
 */
async function* executePreToolHooks(toolName, toolUseId, toolInput, toolUseContext, permissionMode, signal, timeoutMs, requestPrompt, toolInputSummary) {
  const hookInput = {
    ...getBaseHookInput(permissionMode),
    hook_event_name: "PreToolUse",
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: toolUseId,
  };
  yield* executeHooks({
    hookInput,
    toolUseID: toolUseId,
    matchQuery: toolName,
    signal,
    timeoutMs,
    toolUseContext,
    requestPrompt,
    toolInputSummary,
  });
}

/**
 * Execute PostToolUse hooks.
 * Called after a tool executes successfully.
 *
 * cli.js ~533358 (dB8)
 */
async function* executePostToolHooks(toolName, toolUseId, toolInput, toolResponse, toolUseContext, permissionMode, signal, timeoutMs) {
  const hookInput = {
    ...getBaseHookInput(permissionMode),
    hook_event_name: "PostToolUse",
    tool_name: toolName,
    tool_input: toolInput,
    tool_response: toolResponse,
    tool_use_id: toolUseId,
  };
  yield* executeHooks({
    hookInput,
    toolUseID: toolUseId,
    matchQuery: toolName,
    signal,
    timeoutMs,
    toolUseContext,
  });
}

/**
 * Execute PostToolUseFailure hooks.
 * Called when a tool execution fails or is interrupted.
 *
 * cli.js ~533376 (cB8)
 */
async function* executePostToolFailureHooks(toolName, toolUseId, toolInput, error, isInterrupt, toolUseContext, permissionMode, signal, timeoutMs) {
  const hookInput = {
    ...getBaseHookInput(permissionMode),
    hook_event_name: "PostToolUseFailure",
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: toolUseId,
    error,
    is_interrupt: isInterrupt,
  };
  yield* executeHooks({
    hookInput,
    toolUseID: toolUseId,
    matchQuery: toolName,
    signal,
    timeoutMs,
    toolUseContext,
  });
}

/**
 * Execute PermissionRequest hooks.
 * Called in headless/async contexts when a permission dialog would normally appear.
 * Allows hooks to programmatically grant/deny permissions.
 *
 * cli.js ~533592 (x26)
 */
async function* executePermissionRequestHooks(toolName, toolUseId, toolInput, toolUseContext, permissionMode, suggestions, signal, timeoutMs, requestPrompt, toolInputSummary) {
  const hookInput = {
    ...getBaseHookInput(permissionMode),
    hook_event_name: "PermissionRequest",
    tool_name: toolName,
    tool_input: toolInput,
    permission_suggestions: suggestions,
  };
  yield* executeHooks({
    hookInput,
    toolUseID: toolUseId,
    matchQuery: toolName,
    signal,
    timeoutMs,
    toolUseContext,
    requestPrompt,
    toolInputSummary,
  });
}

/**
 * Execute UserPromptSubmit hooks.
 * Called when the user submits a prompt. Can block/transform the prompt.
 *
 * cli.js ~533472 (Rc8)
 */
async function* executeUserPromptSubmitHooks(prompt, toolUseContext, requestPrompt) {
  const hookInput = {
    ...getBaseHookInput(undefined),
    hook_event_name: "UserPromptSubmit",
    prompt,
  };
  yield* executeHooks({
    hookInput,
    toolUseID: generateId(),
    signal: toolUseContext.abortController.signal,
    timeoutMs: DEFAULT_HOOK_TIMEOUT_MS,
    toolUseContext,
    requestPrompt,
  });
}

/**
 * Execute SessionStart hooks.
 *
 * cli.js ~533483 (Xk8)
 */
async function* executeSessionStartHooks(source, sessionId, agentType, model, signal, timeoutMs, forceSyncExecution) {
  const hookInput = {
    ...getBaseHookInput(undefined, sessionId),
    hook_event_name: "SessionStart",
    source,
    agent_type: agentType,
    model,
  };
  yield* executeHooks({
    hookInput,
    toolUseID: generateId(),
    matchQuery: source,
    signal,
    timeoutMs,
    forceSyncExecution,
  });
}

/**
 * Execute Stop/SubagentStop hooks.
 *
 * cli.js ~533406 (eB8)
 */
async function* executeStopHooks(permissionMode, signal, timeoutMs, stopHookActive, agentId, messages, agentType, requestPrompt) {
  const lastAssistant = messages
    ? [...messages].reverse().find((m) => m.type === "assistant")
    : undefined;
  const lastText = lastAssistant?.type === "assistant"
    ? lastAssistant.message.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n")
        .trim() || undefined
    : undefined;

  const hookInput = agentId
    ? {
        ...getBaseHookInput(permissionMode),
        hook_event_name: "SubagentStop",
        stop_hook_active: stopHookActive,
        agent_id: agentId,
        agent_transcript_path: getTranscriptPath(agentId),
        agent_type: agentType ?? "",
        last_assistant_message: lastText,
      }
    : {
        ...getBaseHookInput(permissionMode),
        hook_event_name: "Stop",
        stop_hook_active: stopHookActive,
        last_assistant_message: lastText,
      };

  yield* executeHooks({
    hookInput,
    toolUseID: generateId(),
    signal,
    timeoutMs,
    messages,
    requestPrompt,
  });
}

// =============================================================================
// 10. INTEGRATION WITH PERMISSION SYSTEM — QKq (PreToolUse hooks in permission flow)
// =============================================================================

/**
 * Process PreToolUse hook results and translate them into permission decisions.
 * This is the bridge between the hook system and the permission system.
 *
 * cli.js ~452193 (QKq / processPreToolHookResults)
 *
 * Called during the tool execution flow. For each PreToolUse hook result:
 *
 * 1. blockingError -> Deny the tool with error message
 * 2. preventContinuation -> Stop the entire conversation loop
 * 3. permissionBehavior === "allow" -> Allow the tool (hook approves)
 * 4. permissionBehavior === "ask" -> Require user confirmation
 * 5. permissionBehavior === "deny" (or other) -> Deny the tool
 * 6. updatedInput (without permissionBehavior) -> Modify tool input silently
 * 7. additionalContexts -> Inject context into conversation
 *
 * @param {object} toolUseContext
 * @param {object} tool
 * @param {any} toolInput
 * @param {string} toolUseId
 * @param {string} messageId
 * @param {*} extraArgs...
 * @yields {{ type: string, ... }}
 */
async function* processPreToolHookResults(toolUseContext, tool, toolInput, toolUseId, messageId /* ... */) {
  const startTime = Date.now();

  const appState = await toolUseContext.getAppState();
  const permissionMode = appState.toolPermissionContext.mode;

  for await (const hookResult of executePreToolHooks(
    tool.name,
    toolUseId,
    toolInput,
    toolUseContext,
    permissionMode,
    toolUseContext.abortController.signal,
    undefined,
    toolUseContext.requestPrompt,
    tool.getToolUseSummary?.(toolInput),
  )) {
    // Progress messages pass through
    if (hookResult.message) {
      yield { type: "message", message: { message: hookResult.message } };
    }

    // Blocking error -> deny permission
    if (hookResult.blockingError) {
      const errorMessage = formatBlockingError(`PreToolUse:${tool.name}`, hookResult.blockingError);
      yield {
        type: "hookPermissionResult",
        hookPermissionResult: {
          behavior: "deny",
          message: errorMessage,
          decisionReason: {
            type: "hook",
            hookName: `PreToolUse:${tool.name}`,
            reason: errorMessage,
          },
        },
      };
    }

    // Prevent continuation -> stop the conversation loop
    if (hookResult.preventContinuation) {
      yield { type: "preventContinuation", shouldPreventContinuation: true };
      if (hookResult.stopReason) {
        yield { type: "stopReason", stopReason: hookResult.stopReason };
      }
    }

    // Permission behavior -> translate to permission decision
    if (hookResult.permissionBehavior !== undefined) {
      const decisionReason = {
        type: "hook",
        hookName: `PreToolUse:${tool.name}`,
        reason: hookResult.hookPermissionDecisionReason,
      };

      if (hookResult.permissionBehavior === "allow") {
        yield {
          type: "hookPermissionResult",
          hookPermissionResult: {
            behavior: "allow",
            updatedInput: hookResult.updatedInput,
            decisionReason,
          },
        };
      } else if (hookResult.permissionBehavior === "ask") {
        yield {
          type: "hookPermissionResult",
          hookPermissionResult: {
            behavior: "ask",
            updatedInput: hookResult.updatedInput,
            message: hookResult.hookPermissionDecisionReason ||
              `Hook PreToolUse:${tool.name} requires confirmation`,
            decisionReason,
          },
        };
      } else {
        // "deny" or any other value
        yield {
          type: "hookPermissionResult",
          hookPermissionResult: {
            behavior: hookResult.permissionBehavior,
            message: hookResult.hookPermissionDecisionReason ||
              `Hook PreToolUse:${tool.name} denied this tool`,
            decisionReason,
          },
        };
      }
    }

    // Updated input without permission behavior -> silent modification
    if (hookResult.updatedInput && hookResult.permissionBehavior === undefined) {
      yield { type: "hookUpdatedInput", updatedInput: hookResult.updatedInput };
    }

    // Additional contexts -> inject into conversation
    if (hookResult.additionalContexts && hookResult.additionalContexts.length > 0) {
      yield {
        type: "additionalContext",
        message: {
          message: createHookAttachment({
            type: "hook_additional_context",
            content: hookResult.additionalContexts,
            hookName: `PreToolUse:${tool.name}`,
            toolUseID: toolUseId,
            hookEvent: "PreToolUse",
          }),
        },
      };
    }

    // Check for abort
    if (toolUseContext.abortController.signal.aborted) {
      yield {
        type: "message",
        message: {
          message: createHookAttachment({
            type: "hook_cancelled",
            hookName: `PreToolUse:${tool.name}`,
            toolUseID: toolUseId,
            hookEvent: "PreToolUse",
          }),
        },
      };
      return;
    }
  }
}

// =============================================================================
// 11. HOOK REGISTRATION FROM AGENT FRONTMATTER
// =============================================================================

/**
 * Register hooks from agent/skill frontmatter into the session hook registry.
 * Converts Stop hooks to SubagentStop for subagents.
 *
 * cli.js ~299481 (KM4)
 *
 * @param {Function} setAppState - State setter
 * @param {string} sessionId - Session to register hooks for
 * @param {Record<string, Array<HookMatcherEntry>>} hooksConfig - Frontmatter hooks
 * @param {string} description - Description for logging (e.g. "agent 'coder'")
 * @param {boolean} isSubagent - If true, converts Stop -> SubagentStop
 */
function registerFrontmatterHooks(setAppState, sessionId, hooksConfig, description, isSubagent = false) {
  if (!hooksConfig || Object.keys(hooksConfig).length === 0) return;

  let count = 0;
  for (const eventName of HOOK_EVENT_NAMES) {
    const matchers = hooksConfig[eventName];
    if (!matchers || matchers.length === 0) continue;

    // Convert Stop to SubagentStop for subagents
    let effectiveEvent = eventName;
    if (isSubagent && eventName === "Stop") {
      effectiveEvent = "SubagentStop";
    }

    for (const matcher of matchers) {
      const pattern = matcher.matcher ?? "";
      const hooks = matcher.hooks;
      if (!hooks || hooks.length === 0) continue;

      for (const hook of hooks) {
        registerSessionHook(setAppState, sessionId, effectiveEvent, pattern, hook);
        count++;
      }
    }
  }

  if (count > 0) {
    console.log(`Registered ${count} frontmatter hook(s) from ${description} for session ${sessionId}`);
  }
}

/**
 * Register a single hook into the session hook registry.
 * cli.js ~299365 (tX4)
 */
function registerSessionHook(setAppState, sessionId, eventName, matcher, hook, onHookSuccess, skillRoot) {
  setAppState((state) => {
    const sessionData = state.sessionHooks[sessionId] || { hooks: {} };
    const eventHooks = sessionData.hooks[eventName] || [];

    // Check if matcher+skillRoot already exists
    const existingIdx = eventHooks.findIndex(
      (entry) => entry.matcher === matcher && entry.skillRoot === skillRoot
    );

    let updatedEventHooks;
    if (existingIdx >= 0) {
      // Append to existing matcher entry
      updatedEventHooks = [...eventHooks];
      const existing = updatedEventHooks[existingIdx];
      updatedEventHooks[existingIdx] = {
        matcher: existing.matcher,
        skillRoot: existing.skillRoot,
        hooks: [...existing.hooks, { hook, onHookSuccess }],
      };
    } else {
      // Add new matcher entry
      updatedEventHooks = [
        ...eventHooks,
        { matcher, skillRoot, hooks: [{ hook, onHookSuccess }] },
      ];
    }

    const updatedHooks = { ...sessionData.hooks, [eventName]: updatedEventHooks };
    return {
      ...state,
      sessionHooks: {
        ...state.sessionHooks,
        [sessionId]: { hooks: updatedHooks },
      },
    };
  });
}

/**
 * Remove a hook from the session registry.
 * cli.js ~299389 (eX4)
 */
function removeSessionHook(setAppState, sessionId, eventName, hookToRemove) {
  setAppState((state) => {
    const sessionData = state.sessionHooks[sessionId];
    if (!sessionData) return state;

    const eventHooks = (sessionData.hooks[eventName] || [])
      .map((entry) => {
        const remaining = entry.hooks.filter((h) => !isMatchingHook(h.hook, hookToRemove));
        return remaining.length > 0 ? { ...entry, hooks: remaining } : null;
      })
      .filter((entry) => entry !== null);

    const updatedHooks = eventHooks.length > 0
      ? { ...sessionData.hooks, [eventName]: eventHooks }
      : { ...sessionData.hooks };

    if (eventHooks.length === 0) delete updatedHooks[eventName];

    return {
      ...state,
      sessionHooks: {
        ...state.sessionHooks,
        [sessionId]: { ...sessionData, hooks: updatedHooks },
      },
    };
  });
}

/**
 * Clear all hooks for a session.
 * cli.js ~299469 (cG6)
 */
function clearSessionHooks(setAppState, sessionId) {
  setAppState((state) => {
    const sessionHooks = { ...state.sessionHooks };
    delete sessionHooks[sessionId];
    return { ...state, sessionHooks };
  });
}

// =============================================================================
// 12. PLUGIN HOOK LOADING
// =============================================================================

/**
 * Load hooks from enabled plugins.
 * Merges hooks from each plugin's manifest into a unified registry.
 *
 * cli.js ~269285 (_g — loadPluginHooks, memoized)
 *
 * Plugin hooks are discovered from:
 * 1. <plugin>/hooks/hooks.json — Standard hook file
 * 2. Manifest "hooks" field — Inline or path reference
 *
 * Each plugin's hooks are namespaced with pluginRoot and pluginId
 * for traceability and managed-mode filtering.
 */
async function loadPluginHooks() {
  const { enabled: enabledPlugins } = await getEnabledPlugins();

  // Initialize empty hook registry
  const registry = {};
  for (const event of HOOK_EVENT_NAMES) registry[event] = [];

  for (const plugin of enabledPlugins) {
    if (!plugin.hooksConfig) continue;
    const pluginHooks = extractPluginHooks(plugin);
    for (const event of Object.keys(pluginHooks)) {
      registry[event].push(...pluginHooks[event]);
    }
  }

  // Store in global hook cache
  setPluginHookCache(registry);

  const totalHooks = Object.values(registry).reduce(
    (sum, matchers) => sum + matchers.reduce((s, m) => s + m.hooks.length, 0),
    0
  );
  console.log(`Registered ${totalHooks} hooks from ${enabledPlugins.length} plugins`);
}

/**
 * Extract hooks from a single plugin manifest.
 * cli.js ~269213 (ea9)
 */
function extractPluginHooks(plugin) {
  const result = {};
  for (const event of HOOK_EVENT_NAMES) result[event] = [];

  if (!plugin.hooksConfig) return result;

  for (const [event, matchers] of Object.entries(plugin.hooksConfig)) {
    if (!result[event]) continue;
    for (const matcher of matchers) {
      if (matcher.hooks.length > 0) {
        result[event].push({
          matcher: matcher.matcher,
          hooks: matcher.hooks,
          pluginRoot: plugin.path,
          pluginName: plugin.name,
          pluginId: plugin.source,
        });
      }
    }
  }
  return result;
}

// =============================================================================
// 13. SETTINGS HOOKS SCHEMA
// =============================================================================

/**
 * Settings that control hook behavior:
 * cli.js ~127294-127330
 *
 * hooks: Record<HookEventName, HookMatcherEntry[]>
 *   The main hooks configuration
 *
 * disableAllHooks: boolean
 *   When true, disables all hook and statusLine execution
 *
 * managedHooksOnly: boolean
 *   When true (in managed settings), only hooks from managed/policy settings run.
 *   User, project, and local hooks are ignored.
 *
 * allowedHookUrls: string[]
 *   Allowlist of URL patterns for HTTP hooks. Supports * wildcard.
 *   When set, HTTP hooks with non-matching URLs are blocked.
 *   If undefined, all URLs are allowed.
 *   If empty array, no HTTP hooks are allowed.
 *
 * allowedHookEnvVars: string[]
 *   Allowlist of env var names HTTP hooks may interpolate in headers.
 *   Each hook's effective allowedEnvVars is the intersection with this list.
 *   If undefined, no restriction. Arrays merge across settings sources.
 */

// =============================================================================
// PLACEHOLDER FUNCTIONS
// =============================================================================

/** @private */ function getBaseHookInput(mode, sessionId) { return { session_id: sessionId || "", cwd: process.cwd() }; }
/** @private */ function generateId() { return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`; }
/** @private */ function getHookDescription(hook) { return hook.command || hook.prompt || hook.url || "hook"; }
/** @private */ function createHookAttachment(data) { return { type: "attachment", attachment: data }; }
/** @private */ function formatBlockingError(hookName, error) { return `${hookName} hook error: ${error.blockingError}`; }
/** @private */ function combineSignals(a, b) { return { signal: a, cleanup: () => {} }; }
/** @private */ function isHooksDisabled() { return false; }
/** @private */ function isSimpleMode() { return false; }
/** @private */ function isWorkspaceTrustNotAccepted() { return false; }
/** @private */ function getMainSessionId() { return "main"; }
/** @private */ function getTranscriptPath(agentId) { return ""; }
/** @private */ function isMatchingHook(a, b) { return a === b; }
/** @private */ function getMergedHooks(appState, sessionId) { return {}; }
/** @private */ function setPluginHookCache(registry) { }
/** @private */ async function getEnabledPlugins() { return { enabled: [] }; }
/** @private */ async function executeCallbackHook() { return {}; }
/** @private */ async function executeFunctionHook() { return {}; }
/** @private */ async function executePromptHook() { return {}; }
/** @private */ async function executeAgentHook() { return {}; }
/** @private */ async function executeHttpHook() { return {}; }
/** @private */ async function executeCommandHook() { return {}; }

// =============================================================================
// EXPORTS
// =============================================================================

module.exports = {
  // Event types
  HOOK_EVENT_NAMES,

  // Constants
  DEFAULT_HOOK_TIMEOUT_MS,

  // Matching
  matchesPattern,
  getMatchingHooks,
  getToolAliases,

  // Execution
  executeHooks,
  executePreToolHooks,
  executePostToolHooks,
  executePostToolFailureHooks,
  executePermissionRequestHooks,
  executeUserPromptSubmitHooks,
  executeSessionStartHooks,
  executeStopHooks,

  // Permission integration
  processPreToolHookResults,

  // Registration
  registerFrontmatterHooks,
  registerSessionHook,
  removeSessionHook,
  clearSessionHooks,

  // Plugin hooks
  loadPluginHooks,
  extractPluginHooks,
};
