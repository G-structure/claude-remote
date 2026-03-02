/**
 * Claude Code Permission System — Deobfuscated
 *
 * Extracted from cli.js (600k lines, minified/obfuscated).
 * This file documents the full permission engine: modes, rule matching,
 * tool-level permission checks, file-pattern enforcement, plan mode,
 * sandbox configuration, and permission persistence.
 *
 * Source locations reference line numbers in the original cli.js.
 */

// =============================================================================
// 1. PERMISSION MODES
// =============================================================================

/**
 * All external permission modes visible to users.
 * Stored in settings as `permissionMode`.
 *
 * @enum {string}
 * cli.js ~125454
 */
const EXTERNAL_PERMISSION_MODES = [
  "acceptEdits",       // Auto-accept file edits within working directory
  "bypassPermissions", // Auto-accept ALL tool use (requires allowDangerouslySkipPermissions)
  "default",           // Standard behavior — prompt for dangerous operations
  "dontAsk",           // Never prompt — deny if not pre-approved
  "plan",              // Analysis/planning only — no actual tool execution
];

/**
 * Internal modes extend external modes (currently no additional internal-only modes).
 * cli.js ~125455
 */
const INTERNAL_PERMISSION_MODES = [...EXTERNAL_PERMISSION_MODES];

/** Alias used throughout the codebase */
const PERMISSION_MODES = INTERNAL_PERMISSION_MODES;

/**
 * Mode metadata — titles, symbols, colors used in the TUI.
 * cli.js ~125488-125525
 *
 * @type {Record<string, {title: string, shortTitle: string, symbol: string, color: string, external: string}>}
 */
const PERMISSION_MODE_CONFIG = {
  default: {
    title: "Default",
    shortTitle: "Default",
    symbol: "",
    color: "text",
    external: "default",
  },
  plan: {
    title: "Plan Mode",
    shortTitle: "Plan",
    symbol: "\u23F8",         // pause symbol
    color: "planMode",
    external: "plan",
  },
  acceptEdits: {
    title: "Accept edits",
    shortTitle: "Accept",
    symbol: "\u23F5\u23F5",   // double play
    color: "autoAccept",
    external: "acceptEdits",
  },
  bypassPermissions: {
    title: "Bypass Permissions",
    shortTitle: "Bypass",
    symbol: "\u23F5\u23F5",
    color: "error",
    external: "bypassPermissions",
  },
  dontAsk: {
    title: "Don't Ask",
    shortTitle: "DontAsk",
    symbol: "\u23F5\u23F5",
    color: "error",
    external: "dontAsk",
  },
};

/**
 * Get config for a given mode. Falls back to 'default'.
 * cli.js ~125461 (A51)
 *
 * @param {string} mode
 * @returns {object}
 */
function getModeConfig(mode) {
  return PERMISSION_MODE_CONFIG[mode] ?? PERMISSION_MODE_CONFIG.default;
}

/**
 * Get external mode name for a given mode.
 * cli.js ~125464 (fa)
 */
function getExternalModeName(mode) {
  return getModeConfig(mode).external;
}

/**
 * Normalize a mode string — if it's not a valid mode, return "default".
 * cli.js ~125467 (Nh)
 */
function normalizePermissionMode(mode) {
  return PERMISSION_MODES.includes(mode) ? mode : "default";
}

/**
 * Check if mode is "default" (or undefined).
 * cli.js ~125473 (h_7)
 */
function isDefaultMode(mode) {
  return mode === "default" || mode === undefined;
}

// =============================================================================
// 2. TOOL PERMISSION CONTEXT — The runtime permission state
// =============================================================================

/**
 * Creates the default ToolPermissionContext. This is the runtime state that
 * tracks the current mode, always-allow/deny/ask rules, and working directories.
 *
 * cli.js ~153319 ($X)
 *
 * @returns {ToolPermissionContext}
 *
 * @typedef {Object} ToolPermissionContext
 * @property {string} mode - Current permission mode
 * @property {Map<string, {path: string, source: string}>} additionalWorkingDirectories
 * @property {Record<string, string[]>} alwaysAllowRules - Keyed by source
 * @property {Record<string, string[]>} alwaysDenyRules  - Keyed by source
 * @property {Record<string, string[]>} alwaysAskRules   - Keyed by source
 * @property {boolean} isBypassPermissionsModeAvailable
 * @property {boolean} [shouldAvoidPermissionPrompts] - Set for async/non-interactive agents
 * @property {boolean} [awaitAutomatedChecksBeforeDialog] - Wait for hook checks before showing dialog
 */
function createDefaultToolPermissionContext() {
  return {
    mode: "default",
    additionalWorkingDirectories: new Map(),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable: false,
  };
}

// =============================================================================
// 3. PERMISSION RULE FORMAT
// =============================================================================

/**
 * Permission rules are stored as strings in the format:
 *   "ToolName"            — matches entire tool
 *   "ToolName(pattern)"   — matches tool with file/content pattern
 *   "mcp__server__tool"   — matches MCP tool
 *
 * Parentheses in patterns must be escaped with backslash.
 *
 * Examples:
 *   "Edit"                        — allow/deny all Edit operations
 *   "Edit(/src/**)"               — allow/deny Edit for files under /src/
 *   "Bash(npm test)"              — allow/deny Bash when command starts with "npm test"
 *   "WebFetch(domain:github.com)" — allow/deny WebFetch for github.com
 *   "mcp__myserver__*"            — allow/deny all tools from MCP server "myserver"
 */

/**
 * Parse a rule string into { toolName, ruleContent? }.
 * cli.js ~125551 (KX)
 *
 * @param {string} ruleString - e.g. "Edit(/src/**)"
 * @returns {{ toolName: string, ruleContent?: string }}
 */
function parsePermissionRule(ruleString) {
  const openIdx = findUnescapedChar(ruleString, "(");
  if (openIdx === -1) return { toolName: normalizeToolName(ruleString) };

  const closeIdx = findUnescapedCharReverse(ruleString, ")");
  if (closeIdx === -1 || closeIdx <= openIdx) return { toolName: normalizeToolName(ruleString) };
  if (closeIdx !== ruleString.length - 1) return { toolName: normalizeToolName(ruleString) };

  const name = ruleString.substring(0, openIdx);
  const content = ruleString.substring(openIdx + 1, closeIdx);

  if (!name) return { toolName: normalizeToolName(ruleString) };
  if (content === "" || content === "*") return { toolName: normalizeToolName(name) };

  return { toolName: normalizeToolName(name), ruleContent: unescapeParens(content) };
}

/**
 * Serialize a parsed rule back to string form.
 * cli.js ~125564 (v5)
 */
function serializePermissionRule(parsed) {
  if (!parsed.ruleContent) return parsed.toolName;
  return `${parsed.toolName}(${escapeParens(parsed.ruleContent)})`;
}

/**
 * Tool name aliases — normalize known aliases to canonical names.
 * cli.js ~125590 (x_7 / rW)
 */
const TOOL_NAME_ALIASES = {
  Task: "Agent",
  KillShell: "TaskStop",
  AgentOutputTool: "TaskOutput",
  BashOutputTool: "TaskOutput",
};

function normalizeToolName(name) {
  return TOOL_NAME_ALIASES[name] ?? name;
}

function escapeParens(str) {
  return str.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function unescapeParens(str) {
  return str.replace(/\\\(/g, "(").replace(/\\\)/g, ")").replace(/\\\\/g, "\\");
}

function findUnescapedChar(str, ch) {
  for (let i = 0; i < str.length; i++) {
    if (str[i] === ch) {
      let backslashes = 0;
      let j = i - 1;
      while (j >= 0 && str[j] === "\\") { backslashes++; j--; }
      if (backslashes % 2 === 0) return i;
    }
  }
  return -1;
}

function findUnescapedCharReverse(str, ch) {
  for (let i = str.length - 1; i >= 0; i--) {
    if (str[i] === ch) {
      let backslashes = 0;
      let j = i - 1;
      while (j >= 0 && str[j] === "\\") { backslashes++; j--; }
      if (backslashes % 2 === 0) return i;
    }
  }
  return -1;
}

// =============================================================================
// 4. TOOL CATEGORIES FOR PATTERN MATCHING
// =============================================================================

/**
 * Tools that use file path patterns in their permission rules.
 * When a rule like "Edit(/src/**)" is encountered, the ruleContent is
 * matched against the file path the tool is operating on.
 *
 * cli.js ~125638 (mK8)
 */
const FILE_PATTERN_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "NotebookRead",
  "NotebookEdit",
];

/**
 * Tools that use command prefix matching in their permission rules.
 * When a rule like "Bash(npm test)" is encountered, the ruleContent is
 * matched against the command string as a prefix.
 *
 * cli.js ~125647
 */
const BASH_PREFIX_TOOLS = ["Bash"];

/**
 * Tools with custom validation logic for rule content format.
 * cli.js ~125648
 */
const CUSTOM_VALIDATION_TOOLS = {
  WebSearch: (ruleContent) => {
    if (ruleContent.includes("*") || ruleContent.includes("?")) {
      return { valid: false, error: "WebSearch does not support wildcards" };
    }
    return { valid: true };
  },
  WebFetch: (ruleContent) => {
    if (ruleContent.includes("://") || ruleContent.startsWith("http")) {
      return { valid: false, error: "WebFetch permissions use domain format, not URLs" };
    }
    if (!ruleContent.startsWith("domain:")) {
      return { valid: false, error: 'WebFetch permissions must use "domain:" prefix' };
    }
    return { valid: true };
  },
};

function isFilePatternTool(toolName) {
  return FILE_PATTERN_TOOLS.includes(toolName);
}

function isBashPrefixTool(toolName) {
  return BASH_PREFIX_TOOLS.includes(toolName);
}

// =============================================================================
// 5. SETTINGS SOURCES (where rules come from)
// =============================================================================

/**
 * Settings sources in priority order (low to high for overrides).
 * cli.js ~125434 (ZN)
 */
const SETTINGS_SOURCES = [
  "userSettings",      // ~/.claude/settings.json
  "projectSettings",   // <project>/.claude/settings.json
  "localSettings",     // <project>/.claude/settings.local.json
  "flagSettings",      // Feature flags from Statsig
  "policySettings",    // Enterprise/managed policy
];

/**
 * All sources that can contain permission rules, including runtime sources.
 * cli.js ~529186 (Jc8)
 */
const ALL_RULE_SOURCES = [
  ...SETTINGS_SOURCES,
  "cliArg",    // --allowedTools CLI argument
  "command",   // /permissions command at runtime
  "session",   // Session-scoped rules (user accepts during dialog)
];

/**
 * Sources that support user-editable persistence (can write to disk).
 * cli.js ~153440 (QI5)
 */
const EDITABLE_SETTINGS_SOURCES = ["userSettings", "projectSettings", "localSettings"];

/**
 * Rule behavior types.
 * cli.js ~153439 (gI5)
 */
const RULE_BEHAVIORS = ["allow", "deny", "ask"];

// =============================================================================
// 6. PERMISSION CONTEXT UPDATE OPERATIONS
// =============================================================================

/**
 * Apply a single permission update to a ToolPermissionContext.
 * This is the core state reducer for the permission system.
 *
 * cli.js ~153454 (a2)
 *
 * @param {ToolPermissionContext} context
 * @param {PermissionUpdate} update
 * @returns {ToolPermissionContext}
 *
 * @typedef {Object} PermissionUpdate
 * @property {"setMode"|"addRules"|"replaceRules"|"addDirectories"|"removeRules"|"removeDirectories"} type
 * @property {string} [mode] - For setMode
 * @property {Array<{toolName: string, ruleContent?: string}>} [rules] - For addRules/replaceRules/removeRules
 * @property {"allow"|"deny"|"ask"} [behavior] - For rule operations
 * @property {string} [destination] - Source identifier (e.g. "session", "localSettings")
 * @property {string[]} [directories] - For addDirectories/removeDirectories
 */
function applyPermissionUpdate(context, update) {
  switch (update.type) {
    case "setMode":
      return { ...context, mode: update.mode };

    case "addRules": {
      const serialized = update.rules.map(serializePermissionRule);
      const ruleKey =
        update.behavior === "allow" ? "alwaysAllowRules" :
        update.behavior === "deny"  ? "alwaysDenyRules" :
                                      "alwaysAskRules";
      return {
        ...context,
        [ruleKey]: {
          ...context[ruleKey],
          [update.destination]: [
            ...(context[ruleKey][update.destination] || []),
            ...serialized,
          ],
        },
      };
    }

    case "replaceRules": {
      const serialized = update.rules.map(serializePermissionRule);
      const ruleKey =
        update.behavior === "allow" ? "alwaysAllowRules" :
        update.behavior === "deny"  ? "alwaysDenyRules" :
                                      "alwaysAskRules";
      return {
        ...context,
        [ruleKey]: { ...context[ruleKey], [update.destination]: serialized },
      };
    }

    case "addDirectories": {
      const dirs = new Map(context.additionalWorkingDirectories);
      for (const dir of update.directories) {
        dirs.set(dir, { path: dir, source: update.destination });
      }
      return { ...context, additionalWorkingDirectories: dirs };
    }

    case "removeRules": {
      const toRemove = new Set(update.rules.map(serializePermissionRule));
      const ruleKey =
        update.behavior === "allow" ? "alwaysAllowRules" :
        update.behavior === "deny"  ? "alwaysDenyRules" :
                                      "alwaysAskRules";
      const existing = context[ruleKey][update.destination] || [];
      const filtered = existing.filter((r) => !toRemove.has(r));
      return {
        ...context,
        [ruleKey]: { ...context[ruleKey], [update.destination]: filtered },
      };
    }

    case "removeDirectories": {
      const dirs = new Map(context.additionalWorkingDirectories);
      for (const dir of update.directories) dirs.delete(dir);
      return { ...context, additionalWorkingDirectories: dirs };
    }

    default:
      return context;
  }
}

/**
 * Apply multiple updates sequentially.
 * cli.js ~153529 (VN)
 */
function applyPermissionUpdates(context, updates) {
  let result = context;
  for (const update of updates) {
    result = applyPermissionUpdate(result, update);
  }
  return result;
}

// =============================================================================
// 7. RULE COLLECTION — Gathering rules from all sources
// =============================================================================

/**
 * Collect all "allow" rules from every source.
 * cli.js ~528793 (HN6)
 *
 * @param {ToolPermissionContext} context
 * @returns {Array<{source: string, ruleBehavior: "allow", ruleValue: {toolName: string, ruleContent?: string}}>}
 */
function collectAllowRules(context) {
  return ALL_RULE_SOURCES.flatMap((source) =>
    (context.alwaysAllowRules[source] || []).map((ruleStr) => ({
      source,
      ruleBehavior: "allow",
      ruleValue: parsePermissionRule(ruleStr),
    }))
  );
}

/**
 * Collect all "deny" rules from every source.
 * cli.js ~528842 (fi)
 */
function collectDenyRules(context) {
  return ALL_RULE_SOURCES.flatMap((source) =>
    (context.alwaysDenyRules[source] || []).map((ruleStr) => ({
      source,
      ruleBehavior: "deny",
      ruleValue: parsePermissionRule(ruleStr),
    }))
  );
}

/**
 * Collect all "ask" rules from every source.
 * cli.js ~528851 (jN6)
 */
function collectAskRules(context) {
  return ALL_RULE_SOURCES.flatMap((source) =>
    (context.alwaysAskRules[source] || []).map((ruleStr) => ({
      source,
      ruleBehavior: "ask",
      ruleValue: parsePermissionRule(ruleStr),
    }))
  );
}

// =============================================================================
// 8. RULE MATCHING — Does a rule match a tool?
// =============================================================================

/**
 * Check if a rule matches a tool (without content/pattern — bare tool match).
 * Handles MCP wildcard matching (e.g. mcp__server__* matches any tool on that server).
 *
 * cli.js ~528860 (Dc8)
 *
 * @param {object} tool - Tool definition with .name and optional .mcpInfo
 * @param {object} rule - { ruleValue: { toolName, ruleContent? }, ... }
 * @returns {boolean}
 */
function ruleMatchesTool(tool, rule) {
  // Rules with ruleContent are pattern rules, not bare tool rules
  if (rule.ruleValue.ruleContent !== undefined) return false;

  const toolIdentifier = getToolIdentifier(tool);

  // Direct match
  if (rule.ruleValue.toolName === toolIdentifier) return true;

  // MCP wildcard match: mcp__server__* matches any tool from that server
  const ruleAsServer = parseMcpToolName(rule.ruleValue.toolName);
  const toolAsServer = parseMcpToolName(toolIdentifier);
  return (
    ruleAsServer !== null &&
    toolAsServer !== null &&
    (ruleAsServer.toolName === undefined || ruleAsServer.toolName === "*") &&
    ruleAsServer.serverName === toolAsServer.serverName
  );
}

/**
 * Get the canonical identifier for a tool.
 * For MCP tools: "mcp__<server>__<tool>"
 * For built-in tools: just the tool name.
 *
 * cli.js ~125612 (ph6)
 */
function getToolIdentifier(tool) {
  if (tool.mcpInfo) {
    return `mcp__${sanitizeName(tool.mcpInfo.serverName)}__${sanitizeName(tool.mcpInfo.toolName)}`;
  }
  return tool.name;
}

/**
 * Parse an MCP tool identifier like "mcp__server__tool".
 * cli.js ~125599 (wk)
 *
 * @returns {{ serverName: string, toolName?: string } | null}
 */
function parseMcpToolName(name) {
  const parts = name.split("__");
  const [prefix, server, ...rest] = parts;
  if (prefix !== "mcp" || !server) return null;
  return {
    serverName: server,
    toolName: rest.length > 0 ? rest.join("__") : undefined,
  };
}

function sanitizeName(name) {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

// =============================================================================
// 9. FINDING MATCHING RULES FOR A TOOL
// =============================================================================

/**
 * Find the first "allow" rule that matches a tool (bare match, no pattern).
 * cli.js ~528873 (jGq)
 */
function findMatchingAllowRule(context, tool) {
  return collectAllowRules(context).find((rule) => ruleMatchesTool(tool, rule)) || null;
}

/**
 * Find the first "deny" rule that matches a tool (bare match).
 * cli.js ~528876 (lJz)
 */
function findMatchingDenyRule(context, tool) {
  return collectDenyRules(context).find((rule) => ruleMatchesTool(tool, rule)) || null;
}

/**
 * Find the first "ask" rule that matches a tool (bare match).
 * cli.js ~528879 (iJz)
 */
function findMatchingAskRule(context, tool) {
  return collectAskRules(context).find((rule) => ruleMatchesTool(tool, rule)) || null;
}

// =============================================================================
// 10. FILE-LEVEL PERMISSION MATCHING (for Edit, Read, Write, etc.)
// =============================================================================

/**
 * Collect all pattern-based rules for a specific tool and behavior.
 * Used for file path matching with glob patterns.
 *
 * cli.js ~528895 (Xc8)
 *
 * @param {ToolPermissionContext} context
 * @param {string} toolIdentifier - Canonical tool name (e.g. "Edit")
 * @param {"allow"|"deny"|"ask"} behavior
 * @returns {Map<string, {source: string, ruleValue: object, ruleBehavior: string}>}
 */
function collectPatternRulesForTool(context, toolIdentifier, behavior) {
  const result = new Map();
  let allRules;

  switch (behavior) {
    case "allow": allRules = collectAllowRules(context); break;
    case "deny":  allRules = collectDenyRules(context);  break;
    case "ask":   allRules = collectAskRules(context);   break;
  }

  for (const rule of allRules) {
    if (
      rule.ruleValue.toolName === toolIdentifier &&
      rule.ruleValue.ruleContent !== undefined &&
      rule.ruleBehavior === behavior
    ) {
      result.set(rule.ruleValue.ruleContent, rule);
    }
  }
  return result;
}

/**
 * Check if a specific file path matches a pattern rule for a tool.
 * Uses .gitignore-style pattern matching (via the `ignore` npm package).
 *
 * cli.js ~537599 (IM)
 *
 * @param {string} filePath - Absolute file path
 * @param {ToolPermissionContext} context
 * @param {"read"|"edit"} operation - "read" for Read tool, "edit" for Edit/Write
 * @param {"allow"|"deny"|"ask"} behavior
 * @returns {object|null} - The matching rule, or null
 */
function findMatchingFileRule(filePath, context, operation, behavior) {
  // Normalize path
  const normalizedPath = normalizePath(filePath);

  // Get pattern rules grouped by root directory
  const patternsByRoot = collectPatternRulesByRoot(context, operation, behavior);

  for (const [rootPath, patterns] of patternsByRoot.entries()) {
    // Remove trailing /** from patterns for directory matching
    const adjustedPatterns = Array.from(patterns.keys()).map((p) => {
      return p.endsWith("/**") ? p.slice(0, -3) : p;
    });

    // Use .gitignore-style matcher
    const matcher = createIgnoreMatcher().add(adjustedPatterns);

    // Get relative path from root
    const relativePath = getRelativePath(rootPath ?? getWorkingDir(), normalizedPath);
    if (relativePath.startsWith(`..${PATH_SEP}`)) continue;
    if (!relativePath) continue;

    const testResult = matcher.test(relativePath);
    if (testResult.ignored && testResult.rule) {
      // Found a match — return the associated rule
      const pattern = testResult.rule.pattern;
      const fullPattern = pattern + "/**";
      return patterns.get(fullPattern) ?? patterns.get(pattern) ?? null;
    }
  }
  return null;
}

/**
 * Quick check: is a file path denied for reading?
 * cli.js ~290948 (fG6)
 */
function isFileReadDenied(filePath, context) {
  return findMatchingFileRule(filePath, context, "read", "deny") !== null;
}

// =============================================================================
// 11. WORKING DIRECTORY CHECKS
// =============================================================================

/**
 * Get all allowed working directories (main + additional).
 * cli.js ~537490 (EM6)
 */
function getAllWorkingDirectories(context) {
  return new Set([getWorkingDir(), ...context.additionalWorkingDirectories.keys()]);
}

/**
 * Check if a file path is within any allowed working directory.
 * cli.js ~537493 (dI)
 *
 * @param {string} filePath
 * @param {ToolPermissionContext} context
 * @returns {boolean}
 */
function isWithinWorkingDirectories(filePath, context) {
  const resolvedPaths = resolveSymlinks(filePath);
  return resolvedPaths.every((resolved) =>
    Array.from(getAllWorkingDirectories(context)).some((dir) =>
      isSubpath(resolved, dir)
    )
  );
}

/**
 * Check if childPath is a sub-path of parentPath.
 * Handles macOS /private/var symlink normalization.
 *
 * cli.js ~537496 (hs)
 */
function isSubpath(childPath, parentPath) {
  const normChild = normalizePath(childPath)
    .replace(/^\/private\/var\//, "/var/")
    .replace(/^\/private\/tmp(\/|$)/, "/tmp$1");
  const normParent = normalizePath(parentPath)
    .replace(/^\/private\/var\//, "/var/")
    .replace(/^\/private\/tmp(\/|$)/, "/tmp$1");

  const relative = getRelativePath(normParent, normChild);
  if (relative === "") return true;            // Same directory
  if (isAbsolutePath(relative)) return false;  // Different root
  return !PATH_MODULE.isAbsolute(relative);
}

// =============================================================================
// 12. THE MAIN PERMISSION CHECK FLOW
// =============================================================================

/**
 * Core permission check for a tool invocation (non-file tools).
 * This is the primary entry point called before every tool execution.
 *
 * cli.js ~528966 (rJz)
 *
 * FLOW:
 * 1. Check for matching "allow" rule -> allow
 * 2. Check for matching "deny" rule -> deny
 * 3. Check for matching "ask" rule -> ask (unless sandbox auto-allow applies)
 * 4. Call tool's own checkPermissions() method
 * 5. If tool returns deny -> deny
 * 6. If tool requires user interaction and says ask -> ask
 * 7. If explicit "ask" rule -> ask
 * 8. Check mode: bypassPermissions or plan+bypass -> allow
 * 9. Re-check "allow" rules (may have changed) -> allow
 * 10. Default: ask (or passthrough from tool's checkPermissions)
 *
 * @param {object} tool - Tool definition
 * @param {any} toolInput - The input to the tool
 * @param {object} toolUseContext - Runtime context
 * @param {string} toolUseId - ID of this tool use
 * @param {string} [permissionMode] - Override mode
 * @returns {Promise<PermissionDecision>}
 *
 * @typedef {Object} PermissionDecision
 * @property {"allow"|"deny"|"ask"} behavior
 * @property {string} [message]
 * @property {any} [updatedInput] - Modified input (e.g. after hook)
 * @property {object} [decisionReason]
 * @property {Array} [suggestions] - Suggested permission updates
 */
async function checkToolPermissions(tool, toolInput, toolUseContext, toolUseId, permissionMode) {
  const appState = await toolUseContext.getAppState();

  // Step 1: Check bare "allow" rules
  const allowRule = findMatchingAllowRule(appState.toolPermissionContext, tool);
  if (allowRule) {
    return {
      behavior: "allow",
      updatedInput: toolInput,
      decisionReason: { type: "rule", rule: allowRule },
    };
  }

  // Step 2: Check bare "deny" rules
  const denyRule = findMatchingDenyRule(appState.toolPermissionContext, tool);
  if (denyRule) {
    return {
      behavior: "deny",
      decisionReason: { type: "rule", rule: denyRule },
      message: `Permission to use ${tool.name} has been denied.`,
    };
  }

  // Step 3: Check "ask" rules (unless sandbox auto-allows Bash)
  const askRule = findMatchingAskRule(appState.toolPermissionContext, tool);
  if (askRule) {
    // Special case: sandboxed Bash commands can skip ask rules
    const isSandboxedBash =
      tool.name === "Bash" &&
      isSandboxingEnabled() &&
      isAutoAllowBashIfSandboxedEnabled() &&
      isCommandSandboxed(toolInput);

    if (!isSandboxedBash) {
      return {
        behavior: "ask",
        decisionReason: { type: "rule", rule: askRule },
        message: buildPermissionMessage(tool.name),
      };
    }
  }

  // Step 4: Call the tool's own checkPermissions method
  let toolDecision = { behavior: "passthrough", message: buildPermissionMessage(tool.name) };
  try {
    const parsedInput = tool.inputSchema.parse(toolInput);
    toolDecision = await tool.checkPermissions(parsedInput, toolUseContext);
  } catch (err) {
    // Abort and rate limit errors propagate
    if (isAbortError(err) || isRateLimitError(err)) throw err;
    // Other errors are logged but don't block
    logError(err);
  }

  // Step 5: Tool says deny -> deny
  if (toolDecision?.behavior === "deny") return toolDecision;

  // Step 6: Tool requires user interaction and says ask -> ask
  if (tool.requiresUserInteraction?.() && toolDecision?.behavior === "ask") {
    return toolDecision;
  }

  // Step 7: Explicit "ask" rule matched -> ask
  if (
    toolDecision?.behavior === "ask" &&
    toolDecision.decisionReason?.type === "rule" &&
    toolDecision.decisionReason.rule.ruleBehavior === "ask"
  ) {
    return toolDecision;
  }

  // Step 8: Check bypassPermissions or plan+bypass mode
  const updatedState = await toolUseContext.getAppState();
  if (
    updatedState.toolPermissionContext.mode === "bypassPermissions" ||
    (updatedState.toolPermissionContext.mode === "plan" &&
     updatedState.toolPermissionContext.isBypassPermissionsModeAvailable)
  ) {
    return {
      behavior: "allow",
      updatedInput: getUpdatedInputOrDefault(toolDecision, toolInput),
      decisionReason: { type: "mode", mode: updatedState.toolPermissionContext.mode },
    };
  }

  // Step 9: Re-check allow rules (context may have changed)
  const allowRuleAgain = findMatchingAllowRule(updatedState.toolPermissionContext, tool);
  if (allowRuleAgain) {
    return {
      behavior: "allow",
      updatedInput: getUpdatedInputOrDefault(toolDecision, toolInput),
      decisionReason: { type: "rule", rule: allowRuleAgain },
    };
  }

  // Step 10: Default — convert passthrough to ask
  return toolDecision.behavior === "passthrough"
    ? { ...toolDecision, behavior: "ask", message: buildPermissionMessage(tool.name, toolDecision.decisionReason) }
    : toolDecision;
}

/**
 * Top-level permission gateway that wraps checkToolPermissions with
 * mode-specific behavior for dontAsk and shouldAvoidPermissionPrompts.
 *
 * cli.js ~529125 (GD)
 *
 * @param {object} tool
 * @param {any} toolInput
 * @param {object} toolUseContext
 * @param {string} toolUseId
 * @param {string} permissionMode
 * @returns {Promise<PermissionDecision>}
 */
async function resolvePermission(tool, toolInput, toolUseContext, toolUseId, permissionMode) {
  const decision = await checkToolPermissions(tool, toolInput, toolUseContext, toolUseId, permissionMode);

  if (decision.behavior === "allow") {
    return decision;
  }

  if (decision.behavior === "ask") {
    const state = await toolUseContext.getAppState();

    // dontAsk mode: deny everything that would be "ask"
    if (state.toolPermissionContext.mode === "dontAsk") {
      return {
        behavior: "deny",
        decisionReason: { type: "mode", mode: "dontAsk" },
        message: `Permission denied for ${tool.name} — dontAsk mode is active.`,
      };
    }

    // Non-interactive context (async agents, subagents): try PermissionRequest hook
    if (state.toolPermissionContext.shouldAvoidPermissionPrompts) {
      const hookResult = await tryPermissionRequestHook(
        tool, toolInput, permissionMode, toolUseContext,
        state.toolPermissionContext.mode, decision.suggestions
      );
      if (hookResult) return hookResult;

      return {
        behavior: "deny",
        decisionReason: {
          type: "asyncAgent",
          reason: "Permission prompts are not available in this context",
        },
        message: `Permission denied for ${tool.name} — prompts unavailable in async context.`,
      };
    }
  }

  return decision;
}

function getUpdatedInputOrDefault(decision, defaultInput) {
  return ("updatedInput" in decision ? decision.updatedInput : undefined) ?? defaultInput;
}

// =============================================================================
// 13. READ PERMISSION CHECK (for Read tool)
// =============================================================================

/**
 * Full permission check for file read operations.
 * cli.js ~537623 (ye)
 *
 * ORDER OF CHECKS:
 * 1. UNC path detection -> ask
 * 2. Suspicious Windows path patterns -> ask
 * 3. Read deny rules (file pattern match) -> deny
 * 4. Read ask rules (file pattern match) -> ask
 * 5. Edit permission check (piggybacks on write rules) -> allow if write allowed
 * 6. Working directory check -> allow if within working dirs
 * 7. Special path checks (session files, project dirs) -> allow
 * 8. Read allow rules (file pattern match) -> allow
 * 9. Default: ask
 */
async function checkReadPermission(tool, toolInput, context) {
  if (typeof tool.getPath !== "function") {
    return {
      behavior: "ask",
      message: `Claude requested permissions to use ${tool.name}, but you haven't granted it yet.`,
    };
  }

  const filePath = tool.getPath(toolInput);
  const resolvedPaths = resolveSymlinks(filePath);

  // 1. UNC path detection
  for (const p of resolvedPaths) {
    if (p.startsWith("\\\\") || p.startsWith("//")) {
      return {
        behavior: "ask",
        message: `Path ${filePath} appears to be a UNC path that could access network resources.`,
        decisionReason: { type: "other", reason: "UNC path detected" },
      };
    }
  }

  // 2. Suspicious Windows patterns
  for (const p of resolvedPaths) {
    if (hasSuspiciousWindowsPattern(p)) {
      return {
        behavior: "ask",
        message: `Path ${filePath} contains suspicious Windows path patterns.`,
        decisionReason: { type: "other", reason: "Suspicious Windows path patterns" },
      };
    }
  }

  // 3. Read deny rules
  for (const p of resolvedPaths) {
    const denyRule = findMatchingFileRule(p, context, "read", "deny");
    if (denyRule) {
      return {
        behavior: "deny",
        message: `Permission to read ${filePath} has been denied.`,
        decisionReason: { type: "rule", rule: denyRule },
      };
    }
  }

  // 4. Read ask rules
  for (const p of resolvedPaths) {
    const askRule = findMatchingFileRule(p, context, "read", "ask");
    if (askRule) {
      return {
        behavior: "ask",
        message: `Claude requested permissions to read from ${filePath}.`,
        decisionReason: { type: "rule", rule: askRule },
      };
    }
  }

  // 5. Edit permission check (if file has write permission, reading is OK)
  const editDecision = checkEditPermission(tool, toolInput, context);
  if (editDecision.behavior === "allow") return editDecision;

  // 6. Working directory check
  if (isWithinWorkingDirectories(filePath, context)) {
    return {
      behavior: "allow",
      updatedInput: toolInput,
      decisionReason: { type: "mode", mode: "default" },
    };
  }

  // 7. Special path checks (session files, plan files, etc.)
  // (handled by $x8 in cli.js)

  // 8. Read allow rules
  const allowRule = findMatchingFileRule(filePath, context, "read", "allow");
  if (allowRule) {
    return {
      behavior: "allow",
      updatedInput: toolInput,
      decisionReason: { type: "rule", rule: allowRule },
    };
  }

  // 9. Default: ask
  return {
    behavior: "ask",
    message: `Claude requested permissions to read from ${filePath}, but you haven't granted it yet.`,
    decisionReason: {
      type: "workingDir",
      reason: "Path is outside allowed working directories",
    },
  };
}

// =============================================================================
// 14. EDIT/WRITE PERMISSION CHECK
// =============================================================================

/**
 * Permission check for file edit/write operations.
 * cli.js ~537698 (xz6)
 *
 * ORDER OF CHECKS:
 * 1. Edit deny rules (file pattern match) -> deny
 * 2. Special path checks (plan files, scratchpad, memory) -> allow
 * 3. Edit allow rules from "session" source with special patterns -> allow
 * 4. Sensitive file check (e.g. .env, credentials) -> ask
 * 5. Edit ask rules -> ask
 * 6. acceptEdits mode + within working dirs -> allow
 * 7. Edit allow rules -> allow
 * 8. Default: ask
 */
function checkEditPermission(tool, toolInput, context) {
  if (typeof tool.getPath !== "function") {
    return {
      behavior: "ask",
      message: `Claude requested permissions to use ${tool.name}, but you haven't granted it yet.`,
    };
  }

  const filePath = tool.getPath(toolInput);
  const resolvedPaths = resolveSymlinks(filePath);

  // 1. Edit deny rules
  for (const p of resolvedPaths) {
    const denyRule = findMatchingFileRule(p, context, "edit", "deny");
    if (denyRule) {
      return {
        behavior: "deny",
        message: `Permission to edit ${filePath} has been denied.`,
        decisionReason: { type: "rule", rule: denyRule },
      };
    }
  }

  // 2. Special paths (plan files, scratchpad, agent memory)
  // These are always writable — checked via _x8 in cli.js

  // 3-4. Sensitive file check and session allow rules
  // ...

  // 5. Edit ask rules
  for (const p of resolvedPaths) {
    const askRule = findMatchingFileRule(p, context, "edit", "ask");
    if (askRule) {
      return {
        behavior: "ask",
        message: `Claude requested permissions to write to ${filePath}.`,
        decisionReason: { type: "rule", rule: askRule },
      };
    }
  }

  // 6. acceptEdits mode + within working directories
  if (isWithinWorkingDirectories(filePath, context)) {
    if (context.mode === "acceptEdits") {
      return {
        behavior: "allow",
        updatedInput: toolInput,
        decisionReason: { type: "mode", mode: context.mode },
      };
    }
  }

  // 7. Edit allow rules
  const allowRule = findMatchingFileRule(filePath, context, "edit", "allow");
  if (allowRule) {
    return {
      behavior: "allow",
      updatedInput: toolInput,
      decisionReason: { type: "rule", rule: allowRule },
    };
  }

  // 8. Default: ask
  return {
    behavior: "ask",
    message: `Claude requested permissions to write to ${filePath}, but you haven't granted it yet.`,
  };
}

// =============================================================================
// 15. PLAN MODE SYSTEM
// =============================================================================

/**
 * Plan mode restricts tool execution to read-only/analysis tools.
 *
 * When mode === "plan":
 *   - File write tools are blocked (Edit, Write, NotebookEdit)
 *   - Bash commands are blocked
 *   - The EnterPlanMode tool transitions INTO plan mode (with user consent)
 *   - The ExitPlanMode tool transitions OUT of plan mode (with user approval of plan)
 *
 * Plan mode flow:
 * 1. Agent calls EnterPlanMode -> user approves -> mode set to "plan"
 * 2. Agent explores codebase with Read, Grep, Glob tools
 * 3. Agent writes plan to a plan file
 * 4. Agent calls ExitPlanMode -> user reviews plan -> mode set back to "default"
 *
 * cli.js ~246242 (ExitPlanMode/VG)
 * cli.js ~299085 (EnterPlanMode/pG6)
 * cli.js ~339524 (planModeRequired)
 * cli.js ~448862 (xaY — EnterPlanMode description)
 * cli.js ~446963 (o7q — ExitPlanMode description)
 */

/**
 * When a subagent is configured with `planModeRequired: true`, it:
 * - Starts in plan mode
 * - Must use ExitPlanMode to present its plan
 * - The leader agent approves the plan before implementation begins
 *
 * cli.js ~339524, ~339572
 */

// =============================================================================
// 16. BYPASS PERMISSIONS GATE
// =============================================================================

/**
 * Disable bypass permissions mode (forced by feature flag or settings).
 * If currently in bypassPermissions mode, resets to default.
 *
 * cli.js ~518137 (xf6)
 *
 * @param {ToolPermissionContext} context
 * @returns {ToolPermissionContext}
 */
function disableBypassPermissionsMode(context) {
  let updated = context;
  if (context.mode === "bypassPermissions") {
    updated = applyPermissionUpdate(context, {
      type: "setMode",
      mode: "default",
      destination: "session",
    });
  }
  return { ...updated, isBypassPermissionsModeAvailable: false };
}

/**
 * Check if bypass permissions should be disabled.
 * cli.js ~518132 (jV6)
 *
 * Sources:
 * - Statsig feature gate: tengu_disable_bypass_permissions_mode
 * - Settings: permissions.disableBypassPermissionsMode === "disable"
 */
function shouldDisableBypassPermissions() {
  const featureGateDisabled = checkFeatureGate("tengu_disable_bypass_permissions_mode");
  const settingsDisabled =
    (getSettings() || {}).permissions?.disableBypassPermissionsMode === "disable";
  return featureGateDisabled || settingsDisabled;
}

// =============================================================================
// 17. SANDBOX CONFIGURATION
// =============================================================================

/**
 * Sandbox wraps Bash commands in a restricted execution environment.
 *
 * On macOS: Uses `sandbox-exec` with a Seatbelt profile (TrustedBSD mandatory access control)
 * On Linux: Uses @anthropic-ai/sandbox-runtime (seccomp/namespaces)
 *
 * SANDBOX SETTINGS SCHEMA (from settings.json):
 * cli.js ~126998 (e_7)
 *
 * @typedef {Object} SandboxConfig
 * @property {boolean} [enabled] - Enable/disable sandboxing
 * @property {boolean} [autoAllowBashIfSandboxed] - Auto-allow Bash if sandboxed (default: true)
 * @property {boolean} [allowUnsandboxedCommands] - Allow dangerouslyDisableSandbox param (default: true)
 * @property {SandboxNetworkConfig} [network]
 * @property {SandboxFilesystemConfig} [filesystem]
 * @property {Record<string, string[]>} [ignoreViolations] - Patterns to ignore
 * @property {boolean} [enableWeakerNestedSandbox] - Docker compatibility mode
 * @property {string[]} [excludedCommands] - Commands excluded from sandboxing
 * @property {Object} [ripgrep] - Custom ripgrep config
 *
 * @typedef {Object} SandboxNetworkConfig
 * @property {string[]} [allowedDomains] - Domains to allow through proxy
 * @property {boolean} [allowManagedDomainsOnly] - Only allow managed domains
 * @property {boolean} [allowUnixSockets] - Allow unix socket access (specific paths)
 * @property {boolean} [allowAllUnixSockets] - Allow all unix sockets
 * @property {boolean} [allowLocalBinding] - Allow binding to localhost
 * @property {number} [httpProxyPort] - HTTP proxy port for network filtering
 * @property {number} [socksProxyPort] - SOCKS proxy port for network filtering
 *
 * @typedef {Object} SandboxFilesystemConfig
 * @property {string[]} [allowWrite] - Additional paths to allow writing
 * @property {string[]} [denyWrite] - Additional paths to deny writing
 * @property {string[]} [denyRead] - Additional paths to deny reading
 */

/**
 * Build the complete sandbox configuration from all settings sources.
 * Merges network, filesystem, and ripgrep settings.
 *
 * cli.js ~162057 (oz1)
 *
 * @returns {{ network: object, filesystem: object, ignoreViolations: object, ripgrep: object }}
 */
function buildSandboxConfig(settings) {
  const permissions = settings.permissions || {};
  const allowedDomains = [];
  const deniedDomains = [];

  // Network: collect allowed domains from settings and permission rules
  if (isManagedDomainsOnly()) {
    // Only policy-managed domains
    const policySettings = getSettings("policySettings");
    for (const domain of policySettings?.sandbox?.network?.allowedDomains || []) {
      allowedDomains.push(domain);
    }
    // Also include WebFetch allow rules from policy
    for (const rule of policySettings?.permissions?.allow || []) {
      const parsed = parsePermissionRule(rule);
      if (parsed.toolName === "WebFetch" && parsed.ruleContent?.startsWith("domain:")) {
        allowedDomains.push(parsed.ruleContent.substring(7));
      }
    }
  } else {
    // All settings sources
    for (const domain of settings.sandbox?.network?.allowedDomains || []) {
      allowedDomains.push(domain);
    }
    for (const rule of permissions.allow || []) {
      const parsed = parsePermissionRule(rule);
      if (parsed.toolName === "WebFetch" && parsed.ruleContent?.startsWith("domain:")) {
        allowedDomains.push(parsed.ruleContent.substring(7));
      }
    }
  }

  // Denied domains from deny rules
  for (const rule of permissions.deny || []) {
    const parsed = parsePermissionRule(rule);
    if (parsed.toolName === "WebFetch" && parsed.ruleContent?.startsWith("domain:")) {
      deniedDomains.push(parsed.ruleContent.substring(7));
    }
  }

  // Filesystem: collect allow/deny paths from all settings sources
  const allowWritePaths = [".", getHomeDir()]; // Working dir and home dir always allowed
  const denyWritePaths = [];
  const denyReadPaths = [];

  // From each settings source
  for (const source of SETTINGS_SOURCES) {
    const sourceSettings = getSettings(source);
    if (sourceSettings?.permissions) {
      for (const rule of sourceSettings.permissions.allow || []) {
        const parsed = parsePermissionRule(rule);
        if (parsed.toolName === "Edit" && parsed.ruleContent) {
          allowWritePaths.push(resolvePatternRoot(parsed.ruleContent, source));
        }
      }
      for (const rule of sourceSettings.permissions.deny || []) {
        const parsed = parsePermissionRule(rule);
        if (parsed.toolName === "Edit" && parsed.ruleContent) {
          denyWritePaths.push(resolvePatternRoot(parsed.ruleContent, source));
        }
        if (parsed.toolName === "Read" && parsed.ruleContent) {
          denyReadPaths.push(resolvePatternRoot(parsed.ruleContent, source));
        }
      }
    }
    // sandbox.filesystem overrides
    const fsConfig = sourceSettings?.sandbox?.filesystem;
    if (fsConfig) {
      for (const p of fsConfig.allowWrite || []) allowWritePaths.push(resolvePatternRoot(p, source));
      for (const p of fsConfig.denyWrite || [])  denyWritePaths.push(resolvePatternRoot(p, source));
      for (const p of fsConfig.denyRead || [])   denyReadPaths.push(resolvePatternRoot(p, source));
    }
  }

  return {
    network: {
      allowedDomains,
      deniedDomains,
      allowUnixSockets: settings.sandbox?.network?.allowUnixSockets,
      allowAllUnixSockets: settings.sandbox?.network?.allowAllUnixSockets,
      allowLocalBinding: settings.sandbox?.network?.allowLocalBinding,
      httpProxyPort: settings.sandbox?.network?.httpProxyPort,
      socksProxyPort: settings.sandbox?.network?.socksProxyPort,
    },
    filesystem: { denyRead: denyReadPaths, allowWrite: allowWritePaths, denyWrite: denyWritePaths },
    ignoreViolations: settings.sandbox?.ignoreViolations,
    enableWeakerNestedSandbox: settings.sandbox?.enableWeakerNestedSandbox,
    ripgrep: settings.sandbox?.ripgrep || getDefaultRipgrepConfig(),
  };
}

/**
 * The macOS Seatbelt profile generator.
 * cli.js ~160860 (Rg5)
 *
 * Generates a macOS sandbox-exec policy string with:
 * - Default deny
 * - Process execution/fork allowed
 * - Mach IPC for specific system services (fonts, notifications, logging)
 * - POSIX IPC (shared memory, semaphores)
 * - IOKit for specific device classes
 * - System socket for AF_SYSTEM
 * - Sysctl read for hardware/kernel info
 * - Network rules based on config (full allow or proxy-restricted)
 * - File read rules based on config (allowAllExcept or denyAllExcept)
 * - File write rules based on config
 * - Optional PTY support
 *
 * The profile is passed to `sandbox-exec -p <profile>` to wrap the command.
 * cli.js ~161127: `env ... sandbox-exec -p <seatbelt_profile> <shell> -c <command>`
 */

/**
 * Check if a command will be sandboxed.
 * cli.js ~528775 (ni)
 *
 * A command is sandboxed if:
 * - Sandboxing is enabled globally
 * - The command does NOT have dangerouslyDisableSandbox set (or unsandboxed commands are disabled)
 * - The command string is not empty
 * - The command is not in the excludedCommands list
 */
function isCommandSandboxed(input) {
  if (!isSandboxingEnabled()) return false;
  if (input.dangerouslyDisableSandbox && areUnsandboxedCommandsAllowed()) return false;
  if (!input.command) return false;
  if (isExcludedFromSandbox(input.command)) return false;
  return true;
}

/**
 * Sandbox configuration checkers.
 * cli.js ~162332-162338
 */
function isSandboxingEnabled() {
  const settings = getSettings();
  return settings?.sandbox?.enabled ?? false;
}

function isAutoAllowBashIfSandboxedEnabled() {
  const settings = getSettings();
  return settings?.sandbox?.autoAllowBashIfSandboxed ?? true;
}

function areUnsandboxedCommandsAllowed() {
  const settings = getSettings();
  return settings?.sandbox?.allowUnsandboxedCommands ?? true;
}

// =============================================================================
// 18. PERMISSION PERSISTENCE
// =============================================================================

/**
 * Persist permission updates to settings files on disk.
 * Only persists to user-editable sources (userSettings, projectSettings, localSettings).
 *
 * cli.js ~153539 (hm)
 *
 * @param {PermissionUpdate} update
 */
function persistPermissionUpdate(update) {
  const dest = update.destination;
  if (!isEditableSource(dest)) return; // Only persist to user/project/local settings

  switch (update.type) {
    case "addRules": {
      writePermissionRulesToSettings(
        { ruleValues: update.rules, ruleBehavior: update.behavior },
        dest
      );
      break;
    }
    case "removeRules": {
      removePermissionRulesFromSettings(update, dest);
      break;
    }
    // setMode, addDirectories, etc. are session-only — not persisted
  }
}

/**
 * Write permission rules to a settings file.
 * cli.js ~153411 (sM7)
 *
 * @param {{ ruleValues: Array, ruleBehavior: string }} rules
 * @param {string} settingsSource - "userSettings"|"projectSettings"|"localSettings"
 * @returns {boolean} success
 */
function writePermissionRulesToSettings({ ruleValues, ruleBehavior }, settingsSource) {
  if (isManagedPolicyOnly()) return false;
  if (ruleValues.length < 1) return true;

  const serialized = ruleValues.map(serializePermissionRule);
  const currentSettings = getSettings(settingsSource) || getSettingsFromFile(settingsSource) || { permissions: {} };

  const permissions = currentSettings.permissions || {};
  const existing = permissions[ruleBehavior] || [];
  const existingSet = new Set(existing.map((r) => serializePermissionRule(parsePermissionRule(r))));
  const newRules = serialized.filter((r) => !existingSet.has(r));

  if (newRules.length === 0) return true;

  const updated = {
    ...currentSettings,
    permissions: {
      ...permissions,
      [ruleBehavior]: [...existing, ...newRules],
    },
  };

  return writeSettings(settingsSource, updated);
}

function isEditableSource(source) {
  return source === "localSettings" || source === "userSettings" || source === "projectSettings";
}

/**
 * Check if managed policy restricts permission rules to policy-only.
 * cli.js ~153344 (tI6)
 */
function isManagedPolicyOnly() {
  return getSettings("policySettings")?.allowManagedPermissionRulesOnly === true;
}

/**
 * Load all permission rules from all settings sources.
 * cli.js ~153374 (TY1)
 *
 * @returns {Array<{source: string, ruleBehavior: string, ruleValue: object}>}
 */
function loadAllSettingsRules() {
  if (isManagedPolicyOnly()) {
    return loadRulesFromSource("policySettings");
  }
  const rules = [];
  for (const source of getAllSettingsSources()) {
    rules.push(...loadRulesFromSource(source));
  }
  return rules;
}

/**
 * Load permission rules from a single settings source.
 * cli.js ~153380 (sI6)
 */
function loadRulesFromSource(source) {
  const settings = getSettings(source);
  return extractRulesFromSettings(settings, source);
}

/**
 * Extract rules from a settings object.
 * cli.js ~153363 (pI5)
 */
function extractRulesFromSettings(settings, source) {
  if (!settings || !settings.permissions) return [];
  const { permissions } = settings;
  const rules = [];
  for (const behavior of RULE_BEHAVIORS) {
    const ruleStrings = permissions[behavior];
    if (ruleStrings) {
      for (const ruleStr of ruleStrings) {
        rules.push({
          source,
          ruleBehavior: behavior,
          ruleValue: parsePermissionRule(ruleStr),
        });
      }
    }
  }
  return rules;
}

// =============================================================================
// 19. PERMISSION MESSAGE BUILDER
// =============================================================================

/**
 * Build a human-readable permission message based on the decision reason.
 * cli.js ~528802 (vj)
 */
function buildPermissionMessage(toolName, decisionReason) {
  if (decisionReason) {
    switch (decisionReason.type) {
      case "hook":
        return decisionReason.reason
          ? `Hook '${decisionReason.hookName}' blocked this action: ${decisionReason.reason}`
          : `Hook '${decisionReason.hookName}' requires approval for this ${toolName} command`;

      case "rule": {
        const ruleStr = serializePermissionRule(decisionReason.rule.ruleValue);
        const sourceLabel = getSourceLabel(decisionReason.rule.source);
        return `Permission rule '${ruleStr}' from ${sourceLabel} requires approval for this ${toolName} command`;
      }

      case "subcommandResults": {
        const parts = [];
        for (const [cmd, result] of decisionReason.reasons) {
          if (result.behavior === "ask" || result.behavior === "passthrough") {
            parts.push(cmd);
          }
        }
        if (parts.length > 0) {
          return `This ${toolName} command contains multiple operations. The following part${parts.length > 1 ? "s" : ""} require${parts.length > 1 ? "" : "s"} approval: ${parts.join(", ")}`;
        }
        return `This ${toolName} command contains multiple operations that require approval`;
      }

      case "sandboxOverride":
        return "Run outside of the sandbox";

      case "workingDir":
        return decisionReason.reason;

      case "other":
        return decisionReason.reason;

      case "mode":
        return `Current permission mode (${getModeConfig(decisionReason.mode).title}) requires approval for this ${toolName} command`;
    }
  }
  return `Claude requested permissions to use ${toolName}, but you haven't granted it yet.`;
}

// =============================================================================
// 20. SETTINGS-CHANGE-DRIVEN RULE REFRESH
// =============================================================================

/**
 * When settings change, rebuild the ToolPermissionContext from disk.
 * Replaces all rules from editable sources, then re-merges.
 *
 * cli.js ~529188 (un6) + ~529089 (XGq)
 */
function onSettingsChanged(source, setAppState) {
  const settingsRules = loadAllSettingsRules();
  setAppState((state) => {
    let context = rebuildContextFromRules(state.toolPermissionContext, settingsRules);
    if (context.isBypassPermissionsModeAvailable && shouldDisableBypassPermissions()) {
      context = disableBypassPermissionsMode(context);
    }
    return { ...state, toolPermissionContext: context };
  });
}

// =============================================================================
// PLACEHOLDER FUNCTIONS (would reference real implementations in cli.js)
// =============================================================================

/* These functions reference internal APIs that are not deobfuscated here.
   They are placeholders documenting what the real code calls. */

/** @private */ function normalizePath(p) { /* cli.js Q4 */ return p; }
/** @private */ function getWorkingDir() { /* cli.js HA() */ return process.cwd(); }
/** @private */ function resolveSymlinks(p) { /* cli.js QA6 */ return [p]; }
/** @private */ function getRelativePath(from, to) { /* cli.js nZq */ return ""; }
/** @private */ function getSettings(source) { /* cli.js pA / SA */ return null; }
/** @private */ function getSettingsFromFile(source) { /* cli.js FI5 */ return null; }
/** @private */ function writeSettings(source, data) { /* cli.js iA */ return true; }
/** @private */ function getAllSettingsSources() { /* cli.js Ga */ return SETTINGS_SOURCES; }
/** @private */ function getSourceLabel(source) { /* cli.js e31 */ return source; }
/** @private */ function getHomeDir() { /* cli.js Bm */ return "~"; }
/** @private */ function resolvePatternRoot(pattern, source) { /* cli.js ZK6 */ return pattern; }
/** @private */ function getDefaultRipgrepConfig() { return { command: "rg", args: [] }; }
/** @private */ function isManagedDomainsOnly() { return false; }
/** @private */ function checkFeatureGate(name) { return false; }
/** @private */ function isAbortError(err) { return false; }
/** @private */ function isRateLimitError(err) { return false; }
/** @private */ function logError(err) { console.error(err); }
/** @private */ function hasSuspiciousWindowsPattern(p) { return false; }
/** @private */ function isExcludedFromSandbox(cmd) { return false; }
/** @private */ function collectPatternRulesByRoot() { return new Map(); }
/** @private */ function createIgnoreMatcher() { return { add: () => ({ test: () => ({}) }) }; }
/** @private */ function isAbsolutePath(p) { return p.startsWith("/"); }
/** @private */ function rebuildContextFromRules(ctx, rules) { return ctx; }
/** @private */ async function tryPermissionRequestHook() { return null; }

const PATH_SEP = "/";
const PATH_MODULE = { isAbsolute: (p) => p.startsWith("/") };

// =============================================================================
// EXPORTS
// =============================================================================

module.exports = {
  // Permission modes
  EXTERNAL_PERMISSION_MODES,
  INTERNAL_PERMISSION_MODES,
  PERMISSION_MODES,
  PERMISSION_MODE_CONFIG,
  getModeConfig,
  getExternalModeName,
  normalizePermissionMode,
  isDefaultMode,

  // Permission context
  createDefaultToolPermissionContext,
  applyPermissionUpdate,
  applyPermissionUpdates,

  // Rule parsing
  parsePermissionRule,
  serializePermissionRule,
  normalizeToolName,
  TOOL_NAME_ALIASES,

  // Tool categories
  FILE_PATTERN_TOOLS,
  BASH_PREFIX_TOOLS,
  CUSTOM_VALIDATION_TOOLS,
  isFilePatternTool,
  isBashPrefixTool,

  // Settings sources
  SETTINGS_SOURCES,
  ALL_RULE_SOURCES,
  EDITABLE_SETTINGS_SOURCES,
  RULE_BEHAVIORS,

  // Rule collection
  collectAllowRules,
  collectDenyRules,
  collectAskRules,

  // Rule matching
  ruleMatchesTool,
  getToolIdentifier,
  parseMcpToolName,
  findMatchingAllowRule,
  findMatchingDenyRule,
  findMatchingAskRule,

  // File-level permissions
  collectPatternRulesForTool,
  findMatchingFileRule,
  isFileReadDenied,

  // Working directory checks
  getAllWorkingDirectories,
  isWithinWorkingDirectories,
  isSubpath,

  // Main permission check
  checkToolPermissions,
  resolvePermission,

  // Read/Edit permission checks
  checkReadPermission,
  checkEditPermission,

  // Plan mode
  // (documented in section 15 above — implemented as tool definitions in cli.js)

  // Bypass permissions
  disableBypassPermissionsMode,
  shouldDisableBypassPermissions,

  // Sandbox
  buildSandboxConfig,
  isCommandSandboxed,
  isSandboxingEnabled,
  isAutoAllowBashIfSandboxedEnabled,
  areUnsandboxedCommandsAllowed,

  // Persistence
  persistPermissionUpdate,
  writePermissionRulesToSettings,
  loadAllSettingsRules,
  extractRulesFromSettings,
  isEditableSource,
  isManagedPolicyOnly,

  // Messages
  buildPermissionMessage,

  // Settings change handler
  onSettingsChanged,
};
