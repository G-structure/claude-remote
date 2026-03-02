# Tool System & MCP Protocol

Extracted from `cli.js` v2.1.63 and `sdk-tools.d.ts` with line number references.

---

## Built-in Tool Registry (`y16()` — line 451757)

| Tool Name | Constant | Line | Max Result Size |
|-----------|----------|------|-----------------|
| `Agent` | `tq` (125527) | 420441 | 100,000 |
| `Bash` | `l4` (157776) | 446441 / 524120 | 30,000 |
| `Glob` | `Sz` (162595) | 429114 | 100,000 |
| `Grep` | `k5` (162615) | 428751 | 20,000 |
| `ExitPlanMode` | — | 447172 | 100,000 |
| `Read` | `n4` (161993) | 274546 | 100,000 |
| `Edit` | `Lq` (161957) | 427592 | 100,000 |
| `Write` | `U3` (162630) | 428218 | 100,000 |
| `NotebookEdit` | `o0` (162634) | 429471 | 100,000 |
| `WebFetch` | `HX` (161937) | 445646 | 100,000 |
| `TodoWrite` | `mt` (245671) | 246159 | 100,000 |
| `WebSearch` | `uy` (162674) | 446771 | 100,000 |
| `AskUserQuestion` | — | — | 100,000 |
| `TaskOutput` | `RU` (125536) | — | — |
| `TaskStop` | `yU` (125529) | — | — |
| `EnterWorktree` | `zW1` (299192) | — | — |

### Tool Aliases (line 125591)

```js
{ Task: "Agent", KillShell: "TaskStop", AgentOutputTool: "TaskOutput", BashOutputTool: "TaskOutput" }
```

### Conditional Tools (lines 451776–451792)

- Team tools (`TeamCreateTool`, `TeamDeleteTool`, `SendMessageTool`) — only if teams feature enabled
- Subscription tools (`SubscribeMcpResource`, `UnsubscribeMcpResource`, etc.) — feature-gated
- `EnterWorktree` — conditionally loaded

---

## Tool Dispatch Chain

```
tool_use blocks
  → KpY (group by concurrency)           line 411695
    → YpY/zpY (sequential/parallel)      line 411737/411755
      → Rc6 (resolve tool + delegate)    line 452397
        → UsY/dsY (validate+hooks+perms) line 452541
          → tool.call()
```

### Tool Resolution (`q5` — line 153316)

```js
function q5(tools, name) {
  return tools.find(t => t.name === name || t.aliases?.includes(name));
}
```

### Concurrency

Tools with `isConcurrencySafe() === true` run in parallel. Others create sequential batches.

---

## Input Validation (line 452542)

```js
let result = tool.inputSchema.safeParse(input);  // Zod validation
if (!result.success) {
  // InputValidationError: missing params, wrong types, extra params
}

let custom = await tool.validateInput?.(result.data, context);
if (custom?.result === false) {
  // Custom error message
}
```

### Input Parameter Aliases

| Tool | Alias → Canonical |
|------|-------------------|
| Read (274567) | `filePath`/`filepath`/`path` → `file_path` |
| Edit (427614) | `old_str`/`oldString` → `old_string`, `new_str`/`newString` → `new_string`, `filePath` → `file_path` |

---

## Permission System

### Permission Modes (line 125452)

```
"default"         — standard ask-for-permission
"acceptEdits"     — auto-accept file edits, ask for others
"bypassPermissions" — auto-accept everything
"dontAsk"         — never prompt, deny if needs permission
"plan"            — analysis-only, requires ExitPlanMode
```

### Permission Check Flow (lines 452708–452740)

1. Pre-tool hooks (`QKq`) → `allow`, `deny`, or `ask`
2. If hook says `allow` and tool doesn't require user interaction → use hook decision
3. If hook says `allow` but tool requires interaction → still call `canUseTool`
4. If hook says `deny` → block immediately
5. Otherwise → normal `canUseTool` permission prompt

### File Pattern Tools (line 125638)

```js
filePatternTools: ["Read", "Write", "Edit", "Glob", "NotebookRead", "NotebookEdit"]
bashPrefixTools: ["Bash"]
```

### Async Agent Whitelist (`wW1` — line 299205)

```js
["Read", "WebSearch", "TodoWrite", "Grep", "WebFetch", "Glob",
 "Edit", "Write", "NotebookEdit", ...]
```

---

## Tool Timeouts

| Context | Timeout | Line |
|---------|---------|------|
| Bash tool | Up to 600,000ms (user-specified) | sdk-tools.d.ts:312 |
| Chrome `tabs_context_mcp` | 2,000ms | 17898 |
| Chrome other tools | 120,000ms (2 min) | 17899 |
| MCP tools | 100,000,000ms (~28h, effectively none) | 282955 |
| MCP tools (override) | `MCP_TOOL_TIMEOUT` env var | 282236 |
| Unix socket bridge | 30,000ms default | 17755 |

MCP tools log heartbeat every 30s: `"Tool 'X' still running (N elapsed)"` (line 282778).

Abort via `abortController.signal`. Interrupt behavior per tool:
- `"block"` (default) — wait for completion
- `"cancel"` — abort immediately

---

## MCP Server Integration

### MCP Proxy

```
URL:  https://mcp-proxy.anthropic.com
Path: /v1/mcp/{server_id}
Dev:  http://localhost:8205
```

### Server Config Schema (line 126100+)

```js
mcpServers: Record<string, {
  type: "stdio" | "http" | "sdk" | "claudeai-proxy",
  command?: string,
  args?: string[],
  env?: Record<string, string>,
  url?: string,
  scope?: string
}>
```

### Connection by Type (lines 283170–283235)

| Type | Transport |
|------|-----------|
| `http` / `sse` | `WM1` (StreamableHTTP) |
| `claudeai-proxy` | MCP proxy + OAuth bearer |
| `stdio` (default) | `XN8` (StdioClientTransport) subprocess |
| `sdk` | Separate handler |
| Chrome MCP | In-process special case |

### MCP Tool Registration (`nk` — line 283680)

1. Connect to MCP server
2. Call `tools/list` via JSON-RPC
3. For each tool, create wrapper:
   ```js
   {
     name: "mcp__<serverName>__<toolName>",
     isMcp: true,
     mcpInfo: { serverName, toolName },
     isConcurrencySafe: annotations?.readOnlyHint ?? false,
     isReadOnly: annotations?.readOnlyHint ?? false,
     isDestructive: annotations?.destructiveHint ?? false,
     call: () => { /* delegates to MCP client callTool */ }
   }
   ```

### MCP Tool Naming Convention (lines 125593–125611)

```js
// Build:  "mcp__" + sanitize(serverName) + "__" + sanitize(toolName)
// Parse:  split on "__" → ["mcp", serverName, toolName...]
// Sanitize: replace /[^a-zA-Z0-9_-]/g with "_"
```

---

## Result Serialization

### Per-tool `mapToolResultToToolResultBlockParam`

| Tool | Result Handling |
|------|----------------|
| Read (text) | Line numbers via `Ue9` |
| Read (image) | `{ type: "image", source: { type: "base64", data, media_type } }` |
| Read (notebook) | Cell formatter `$w4` |
| Read (pdf) | Plain text summary |
| Read (empty) | `<system-reminder>` warning |

### Large Result Truncation (lines 248285–248388)

```js
eG8 = 50000;     // Hard cap per tool result
AZ8 = 4;          // Estimated chars/token
qq4 = 400000;     // Absolute max before persistence
```

Flow:
1. If content has images → skip truncation
2. If size ≤ limit → return as-is
3. Otherwise → persist to disk (`lg6`), return shortened reference (`$Z8`)
4. Emit `tengu_tool_result_persisted` telemetry

### MCP Tool Result Truncation (line 277490)

```
"The tool output was truncated. If this MCP server provides pagination
or filtering tools, use them to retrieve specific portions of the data."
```

---

## Unix Socket Bridge Protocol

### Wire Format

```
[4 bytes: UInt32LE length][UTF-8 JSON payload]
```

### Request (line 17775)

```json
{
  "method": "execute_tool",
  "params": {
    "client_id": "claude-code",
    "tool": "<tool_name>",
    "args": { ... }
  }
}
```

Response: `{ "result": ... }` or `{ "error": ... }`

### Native Messaging Host (`Sfq` — line 540092)

- Creates Unix socket at well-known path (`kM1()`)
- Socket permissions: `0600`
- Accepts MCP client connections
- Message types:
  - `"ping"` → `{ type: "pong", timestamp }`
  - `"get_status"` → `{ type: "status_response", native_host_version }`
  - `"tool_response"` → forwarded to MCP clients
  - `"notification"` → forwarded to MCP clients

---

## Hook JSON-RPC Protocol (lines 533338–533374)

### PreToolUse

```json
{
  "hook_event_name": "PreToolUse",
  "tool_name": "<name>",
  "tool_input": { ... },
  "tool_use_id": "<uuid>"
}
```

### PostToolUse

```json
{
  "hook_event_name": "PostToolUse",
  "tool_name": "<name>",
  "tool_input": { ... },
  "tool_response": { ... },
  "tool_use_id": "<uuid>"
}
```

### PostToolUseFailure

```json
{
  "hook_event_name": "PostToolUseFailure",
  "tool_name": "<name>",
  "tool_input": { ... },
  "tool_use_id": "<uuid>",
  "error": "...",
  "error_type": "...",
  "is_interrupt": false,
  "is_timeout": false
}
```

---

## SDK Tool Types (from `sdk-tools.d.ts`)

### Key Input Types

| Type | Key Fields |
|------|-----------|
| `AgentInput` | `description`, `prompt`, `subagent_type`, `model?`, `resume?`, `run_in_background?`, `isolation?` |
| `BashInput` | `command`, `timeout?` (max 600000), `description?`, `run_in_background?` |
| `FileEditInput` | `file_path`, `old_string`, `new_string`, `replace_all?` |
| `FileReadInput` | `file_path`, `offset?`, `limit?`, `pages?` |
| `FileWriteInput` | `file_path`, `content` |
| `GlobInput` | `pattern`, `path?` |
| `GrepInput` | `pattern`, `path?`, `glob?`, `output_mode?`, context flags, `multiline?` |
| `WebFetchInput` | `url`, `prompt` |
| `WebSearchInput` | `query`, `allowed_domains?`, `blocked_domains?` |
| `McpInput` | `{ [k: string]: unknown }` (pass-through) |

### Key Output Types

| Type | Key Fields |
|------|-----------|
| `AgentOutput` | `agentId`, `content`, `totalToolUseCount`, `totalDurationMs`, `status` |
| `BashOutput` | `stdout`, `stderr`, `interrupted`, `backgroundTaskId?` |
| `FileReadOutput` | Union: text / image / notebook / pdf / parts |
| `FileEditOutput` | `filePath`, `oldString`, `newString`, `structuredPatch`, `gitDiff?` |
| `GlobOutput` | `durationMs`, `numFiles`, `filenames`, `truncated` |
| `GrepOutput` | `numFiles`, `filenames`, `content?`, `numMatches?` |
| `WebFetchOutput` | `bytes`, `code`, `result`, `durationMs`, `url` |
| `WebSearchOutput` | `query`, `results`, `durationSeconds` |
