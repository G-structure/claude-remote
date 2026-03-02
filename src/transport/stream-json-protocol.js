/**
 * stream-json-protocol.js
 *
 * Deobfuscated and documented reference for the Claude Code "stream-json"
 * wire protocol.  Extracted from cli.js (minified bundle ~600k lines).
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * TABLE OF CONTENTS
 * ═══════════════════════════════════════════════════════════════════════════
 *
 *  1. Overview & Architecture
 *  2. Wire Format
 *  3. CLI Flags
 *  4. STDIN Messages  (parent -> child)    — S5O union
 *  5. STDOUT Messages (child -> parent)    — C5O union + kj4 union
 *  6. Control Request Subtypes             — Rfz union
 *  7. Control Response Shapes
 *  8. StdioTransport (Cr6) — local stdin/stdout transport
 *  9. SdkRemoteTransport (dR1) — WebSocket-backed transport
 * 10. WebSocketTransport (Sr6) — raw WS transport layer
 * 11. HybridTransport (Ir6) — WS + HTTP POST for stream_events
 * 12. SSETransport (br6) — CCR v2 Server-Sent Events transport
 * 13. Transport Factory (ykq)
 * 14. CCRClient (Ui8) — Claude Code Remote v2 worker lifecycle
 * 15. Token Refresh Flow
 * 16. Bridge Session Spawning
 * 17. Session Ingress URL Construction
 * 18. Work Secret Decoding
 *
 * ═══════════════════════════════════════════════════════════════════════════
 */


// ═══════════════════════════════════════════════════════════════════════════
// 1. OVERVIEW & ARCHITECTURE
// ═══════════════════════════════════════════════════════════════════════════
//
// There are two runtime configurations:
//
//  A) LOCAL --print mode (no --sdk-url)
//     ┌──────────┐  stdin (stream-json)  ┌──────────┐
//     │  SDK /   │ ───────────────────── │  claude   │
//     │  Parent  │  stdout (stream-json) │  --print  │
//     │  Process │ ◄──────────────────── │  child    │
//     └──────────┘                       └──────────┘
//     Transport: StdioTransport (Cr6)
//     - Parent writes JSON lines to child stdin
//     - Child writes JSON lines to stdout
//
//  B) REMOTE / BRIDGE mode (with --sdk-url <ws>)
//     ┌──────────┐ long-poll ┌───────────────┐  ws/sse  ┌──────────┐
//     │  bridge  │ ◄──────── │ session_ingress│ ◄──────  │  claude  │
//     │  parent  │           │  server        │ ───────► │  --print │
//     │          │ ────────► │                │          │  child   │
//     └──────────┘  spawn    └───────────────┘          └──────────┘
//     Transport: SdkRemoteTransport (dR1) wrapping one of:
//       - WebSocketTransport (Sr6)          — default
//       - HybridTransport   (Ir6)          — POST_FOR_SESSION_INGRESS_V2
//       - SSETransport      (br6) + CCR v2 — CLAUDE_CODE_USE_CCR_V2
//
//     The bridge spawns the child with:
//       claude --print --sdk-url <ws> --session-id <id>
//              --input-format stream-json --output-format stream-json
//              --replay-user-messages [--verbose]
//
//     The child connects its SdkRemoteTransport to the session ingress
//     WebSocket. All messages flow over that WS, not over stdio.
//     The bridge can also write to child stdin for token refreshes.
//
// In both cases, messages are newline-delimited JSON objects ("\n"-terminated).
// Each line is a complete JSON message. No framing, no length prefix.


// ═══════════════════════════════════════════════════════════════════════════
// 2. WIRE FORMAT
// ═══════════════════════════════════════════════════════════════════════════
//
// Format:  One JSON object per line, terminated by "\n".
//
//   {"type":"user","message":{"role":"user","content":"hello"},...}\n
//   {"type":"assistant","message":{"role":"assistant","content":[...]},...}\n
//   {"type":"result","subtype":"success",...}\n
//
// JSON serialization: JSON.stringify(msg) + "\n"
// JSON parsing:       JSON.parse(line)
//
// The `p6()` function in cli.js is JSON.stringify with cycle protection.
// The `_8()` function is JSON.parse.
// The `L4()` function writes to process.stdout.
//
// For WebSocket transport, each WS text frame is one JSON line.
// For SSE transport (CCR v2), server frames are SSE `data:` fields
// containing JSON with `client_event.payload` being the actual message.


// ═══════════════════════════════════════════════════════════════════════════
// 3. CLI FLAGS
// ═══════════════════════════════════════════════════════════════════════════

const CLI_FLAGS = {
  // --input-format stream-json
  // Tells the CLI to read structured JSON messages from stdin instead of
  // plain text. Requires --output-format=stream-json.
  // When --sdk-url is provided, this is set automatically.
  inputFormat: "stream-json",

  // --output-format stream-json
  // Tells the CLI to emit structured JSON messages to stdout instead of
  // plain text. Requires --verbose (so all message types are emitted).
  // When --sdk-url is provided, this is set automatically.
  outputFormat: "stream-json",

  // --sdk-url <wss://...>
  // Connect to a remote session_ingress WebSocket instead of using
  // local stdin/stdout. Forces input-format and output-format to stream-json.
  // Forces --verbose and --print. The child's SdkRemoteTransport (dR1)
  // connects to this URL.
  sdkUrl: "wss://host/v1/session_ingress/ws/<session-id>",

  // --session-id <uuid>
  // Sets the session ID for transcript storage and deduplication.
  sessionId: "<uuid>",

  // --replay-user-messages
  // When set, the child echoes back:
  //   - user messages (as type:"user" with isReplay:true for duplicates)
  //   - assistant messages
  //   - control_response messages
  // This lets the SDK consumer track what the child has processed.
  // Requires both --input-format=stream-json and --output-format=stream-json.
  replayUserMessages: true,

  // --include-partial-messages
  // Include partial message chunks (stream_event) as they arrive.
  // Only works with --print and --output-format=stream-json.
  includePartialMessages: true,

  // --print / -p
  // Non-interactive mode. Required for stream-json I/O.
  print: true,

  // --verbose
  // Required when output-format is stream-json. Enables full message output.
  verbose: true,
};


// ═══════════════════════════════════════════════════════════════════════════
// 4. STDIN MESSAGES (parent -> child)  —  S5O union
// ═══════════════════════════════════════════════════════════════════════════
//
// Schema name in cli.js: S5O
// Definition (line 558049):
//   S5O = z.union([
//     SDKUserMessage,         // Dv8  — type:"user"
//     ControlRequest,         // Bi8  — type:"control_request"
//     ControlResponse,        // Nkq  — type:"control_response"
//     KeepAlive,              // Vkq  — type:"keep_alive"
//     UpdateEnvironmentVars,  // Ifz  — type:"update_environment_variables"
//   ])
//
// These are the messages that can be written to the child's stdin
// (or received over the WebSocket in remote mode).

const STDIN_MESSAGES = {

  // ─── User Message ────────────────────────────────────────────────────
  // Sends a new user prompt to the child.
  // The child processes it and begins a new conversation turn.
  user: {
    type: "user",
    message: {
      role: "user",
      content: "string | ContentBlock[]",  // text or structured content
    },
    parent_tool_use_id: "string | null",   // null for top-level messages
    uuid: "string (optional)",             // unique message ID for dedup
    session_id: "string",                  // session UUID
    // Optional fields:
    isSynthetic: "boolean (optional)",     // synthetic/injected message
    tool_use_result: "unknown (optional)", // result from a tool_use
  },

  // ─── Control Response ────────────────────────────────────────────────
  // Response to a control_request emitted by the child (e.g., permission
  // grant/deny for a tool use). Sent by the SDK consumer / bridge.
  control_response: {
    type: "control_response",
    response: {
      // Either success or error:
      subtype: "success | error",
      request_id: "string",  // matches the control_request.request_id

      // For success:
      response: "object (optional)", // e.g. { behavior: "allow", ... }

      // For error:
      error: "string (optional)",
      pending_permission_requests: "ControlRequest[] (optional)",
    },
  },

  // ─── Keep Alive ──────────────────────────────────────────────────────
  // Heartbeat to keep the connection alive. Ignored by the child.
  keep_alive: {
    type: "keep_alive",
  },

  // ─── Update Environment Variables ────────────────────────────────────
  // Hot-patches process.env on the child. Used by the bridge to refresh
  // the session access token without restarting the child.
  update_environment_variables: {
    type: "update_environment_variables",
    variables: {
      // key: value pairs set on process.env
      // Primary use: { CLAUDE_CODE_SESSION_ACCESS_TOKEN: "<new-jwt>" }
      CLAUDE_CODE_SESSION_ACCESS_TOKEN: "string",
    },
  },

  // ─── Control Request (from SDK consumer to child) ────────────────────
  // The SDK consumer can also send control_request messages to the child.
  // In practice this happens when the bridge forwards requests from the
  // WebSocket, but structurally this is the same ControlRequest shape.
  control_request: {
    type: "control_request",
    request_id: "string (uuid)",
    request: "ControlRequestSubtype (see section 6)",
  },
};


// ═══════════════════════════════════════════════════════════════════════════
// 5. STDOUT MESSAGES (child -> parent)  —  C5O union + kj4 union
// ═══════════════════════════════════════════════════════════════════════════
//
// Schema name in cli.js: C5O
// Definition (line 558046-558047):
//   C5O = z.union([
//     ConversationMessage,    // kj4 — large union of all output message types
//     StreamlinedText,        // Nj4 — type:"streamlined_text"
//     StreamlinedToolUse,     // Vj4 — type:"streamlined_tool_use_summary"
//     ControlResponse,        // Nkq — type:"control_response"
//     ControlRequest,         // Bi8 — type:"control_request"
//     ControlCancelRequest,   // hfz — type:"control_cancel_request"
//     KeepAlive,              // Vkq — type:"keep_alive"
//   ])
//
// kj4 (ConversationMessage) union (line 289056-289080):
//   z.union([
//     AssistantMessage,       // m4Y — type:"assistant"
//     UserMessage,            // Dv8 — type:"user" (replay)
//     ReplayUserMessage,      // b4Y — type:"user" + isReplay:true
//     Result,                 // p4Y — type:"result"
//     SystemInit,             // Q4Y — type:"system", subtype:"init"
//     StreamEvent,            // U4Y — type:"stream_event"
//     CompactBoundary,        // d4Y — type:"system", subtype:"compact_boundary"
//     Status,                 // c4Y — type:"system", subtype:"status"
//     LocalCommandOutput,     // l4Y — type:"system", subtype:"local_command_output"
//     HookStarted,            // i4Y — type:"system", subtype:"hook_started"
//     HookProgress,           // n4Y — type:"system", subtype:"hook_progress"
//     HookResponse,           // r4Y — type:"system", subtype:"hook_response"
//     ToolProgress,           // o4Y — type:"tool_progress"
//     AuthStatus,             // a4Y — type:"auth_status"
//     TaskNotification,       // t4Y — type:"system", subtype:"task_notification"
//     TaskStarted,            // e4Y — type:"system", subtype:"task_started"
//     TaskProgress,           // AqY — type:"system", subtype:"task_progress"
//     FilesPersisted,         // s4Y — type:"system", subtype:"files_persisted"
//     ToolUseSummary,         // qqY — type:"tool_use_summary"
//     RateLimitEvent,         // B4Y — type:"rate_limit_event"
//     ElicitationComplete,    // KqY — type:"system", subtype:"elicitation_complete"
//     PromptSuggestion,       // YqY — type:"prompt_suggestion"
//   ])

const STDOUT_MESSAGES = {

  // ─── System: Init ────────────────────────────────────────────────────
  // First message emitted when the child starts a session.
  system_init: {
    type: "system",
    subtype: "init",
    agents: ["string[] (optional)"],
    apiKeySource: "string",            // how the API key was obtained
    betas: ["string[] (optional)"],    // active beta features
    claude_code_version: "string",     // e.g. "1.0.42"
    cwd: "string",                     // working directory
    tools: ["string[]"],               // available tool names
    mcp_servers: [{ name: "string", status: "string" }],
    model: "string",                   // e.g. "claude-sonnet-4-20250514"
    permissionMode: "string",          // "default"|"acceptEdits"|"bypassPermissions"|"plan"
    slash_commands: ["string[]"],
    output_style: "string",
    skills: ["string[]"],
    plugins: [{ name: "string", path: "string" }],
    fast_mode_state: "off|cooldown|on (optional)",
    uuid: "string",
    session_id: "string",
  },

  // ─── User Message (replay) ──────────────────────────────────────────
  // Echoed back when --replay-user-messages is set.
  // For NEW messages: same shape as input, echoed after processing starts.
  // For DUPLICATE messages: includes isReplay: true.
  user_replay: {
    type: "user",
    message: { role: "user", content: "..." },
    parent_tool_use_id: "string | null",
    uuid: "string",
    session_id: "string",
    isReplay: true,  // only set for deduped messages
  },

  // ─── Assistant Message ───────────────────────────────────────────────
  // Claude's response. Contains text and/or tool_use content blocks.
  assistant: {
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        // ContentBlock[] — text blocks, tool_use blocks, thinking blocks
        { type: "text", text: "string" },
        { type: "tool_use", id: "string", name: "string", input: {} },
        // { type: "thinking", thinking: "string" },  // if extended thinking
      ],
    },
    parent_tool_use_id: "string | null",
    error: "string (optional)",   // error category if API error
    uuid: "string",
    session_id: "string",
  },

  // ─── Result ──────────────────────────────────────────────────────────
  // Final message of a conversation turn. Always the last message emitted.
  result_success: {
    type: "result",
    subtype: "success",
    duration_ms: 0,
    duration_api_ms: 0,
    is_error: false,
    num_turns: 1,
    result: "string",              // final text output
    stop_reason: "string | null",  // "end_turn"|"max_tokens"|null
    total_cost_usd: 0.0,
    usage: {},                     // token usage breakdown
    modelUsage: {},                // per-model usage
    permission_denials: [
      { tool_name: "string", tool_use_id: "string", tool_input: {} },
    ],
    structured_output: "unknown (optional)",
    fast_mode_state: "off|cooldown|on (optional)",
    uuid: "string",
    session_id: "string",
  },

  result_error: {
    type: "result",
    subtype: "error_during_execution | error_max_turns | error_max_budget_usd | error_max_structured_output_retries",
    duration_ms: 0,
    duration_api_ms: 0,
    is_error: true,
    num_turns: 0,
    stop_reason: "string | null",
    total_cost_usd: 0.0,
    usage: {},
    modelUsage: {},
    permission_denials: [],
    errors: ["string[]"],
    fast_mode_state: "off|cooldown|on (optional)",
    uuid: "string",
    session_id: "string",
  },

  // ─── Stream Event ────────────────────────────────────────────────────
  // Partial message chunks (only when --include-partial-messages is set).
  // The `event` field contains raw Anthropic Messages API streaming events.
  stream_event: {
    type: "stream_event",
    event: {},  // raw Anthropic streaming event (message_start, content_block_delta, etc.)
    parent_tool_use_id: "string | null",
    uuid: "string",
    session_id: "string",
  },

  // ─── System: Status ──────────────────────────────────────────────────
  // Status updates (e.g. compacting, permission mode changes).
  system_status: {
    type: "system",
    subtype: "status",
    status: "compacting | null",       // null = idle
    permissionMode: "string (optional)",
    uuid: "string",
    session_id: "string",
  },

  // ─── System: Compact Boundary ────────────────────────────────────────
  // Emitted when conversation context is compacted.
  system_compact_boundary: {
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: {
      trigger: "manual | auto",
      pre_tokens: 0,
    },
    uuid: "string",
    session_id: "string",
  },

  // ─── System: Local Command Output ────────────────────────────────────
  // Output from local slash commands (/voice, /cost, etc.).
  system_local_command_output: {
    type: "system",
    subtype: "local_command_output",
    content: "string",
    uuid: "string",
    session_id: "string",
  },

  // ─── System: Hook Started ────────────────────────────────────────────
  system_hook_started: {
    type: "system",
    subtype: "hook_started",
    hook_id: "string",
    hook_name: "string",
    hook_event: "string",
    uuid: "string",
    session_id: "string",
  },

  // ─── System: Hook Progress ───────────────────────────────────────────
  system_hook_progress: {
    type: "system",
    subtype: "hook_progress",
    hook_id: "string",
    hook_name: "string",
    hook_event: "string",
    stdout: "string",
    stderr: "string",
    output: "string",
    uuid: "string",
    session_id: "string",
  },

  // ─── System: Hook Response ───────────────────────────────────────────
  system_hook_response: {
    type: "system",
    subtype: "hook_response",
    hook_id: "string",
    hook_name: "string",
    hook_event: "string",
    output: "string",
    stdout: "string",
    stderr: "string",
    exit_code: "number (optional)",
    outcome: "success | error | cancelled",
    uuid: "string",
    session_id: "string",
  },

  // ─── Tool Progress ──────────────────────────────────────────────────
  tool_progress: {
    type: "tool_progress",
    tool_use_id: "string",
    tool_name: "string",
    parent_tool_use_id: "string | null",
    elapsed_time_seconds: 0,
    task_id: "string (optional)",
    uuid: "string",
    session_id: "string",
  },

  // ─── Auth Status ─────────────────────────────────────────────────────
  auth_status: {
    type: "auth_status",
    isAuthenticating: false,
    output: ["string[]"],
    error: "string (optional)",
    uuid: "string",
    session_id: "string",
  },

  // ─── Rate Limit Event ────────────────────────────────────────────────
  rate_limit_event: {
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed | allowed_warning | rejected",
      resetsAt: "number (optional)",          // epoch ms
      rateLimitType: "five_hour | seven_day | seven_day_opus | seven_day_sonnet | overage (optional)",
      utilization: "number (optional)",       // 0.0 - 1.0
      overageStatus: "allowed | allowed_warning | rejected (optional)",
      overageResetsAt: "number (optional)",
      overageDisabledReason: "string (optional)",
      isUsingOverage: "boolean (optional)",
      surpassedThreshold: "number (optional)",
    },
    uuid: "string",
    session_id: "string",
  },

  // ─── System: Files Persisted ─────────────────────────────────────────
  system_files_persisted: {
    type: "system",
    subtype: "files_persisted",
    files: [{ filename: "string", file_id: "string" }],
    failed: [{ filename: "string", error: "string" }],
    processed_at: "string",       // ISO timestamp
    uuid: "string",
    session_id: "string",
  },

  // ─── System: Task Notification ───────────────────────────────────────
  system_task_notification: {
    type: "system",
    subtype: "task_notification",
    task_id: "string",
    tool_use_id: "string (optional)",
    status: "completed | failed | stopped",
    output_file: "string",
    summary: "string",
    usage: {
      total_tokens: 0,
      tool_uses: 0,
      duration_ms: 0,
    },
    uuid: "string",
    session_id: "string",
  },

  // ─── System: Task Started ────────────────────────────────────────────
  system_task_started: {
    type: "system",
    subtype: "task_started",
    task_id: "string",
    tool_use_id: "string (optional)",
    description: "string",
    task_type: "string (optional)",
    uuid: "string",
    session_id: "string",
  },

  // ─── System: Task Progress ───────────────────────────────────────────
  system_task_progress: {
    type: "system",
    subtype: "task_progress",
    task_id: "string",
    tool_use_id: "string (optional)",
    description: "string",
    usage: {
      total_tokens: 0,
      tool_uses: 0,
      duration_ms: 0,
    },
    last_tool_name: "string (optional)",
    uuid: "string",
    session_id: "string",
  },

  // ─── System: Elicitation Complete ────────────────────────────────────
  system_elicitation_complete: {
    type: "system",
    subtype: "elicitation_complete",
    mcp_server_name: "string",
    elicitation_id: "string",
    uuid: "string",
    session_id: "string",
  },

  // ─── Tool Use Summary ────────────────────────────────────────────────
  tool_use_summary: {
    type: "tool_use_summary",
    summary: "string",            // e.g. "Read 2 files, wrote 1 file"
    preceding_tool_use_ids: ["string[]"],
    uuid: "string",
    session_id: "string",
  },

  // ─── Streamlined Text ────────────────────────────────────────────────
  // @internal — replaces full assistant message in streamlined output.
  // Only text content, thinking/tool_use blocks removed.
  streamlined_text: {
    type: "streamlined_text",
    text: "string",
    session_id: "string",
    uuid: "string",
  },

  // ─── Streamlined Tool Use Summary ────────────────────────────────────
  // @internal — replaces tool_use blocks in streamlined output.
  streamlined_tool_use_summary: {
    type: "streamlined_tool_use_summary",
    tool_summary: "string",      // e.g. "Read 2 files, wrote 1 file"
    session_id: "string",
    uuid: "string",
  },

  // ─── Prompt Suggestion ───────────────────────────────────────────────
  // Predicted next user prompt, emitted after each turn when
  // promptSuggestions is enabled in the initialize control request.
  prompt_suggestion: {
    type: "prompt_suggestion",
    suggestion: "string",
    uuid: "string",
    session_id: "string",
  },

  // ─── Control Request (child -> parent) ───────────────────────────────
  // The child asks the parent/SDK for something (permission, elicitation, etc.)
  control_request: {
    type: "control_request",
    request_id: "string (uuid)",
    request: "ControlRequestSubtype (see section 6)",
  },

  // ─── Control Cancel Request ──────────────────────────────────────────
  // Cancels a pending control_request (e.g., when abort signal fires).
  control_cancel_request: {
    type: "control_cancel_request",
    request_id: "string",
  },

  // ─── Keep Alive ──────────────────────────────────────────────────────
  keep_alive: {
    type: "keep_alive",
  },
};


// ═══════════════════════════════════════════════════════════════════════════
// 6. CONTROL REQUEST SUBTYPES  —  Rfz union
// ═══════════════════════════════════════════════════════════════════════════
//
// Control requests are bidirectional RPC. The child emits a control_request,
// the parent responds with a control_response matching the request_id.
//
// Schema name: Rfz (line 557977-557995)
//   z.union([
//     Interrupt,           // Xfz  — subtype:"interrupt"
//     CanUseTool,          // Mfz  — subtype:"can_use_tool"
//     Initialize,          // Dfz  — subtype:"initialize"
//     SetPermissionMode,   // Pfz  — subtype:"set_permission_mode"
//     SetModel,            // Wfz  — subtype:"set_model"
//     SetMaxThinkingTokens,// Gfz  — subtype:"set_max_thinking_tokens"
//     McpStatus,           // Zfz  — subtype:"mcp_status"
//     RewindFiles,         // ffz  — subtype:"rewind_files"
//     HookCallback,        // Tfz  — subtype:"hook_callback"
//     McpMessage,          // Nfz  — subtype:"mcp_message"
//     McpSetServers,       // Vfz  — subtype:"mcp_set_servers"
//     McpReconnect,        // vfz  — subtype:"mcp_reconnect"
//     McpToggle,           // kfz  — subtype:"mcp_toggle"
//     StopTask,            // Efz  — subtype:"stop_task"
//     ApplyFlagSettings,   // Lfz  — subtype:"apply_flag_settings"
//     Elicitation,         // yfz  — subtype:"elicitation"
//   ])

const CONTROL_REQUEST_SUBTYPES = {

  // ─── interrupt ───────────────────────────────────────────────────────
  // Interrupts the currently running conversation turn.
  // No fields beyond subtype. Response: empty success.
  interrupt: {
    subtype: "interrupt",
  },

  // ─── can_use_tool ────────────────────────────────────────────────────
  // Requests permission to execute a tool. The parent must respond with
  // either { behavior: "allow", ... } or { behavior: "deny", ... }.
  can_use_tool: {
    subtype: "can_use_tool",
    tool_name: "string",           // e.g. "Bash", "Write", "Read"
    input: {},                     // tool input parameters
    permission_suggestions: [],    // suggested permission rules (optional)
    blocked_path: "string (optional)",
    decision_reason: "string (optional)",
    tool_use_id: "string",        // unique ID for this tool invocation
    agent_id: "string (optional)",
    description: "string (optional)",
  },
  // Expected response schema (Rr6 union):
  can_use_tool_response_allow: {
    behavior: "allow",
    updatedInput: {},                          // potentially modified input
    updatedPermissions: "Permission[] (optional)",
    toolUseID: "string (optional)",
  },
  can_use_tool_response_deny: {
    behavior: "deny",
    message: "string",
    interrupt: "boolean (optional)",
    toolUseID: "string (optional)",
  },

  // ─── initialize ──────────────────────────────────────────────────────
  // Sent by the SDK consumer to configure the session before the first
  // user message. Sets up hooks, MCP servers, agents, etc.
  initialize: {
    subtype: "initialize",
    hooks: "Record<HookEvent, HookConfig[]> (optional)",
    sdkMcpServers: ["string[] (optional)"],    // MCP server names from SDK
    jsonSchema: "Record<string, unknown> (optional)",  // structured output schema
    systemPrompt: "string (optional)",
    appendSystemPrompt: "string (optional)",
    agents: "Record<string, AgentConfig> (optional)",
    promptSuggestions: "boolean (optional)",
  },
  // Expected response schema (E5O):
  initialize_response: {
    commands: [],                    // available slash commands
    agents: [],                      // available agents
    output_style: "string",
    available_output_styles: ["string[]"],
    models: [],                      // available models
    account: {},                     // account info
    pid: "number (optional)",        // CLI process PID
    fast_mode_state: "off|cooldown|on (optional)",
  },

  // ─── set_permission_mode ─────────────────────────────────────────────
  set_permission_mode: {
    subtype: "set_permission_mode",
    mode: "default | acceptEdits | bypassPermissions | plan",
  },

  // ─── set_model ───────────────────────────────────────────────────────
  set_model: {
    subtype: "set_model",
    model: "string (optional)",     // model name, or undefined for default
  },

  // ─── set_max_thinking_tokens ─────────────────────────────────────────
  set_max_thinking_tokens: {
    subtype: "set_max_thinking_tokens",
    max_thinking_tokens: "number | null",  // null = default, 0 = disabled
  },

  // ─── mcp_status ──────────────────────────────────────────────────────
  // Query the status of all MCP server connections.
  mcp_status: {
    subtype: "mcp_status",
  },
  // Expected response (L5O):
  mcp_status_response: {
    mcpServers: [{ name: "string", status: "string", /* ... */ }],
  },

  // ─── rewind_files ────────────────────────────────────────────────────
  // Rewind file changes made since a specific user message.
  rewind_files: {
    subtype: "rewind_files",
    user_message_id: "string",     // uuid of the user message to rewind to
    dry_run: "boolean (optional)",
  },
  // Expected response (y5O):
  rewind_files_response: {
    canRewind: true,
    error: "string (optional)",
    filesChanged: ["string[] (optional)"],
    insertions: "number (optional)",
    deletions: "number (optional)",
  },

  // ─── hook_callback ───────────────────────────────────────────────────
  // Delivers a hook callback result.
  hook_callback: {
    subtype: "hook_callback",
    callback_id: "string",
    input: {},                      // hook-specific input data
    tool_use_id: "string (optional)",
  },
  // Expected response: { async: true, asyncTimeout?: number } or hook result

  // ─── mcp_message ─────────────────────────────────────────────────────
  // Sends a JSON-RPC message to a specific MCP server.
  mcp_message: {
    subtype: "mcp_message",
    server_name: "string",
    message: {},                    // JSON-RPC request/notification
  },
  // Expected response: { mcp_response: any }

  // ─── mcp_set_servers ─────────────────────────────────────────────────
  // Replace the set of dynamically managed MCP servers.
  mcp_set_servers: {
    subtype: "mcp_set_servers",
    servers: "Record<string, McpServerConfig>",
  },
  // Expected response (R5O):
  mcp_set_servers_response: {
    added: ["string[]"],
    removed: ["string[]"],
    errors: "Record<string, string>",
  },

  // ─── mcp_reconnect ──────────────────────────────────────────────────
  mcp_reconnect: {
    subtype: "mcp_reconnect",
    serverName: "string",
  },

  // ─── mcp_toggle ──────────────────────────────────────────────────────
  mcp_toggle: {
    subtype: "mcp_toggle",
    serverName: "string",
    enabled: true,
  },

  // ─── stop_task ───────────────────────────────────────────────────────
  stop_task: {
    subtype: "stop_task",
    task_id: "string",
  },

  // ─── apply_flag_settings ─────────────────────────────────────────────
  // Merge settings into the flag settings layer.
  apply_flag_settings: {
    subtype: "apply_flag_settings",
    settings: "Record<string, unknown>",
  },

  // ─── elicitation ─────────────────────────────────────────────────────
  // Requests the SDK consumer to handle an MCP elicitation.
  elicitation: {
    subtype: "elicitation",
    mcp_server_name: "string",
    message: "string",
    mode: "form | url (optional)",
    url: "string (optional)",
    elicitation_id: "string (optional)",
    requested_schema: "Record<string, unknown> (optional)",
  },
  // Expected response (Tkq):
  elicitation_response: {
    action: "accept | decline | cancel",
    content: "Record<string, unknown> (optional)",
  },
};


// ═══════════════════════════════════════════════════════════════════════════
// 7. CONTROL RESPONSE SHAPES
// ═══════════════════════════════════════════════════════════════════════════
//
// Control responses wrap the actual result in a standard envelope.
//
// Schema: Nkq (line 558019-558024)

const CONTROL_RESPONSE = {
  type: "control_response",
  response: {
    // ── Success ──
    subtype: "success",
    request_id: "string",           // echoes the control_request.request_id
    response: {},                   // subtype-specific response data (optional)

    // ── Error ──
    // subtype: "error",
    // request_id: "string",
    // error: "string",
    // pending_permission_requests: ControlRequest[] (optional)
  },
};

// The camelCase -> snake_case normalizer QR1 (line 558051-558065):
// Incoming messages may use camelCase (requestId) or snake_case (request_id).
// QR1 normalizes: requestId -> request_id at both the top level and
// inside response objects. This supports both SDK styles.


// ═══════════════════════════════════════════════════════════════════════════
// 8. StdioTransport (Cr6) — local stdin/stdout transport
// ═══════════════════════════════════════════════════════════════════════════
//
// Class name in cli.js: Cr6 (line 558084)
// Used when no --sdk-url is provided. Reads from a readable stream (stdin
// or an async iterable of text lines) and writes to stdout.
//
// Constructor: new Cr6(inputStream, replayUserMessages)
//
// Key behaviors:
//
// read():
//   - Async generator that yields parsed messages from stdin.
//   - Splits input on "\n", parses each line as JSON.
//   - Filters out: keep_alive (consumed silently)
//   - Filters out: update_environment_variables (applies to process.env)
//   - Handles: control_response (resolves pending request promises)
//   - Yields: user, assistant, system, control_request messages
//   - If replayUserMessages is set, also yields control_response messages
//
// write(message):
//   - Serializes to JSON and writes to stdout with trailing "\n".
//   - L4(p6(message) + "\n")
//
// sendRequest(requestPayload, responseSchema, abortSignal):
//   - Sends a control_request with a random UUID as request_id.
//   - Returns a Promise that resolves when a matching control_response
//     arrives on stdin.
//   - The response is validated against responseSchema (Zod).
//   - If aborted, sends a control_cancel_request.
//
// processLine(line):
//   - Parses JSON, normalizes camelCase keys, dispatches by type.
//   - type:"keep_alive" -> ignored
//   - type:"update_environment_variables" -> applies to process.env
//   - type:"control_response" -> resolves pending sendRequest promise
//   - type:"user"|"assistant"|"system"|"control_request" -> yielded
//   - Unknown types -> logged and ignored

class StdioTransport {
  /**
   * @param {ReadableStream|AsyncIterable<string>} input - stdin or text stream
   * @param {boolean} replayUserMessages - echo back user/assistant/control_response
   */
  constructor(input, replayUserMessages) {
    this.input = input;
    this.replayUserMessages = replayUserMessages;
    this.pendingRequests = new Map(); // request_id -> { resolve, reject, schema, request }
    this.inputClosed = false;
    this.resolvedToolUseIds = new Set(); // dedup for can_use_tool
  }

  /** Async generator yielding parsed stdin messages. */
  async *read() {
    let buffer = "";
    for await (const chunk of this.input) {
      buffer += chunk;
      let newlineIdx;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const msg = await this.processLine(line);
        if (msg) yield msg;
      }
    }
    // Handle trailing content without newline
    if (buffer) {
      const msg = await this.processLine(buffer);
      if (msg) yield msg;
    }
    this.inputClosed = true;
    // Reject all pending requests
    for (const pending of this.pendingRequests.values()) {
      pending.reject(new Error("Tool permission stream closed before response received"));
    }
  }

  /** Process a single line of input. */
  async processLine(line) {
    if (!line) return;
    const msg = normalizeCamelToSnake(JSON.parse(line));

    // Silently consumed:
    if (msg.type === "keep_alive") return;

    // Apply environment variable updates:
    if (msg.type === "update_environment_variables") {
      for (const [key, value] of Object.entries(msg.variables)) {
        process.env[key] = value;
      }
      return;
    }

    // Resolve pending control_request promises:
    if (msg.type === "control_response") {
      const pending = this.pendingRequests.get(msg.response.request_id);
      if (!pending) {
        // May be a duplicate for an already-resolved tool use
        return;
      }
      this.pendingRequests.delete(msg.response.request_id);
      if (msg.response.subtype === "error") {
        pending.reject(new Error(msg.response.error));
      } else {
        const result = msg.response.response;
        if (pending.schema) {
          pending.resolve(pending.schema.parse(result));
        } else {
          pending.resolve({});
        }
      }
      // If replayUserMessages, also yield the control_response to stdout
      if (this.replayUserMessages) return msg;
      return;
    }

    // Yield known message types:
    if (["user", "control_request", "assistant", "system"].includes(msg.type)) {
      return msg;
    }

    // Unknown types are logged and dropped.
    console.warn(`Ignoring unknown message type: ${msg.type}`);
  }

  /** Write a message to stdout as JSON + newline. */
  async write(msg) {
    process.stdout.write(JSON.stringify(msg) + "\n");
  }

  /** Send a control_request and await the response. */
  async sendRequest(requestPayload, responseSchema, abortSignal) {
    const requestId = crypto.randomUUID();
    const envelope = {
      type: "control_request",
      request_id: requestId,
      request: requestPayload,
    };

    if (this.inputClosed) throw new Error("Stream closed");
    if (abortSignal?.aborted) throw new Error("Request aborted");

    await this.write(envelope);

    const onAbort = () => {
      this.write({ type: "control_cancel_request", request_id: requestId });
      const pending = this.pendingRequests.get(requestId);
      if (pending) pending.reject(new Error("Aborted"));
    };
    if (abortSignal) abortSignal.addEventListener("abort", onAbort, { once: true });

    try {
      return await new Promise((resolve, reject) => {
        this.pendingRequests.set(requestId, {
          request: envelope,
          resolve,
          reject,
          schema: responseSchema,
        });
      });
    } finally {
      if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
      this.pendingRequests.delete(requestId);
    }
  }
}


// ═══════════════════════════════════════════════════════════════════════════
// 9. SdkRemoteTransport (dR1) — WebSocket-backed transport
// ═══════════════════════════════════════════════════════════════════════════
//
// Class name in cli.js: dR1 (line 559635)
// Extends Cr6 (StdioTransport).
//
// Instead of reading from process.stdin, it:
//   1. Creates a PassThrough stream as its "input"
//   2. Creates a transport (WebSocket/Hybrid/SSE) connected to --sdk-url
//   3. Pipes WebSocket data -> PassThrough -> Cr6's read() parser
//   4. For writes, sends to the transport (WebSocket) instead of stdout
//
// Constructor: new dR1(sdkUrl, existingInput, replayUserMessages)
//
// The existingInput (if provided, e.g. from piped stdin) is also forwarded
// into the PassThrough, allowing both WS and stdin to feed messages.

class SdkRemoteTransport /* extends StdioTransport */ {
  /**
   * @param {string} sdkUrl - WebSocket URL for session ingress
   * @param {AsyncIterable<string>|null} existingInput - additional stdin input
   * @param {boolean} replayUserMessages
   */
  constructor(sdkUrl, existingInput, replayUserMessages) {
    // Create a PassThrough stream that acts as the "stdin" for the base class
    const inputStream = new (require("stream").PassThrough)({ encoding: "utf8" });
    // super(inputStream, replayUserMessages);

    this.inputStream = inputStream;
    this.url = new URL(sdkUrl);
    this.isBridge = process.env.CLAUDE_CODE_ENVIRONMENT_KIND === "bridge";

    // Get auth token for WebSocket headers
    const headers = {};
    const token = getSessionAccessToken(); // _G()
    if (token) headers.Authorization = `Bearer ${token}`;

    const runnerVersion = process.env.CLAUDE_CODE_ENVIRONMENT_RUNNER_VERSION;
    if (runnerVersion) headers["x-environment-runner-version"] = runnerVersion;

    // Header refresh function for reconnection
    const refreshHeaders = () => {
      const h = {};
      const t = getSessionAccessToken();
      if (t) h.Authorization = `Bearer ${t}`;
      const rv = process.env.CLAUDE_CODE_ENVIRONMENT_RUNNER_VERSION;
      if (rv) h["x-environment-runner-version"] = rv;
      return h;
    };

    // Create the appropriate transport based on env flags
    this.transport = createTransport(this.url, headers, sessionId(), refreshHeaders);

    // Wire up: transport data -> PassThrough -> base class read()
    this.transport.setOnData((data) => {
      inputStream.write(data);
      // In bridge+debug mode, also echo to stdout
      if (this.isBridge && this.isDebug) {
        process.stdout.write(data.endsWith("\n") ? data : data + "\n");
      }
    });

    this.transport.setOnClose(() => {
      inputStream.end();
    });

    // Connect the WebSocket
    this.transport.connect();

    // If CCR v2 is enabled, initialize the CCRClient
    if (isEnabled(process.env.CLAUDE_CODE_USE_CCR_V2)) {
      this.ccrClient = new CCRClient(this.transport, this.url);
      this.ccrClient.initialize();
    }

    // If there's additional input (piped stdin), forward it
    if (existingInput) {
      (async () => {
        for await (const chunk of existingInput) {
          inputStream.write(String(chunk).replace(/\n$/, "") + "\n");
        }
      })();
    }
  }

  /** Override write to send through transport instead of stdout. */
  async write(msg) {
    if (this.ccrClient) {
      await this.ccrClient.writeEvent(msg);
    } else {
      await this.transport.write(msg);
    }
    // In bridge mode, echo control_requests to stdout for bridge monitoring
    if (this.isBridge) {
      if (msg.type === "control_request" || this.isDebug) {
        process.stdout.write(JSON.stringify(msg) + "\n");
      }
    }
  }

  close() {
    this.transport.close();
    this.inputStream.end();
  }
}


// ═══════════════════════════════════════════════════════════════════════════
// 10. WebSocketTransport (Sr6) — raw WebSocket transport layer
// ═══════════════════════════════════════════════════════════════════════════
//
// Class name in cli.js: Sr6 (line 558460)
// Pure WebSocket transport with reconnection, ping/pong, and keep-alive.
//
// Constructor: new Sr6(url, headers, sessionId, refreshHeaders, options)
//
// Key behaviors:
//   - connect(): Opens WebSocket to url.href with headers
//   - Supports both Node.js `ws` module and Bun WebSocket
//   - Auto-reconnect with exponential backoff (1s -> 30s, 10min budget)
//   - Ping/pong every 10s to detect dead connections
//   - Keep-alive data frames every 5min (disabled in CLAUDE_CODE_REMOTE)
//   - Message buffering (ring buffer of 1000) for replay on reconnect
//   - X-Last-Request-Id header for server-side replay
//   - Close code 4003: token expired, refreshes headers and reconnects
//   - Permanent close codes: 1002, 4001, 4003 (if not refreshed)
//
// write(msg):
//   - If msg has a `uuid` field, buffers it for replay
//   - Serializes to JSON + "\n" and sends over WebSocket
//   - Logs: "Sending message type=<type> session=<id>"
//
// onData callback: receives raw text data from WebSocket messages

const WEBSOCKET_CONSTANTS = {
  MESSAGE_BUFFER_SIZE: 1000,       // ring buffer for replay
  INITIAL_RECONNECT_MS: 1000,     // first reconnect delay
  MAX_RECONNECT_MS: 30000,        // max reconnect delay
  RECONNECT_BUDGET_MS: 600000,    // 10 minute total reconnect budget
  PING_INTERVAL_MS: 10000,        // ping every 10s
  KEEPALIVE_INTERVAL_MS: 300000,  // keep-alive every 5min
  SLEEP_DETECTION_MS: 60000,      // gap > 60s = system sleep
  PERMANENT_CLOSE_CODES: [1002, 4001, 4003],
};


// ═══════════════════════════════════════════════════════════════════════════
// 11. HybridTransport (Ir6) — WS + HTTP POST for stream_events
// ═══════════════════════════════════════════════════════════════════════════
//
// Class name in cli.js: Ir6 (line 558909)
// Extends WebSocketTransport (Sr6).
//
// Activated by env: CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2=1
// (This is always set when the bridge spawns a child.)
//
// Purpose: The WebSocket is used for receiving messages from the server.
// For outgoing messages, stream_events are batched and sent via HTTP POST
// to improve reliability. Non-stream_event messages are also POSTed but
// individually, flushing the batch first.
//
// POST URL derivation (rfz function, line 558891-558896):
//   wss://host/v1/session_ingress/ws/<session-id>
//   becomes:
//   https://host/v1/session_ingress/session/<session-id>/events
//
//   Specifically:
//     - protocol: wss -> https, ws -> http
//     - path:     /ws/ -> /session/
//     - append:   /events
//
// write(msg):
//   - If msg.type === "stream_event":
//       Push to batchBuffer. Start 1s flush timer if not running.
//   - Otherwise:
//       Flush batch first, then POST this message individually.
//
// flushBatch():
//   - Collects all buffered stream_events
//   - POSTs { events: [...] } to the POST URL
//
// postEvents(events, debugLabel):
//   - Authorization: Bearer <session_ingress_token>
//   - Content-Type: application/json
//   - Body: { events: [...] }
//   - Retry: up to 10 times with exponential backoff (500ms -> 8s)
//   - 4xx (except 429): no retry
//   - 5xx, 429, network error: retry

const HYBRID_TRANSPORT_CONSTANTS = {
  MAX_RETRIES: 10,
  INITIAL_RETRY_MS: 500,
  MAX_RETRY_MS: 8000,
  BATCH_FLUSH_INTERVAL_MS: 1000,
};


// ═══════════════════════════════════════════════════════════════════════════
// 12. SSETransport (br6) — CCR v2 Server-Sent Events transport
// ═══════════════════════════════════════════════════════════════════════════
//
// Class name in cli.js: br6 (line 559039)
// Used when CLAUDE_CODE_USE_CCR_V2 is enabled.
//
// Instead of a WebSocket, uses Server-Sent Events (SSE) for the read side
// and HTTP POST for the write side.
//
// SSE URL derivation (from ykq factory, line 559376-559384):
//   wss://host/v1/session_ingress/ws/<session-id>
//   becomes:
//   https://host/v1/session_ingress/ws/<session-id>/worker/events/stream
//
//   Specifically:
//     - protocol: wss -> https
//     - append:   /worker/events/stream
//
// POST URL derivation (YTz function, line 559353-559356):
//   From SSE URL, strip trailing "/stream":
//   https://host/v1/session_ingress/ws/<session-id>/worker/events
//
// SSE frame format:
//   Each SSE frame can contain:
//   - id: <sequence_num>     — for dedup and resume
//   - data: <json>           — event data
//
//   The JSON data can be:
//   {
//     "client_event": {
//       "event_id": "string",
//       "event_type": "string",
//       "sequence_num": number,
//       "payload": { ... }    // the actual message (type, uuid, etc.)
//     }
//   }
//   or:
//   {
//     "catch_up_truncated": {
//       "from_sequence_num": number,
//       "at_sequence_num": number
//     }
//   }
//
// The transport extracts payload from client_event and feeds it to onData
// as a JSON line (just like WebSocket would).
//
// Reconnection:
//   - Uses `from_sequence_num` query param and `Last-Event-ID` header
//   - Tracks seen sequence numbers for dedup
//   - Same exponential backoff (1s -> 30s, 10min budget)
//   - Liveness timeout: 45s of no data triggers reconnect
//
// Authentication:
//   - Uses getSessionHeaders() which returns either:
//     { Authorization: "Bearer <jwt>" }  for JWT tokens
//     { Cookie: "sessionKey=<sk-ant-sid-...>" }  for session keys

const SSE_TRANSPORT_CONSTANTS = {
  INITIAL_RECONNECT_MS: 1000,
  MAX_RECONNECT_MS: 30000,
  RECONNECT_BUDGET_MS: 600000,
  LIVENESS_TIMEOUT_MS: 45000,
  PERMANENT_HTTP_CODES: [401, 403, 404],
  MAX_POST_RETRIES: 10,
  INITIAL_POST_RETRY_MS: 500,
  MAX_POST_RETRY_MS: 8000,
};


// ═══════════════════════════════════════════════════════════════════════════
// 13. TRANSPORT FACTORY (ykq)
// ═══════════════════════════════════════════════════════════════════════════
//
// Function name in cli.js: ykq (line 559376)
// Selects the appropriate transport based on environment variables.

function createTransport(url, headers, sessionId, refreshHeaders) {
  // CCR v2: SSE-based transport
  if (isEnabled(process.env.CLAUDE_CODE_USE_CCR_V2)) {
    const sseUrl = new URL(url.href);
    if (sseUrl.protocol === "wss:") sseUrl.protocol = "https:";
    else if (sseUrl.protocol === "ws:") sseUrl.protocol = "http:";
    sseUrl.pathname = sseUrl.pathname.replace(/\/$/, "") + "/worker/events/stream";
    return new SSETransport(sseUrl, headers, sessionId, refreshHeaders);
  }

  // WebSocket-based transports
  if (url.protocol === "ws:" || url.protocol === "wss:") {
    // Hybrid: WS for reads, HTTP POST for writes (stream_events)
    if (isEnabled(process.env.CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2)) {
      return new HybridTransport(url, headers, sessionId, refreshHeaders);
    }
    // Pure WebSocket
    return new WebSocketTransport(url, headers, sessionId, refreshHeaders);
  }

  throw new Error(`Unsupported protocol: ${url.protocol}`);
}

// Transport selection in SdkRemoteTransport constructor (BTz, line 565390-565406):
//
// function createSdkTransport(promptOrInput, options) {
//   let input;
//   if (typeof promptOrInput === "string" && promptOrInput.trim() !== "") {
//     // Wrap text prompt as a user message JSON line
//     input = asyncIterableFromArray([
//       JSON.stringify({
//         type: "user",
//         session_id: "",
//         message: { role: "user", content: promptOrInput },
//         parent_tool_use_id: null,
//       }),
//     ]);
//   } else {
//     input = promptOrInput; // already an async iterable
//   }
//   if (options.sdkUrl) {
//     return new SdkRemoteTransport(options.sdkUrl, input, options.replayUserMessages);
//   }
//   return new StdioTransport(input, options.replayUserMessages);
// }


// ═══════════════════════════════════════════════════════════════════════════
// 14. CCRClient (Ui8) — Claude Code Remote v2 worker lifecycle
// ═══════════════════════════════════════════════════════════════════════════
//
// Class name in cli.js: Ui8 (line 559399)
// Manages the worker lifecycle for CCR v2 sessions.
//
// Only used when CLAUDE_CODE_USE_CCR_V2=1.
// The CCRClient wraps the SSETransport and adds:
//   - Worker epoch management (CLAUDE_CODE_WORKER_EPOCH env var)
//   - Heartbeat reporting (every 20s)
//   - Worker state reporting (PUT /worker)
//   - Event wrapping (adds session_id, event_id, event_type, worker_epoch)
//   - Internal event storage (POST/GET /worker/internal-events)
//   - Event delivery acknowledgment (POST /events/<id>/delivery)
//
// HTTP endpoints (relative to session base URL):
//   PUT  /worker                    — report worker state
//   POST /worker/heartbeat          — heartbeat
//   POST /worker/internal-events    — write internal event
//   GET  /worker/internal-events    — read internal events (paginated)
//   POST /events/<event_id>/delivery — report event delivery status
//
// Worker states: "connected", "idle", "processing", etc.
// If a 409 (Conflict) is returned, the epoch is stale and the worker shuts down.

class CCRClient {
  /**
   * @param {SSETransport} transport
   * @param {URL} sessionUrl - http(s) URL of the session
   */
  constructor(transport, sessionUrl) {
    this.transport = transport;
    this.workerEpoch = 0;
    this.currentState = null;
    this.heartbeatTimer = null;

    // Derive base URL:  https://host/v1/session_ingress/ws/<session-id>
    const pathname = sessionUrl.pathname.replace(/\/$/, "");
    this.sessionBaseUrl = `${sessionUrl.protocol}//${sessionUrl.host}${pathname}`;
    this.sessionId = pathname.split("/").pop() || "";
  }

  async initialize() {
    const epoch = parseInt(process.env.CLAUDE_CODE_WORKER_EPOCH, 10);
    if (isNaN(epoch)) {
      throw new Error("CCRClient: CLAUDE_CODE_WORKER_EPOCH env var is missing or invalid");
    }
    this.workerEpoch = epoch;
    await this.reportState("connected");
    this.startHeartbeat();
    this.wireUpSSEEventHandler();
  }

  /** Wire up SSE event handler to report delivery acknowledgments. */
  wireUpSSEEventHandler() {
    if (!(this.transport instanceof SSETransport)) return;
    this.transport.setOnEvent((event) => {
      if (event.client_event) {
        this.reportDelivery(event.client_event.event_id, "received");
      } else if (event.catch_up_truncated) {
        // Some events were missed during reconnection
        const { from_sequence_num, at_sequence_num } = event.catch_up_truncated;
        console.error(
          `SSE catch-up truncated: missed events from seq ${from_sequence_num} to ${at_sequence_num}`
        );
      }
    });
  }

  /** Wrap a message in the CCR v2 event envelope. */
  createEvent(eventType, payload, { isCompaction = false, eventMetadata } = {}) {
    return {
      session_id: this.sessionId,
      event_id: crypto.randomUUID(),
      event_type: eventType,
      payload: payload,
      ...(eventMetadata && { event_metadata: eventMetadata }),
      worker_epoch: this.workerEpoch,
      ...(isCompaction && { is_compaction: true }),
    };
  }

  /** Write a stream-json message through the transport, wrapped as CCR event. */
  async writeEvent(msg) {
    const event = this.createEvent(msg.type, msg);
    await this.transport.write(event);
  }

  /** Report worker state to the server. */
  async reportState(state) {
    if (state === this.currentState) return;
    await this.request("put", "/worker", {
      session_id: this.sessionId,
      worker_status: state,
      worker_epoch: this.workerEpoch,
    }, "PUT worker");
    this.currentState = state;
  }

  /** Send heartbeat. */
  async sendHeartbeat() {
    await this.request("post", "/worker/heartbeat", {
      session_id: this.sessionId,
      worker_epoch: this.workerEpoch,
    }, "Heartbeat", { timeout: 5000 });
  }

  /** Report event delivery status. */
  async reportDelivery(eventId, status) {
    await this.request("post", `/events/${eventId}/delivery`, {
      status: status,
      worker_epoch: this.workerEpoch,
    }, `Delivery ${eventId}`);
  }

  /** Handle 409 Conflict (epoch mismatch). */
  handleEpochMismatch() {
    console.error("CCRClient: Epoch mismatch (409), shutting down");
    this.close();
    this.transport.close();
    process.exit(1);
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => this.sendHeartbeat(), 20000);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  close() {
    this.stopHeartbeat();
  }
}

const CCR_CONSTANTS = {
  HEARTBEAT_INTERVAL_MS: 20000,  // 20s
};


// ═══════════════════════════════════════════════════════════════════════════
// 15. TOKEN REFRESH FLOW
// ═══════════════════════════════════════════════════════════════════════════
//
// The bridge manages JWT token lifetimes for child sessions.
//
// Function: rfq (line 541344) — token refresh scheduler
//
// Flow:
//   1. Bridge receives work item with session_ingress_token (JWT)
//   2. Bridge spawns child with CLAUDE_CODE_SESSION_ACCESS_TOKEN=<jwt>
//   3. Bridge schedules a refresh for each session:
//      - Decodes JWT to get exp (expiration time)
//      - Schedules refresh 5 minutes before expiration (lfq = 300000ms)
//   4. When refresh fires:
//      a. Bridge gets a new OAuth token via getAccessToken()
//      b. Sends to child via stdin:
//         { "type": "update_environment_variables",
//           "variables": { "CLAUDE_CODE_SESSION_ACCESS_TOKEN": "<new-jwt>" } }
//      c. Child's StdioTransport.processLine() applies it to process.env
//      d. Schedules follow-up refresh in 30 minutes (ifq = 1800000ms)
//   5. If getAccessToken() fails, retries up to 3 times with 60s delays
//
// The child also reads CLAUDE_CODE_SESSION_ACCESS_TOKEN from process.env
// for every HTTP request (via _G() / getSessionAccessToken()), so the
// update_environment_variables message ensures seamless token rotation.
//
// For WebSocket reconnections, the transport calls refreshHeaders() which
// re-reads the env var, picking up any token updates.

const TOKEN_REFRESH_CONSTANTS = {
  REFRESH_BUFFER_MS: 300000,       // 5 minutes before expiry
  FOLLOW_UP_REFRESH_MS: 1800000,   // 30 minutes after successful refresh
  MAX_REFRESH_FAILURES: 3,
  RETRY_DELAY_MS: 60000,           // 60s between failed refresh attempts
};


// ═══════════════════════════════════════════════════════════════════════════
// 16. BRIDGE SESSION SPAWNING
// ═══════════════════════════════════════════════════════════════════════════
//
// Function: Ffq (line 540774) — creates the session spawner
// Function: spawn() — spawns a child claude process
//
// The bridge spawns children with these exact args:
//   [
//     "--print",
//     "--sdk-url", "<wss://host/v1/session_ingress/ws/SESSION_ID>",
//     "--session-id", "<SESSION_ID>",
//     "--input-format", "stream-json",
//     "--output-format", "stream-json",
//     "--replay-user-messages",
//     ...(verbose ? ["--verbose"] : []),
//     ...(debugFile ? ["--debug-file", debugFile] : []),
//     ...(permissionMode ? ["--permission-mode", permissionMode] : []),
//   ]
//
// Environment variables set for the child:
//   CLAUDE_CODE_OAUTH_TOKEN: undefined          (cleared)
//   CLAUDE_CODE_ENVIRONMENT_KIND: "bridge"
//   CLAUDE_CODE_SESSION_ACCESS_TOKEN: <jwt>     (session ingress token)
//   CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2: "1"
//   CLAUDE_CODE_FORCE_SANDBOX: "1"              (if sandbox enabled)
//
// Child stdio: ['pipe', 'pipe', 'pipe']
//   - stdin:  bridge writes update_environment_variables for token refresh
//   - stdout: bridge reads JSON lines, parses for activity tracking and
//             control_request forwarding (permission requests -> onPermissionRequest)
//   - stderr: captured for debug logging
//
// The bridge monitors child stdout (line 540847-540891):
//   - Parses each line as JSON
//   - Tracks "activities" (text, tool_start, result, error)
//   - Detects control_request messages:
//     - subtype:"can_use_tool" -> forwarded to onPermissionRequest callback
//     - subtype:"interrupt" -> kills child process
//
// Session lifecycle:
//   - spawn() returns a handle with: done, activities, kill(), forceKill(),
//     writeStdin(), updateAccessToken()
//   - done is a Promise<"completed"|"interrupted"|"failed">
//   - Child exit codes: 0=completed, SIGTERM/SIGINT=interrupted, other=failed


// ═══════════════════════════════════════════════════════════════════════════
// 17. SESSION INGRESS URL CONSTRUCTION
// ═══════════════════════════════════════════════════════════════════════════
//
// Function: XR1 (line 541323)
//
// Constructs the WebSocket URL for the session ingress endpoint.

function buildSessionIngressUrl(apiBaseUrl, sessionId) {
  const isLocalhost = apiBaseUrl.includes("localhost") || apiBaseUrl.includes("127.0.0.1");
  const protocol = isLocalhost ? "ws" : "wss";
  const version = isLocalhost ? "v2" : "v1";
  const host = apiBaseUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return `${protocol}://${host}/${version}/session_ingress/ws/${sessionId}`;
  // Example: wss://api.anthropic.com/v1/session_ingress/ws/550e8400-e29b-41d4-a716-446655440000
}


// ═══════════════════════════════════════════════════════════════════════════
// 18. WORK SECRET DECODING
// ═══════════════════════════════════════════════════════════════════════════
//
// Function: DR1 (line 541306)
//
// The bridge receives "work items" from the server via long-polling.
// Each work item has a `secret` field that is base64url-encoded JSON.

function decodeWorkSecret(base64urlSecret) {
  const json = Buffer.from(base64urlSecret, "base64url").toString("utf-8");
  const secret = JSON.parse(json);

  // Validate version
  if (!secret || typeof secret !== "object" || secret.version !== 1) {
    throw new Error(`Unsupported work secret version`);
  }

  // Required fields:
  // - session_ingress_token: JWT for authenticating with session ingress
  // - api_base_url: base URL for the API
  if (typeof secret.session_ingress_token !== "string" || secret.session_ingress_token.length === 0) {
    throw new Error("Invalid work secret: missing or empty session_ingress_token");
  }
  if (typeof secret.api_base_url !== "string") {
    throw new Error("Invalid work secret: missing api_base_url");
  }

  return secret;
  // Returns: { version: 1, session_ingress_token: "sk-ant-si-...", api_base_url: "https://..." }
}

// Token format detection (used in gM6, line 196386):
//
// function getSessionHeaders() {
//   const token = getSessionAccessToken();
//   if (!token) return {};
//   if (token.startsWith("sk-ant-sid")) {
//     // Session key format: sent as Cookie
//     const headers = { Cookie: `sessionKey=${token}` };
//     const orgUuid = process.env.CLAUDE_CODE_ORGANIZATION_UUID;
//     if (orgUuid) headers["X-Organization-Uuid"] = orgUuid;
//     return headers;
//   }
//   // JWT format: sent as Bearer token
//   return { Authorization: `Bearer ${token}` };
// }


// ═══════════════════════════════════════════════════════════════════════════
// UTILITY: camelCase -> snake_case normalizer
// ═══════════════════════════════════════════════════════════════════════════
//
// Function: QR1 (line 558051)

function normalizeCamelToSnake(msg) {
  if (msg === null || typeof msg !== "object") return msg;
  // Top-level: requestId -> request_id
  if ("requestId" in msg && !("request_id" in msg)) {
    msg.request_id = msg.requestId;
    delete msg.requestId;
  }
  // Nested response: requestId -> request_id
  if ("response" in msg && msg.response !== null && typeof msg.response === "object") {
    const resp = msg.response;
    if ("requestId" in resp && !("request_id" in resp)) {
      resp.request_id = resp.requestId;
      delete resp.requestId;
    }
  }
  return msg;
}


// ═══════════════════════════════════════════════════════════════════════════
// SUMMARY: Message Flow Diagram
// ═══════════════════════════════════════════════════════════════════════════
//
// BRIDGE MODE (--sdk-url):
//
//   Server                      Child Process
//   (session_ingress)           (claude --print --sdk-url ...)
//        |                            |
//        |  <-- WS/SSE connect -->    |  (SdkRemoteTransport/dR1)
//        |                            |
//        |  --- user message -------> |  type:"user"
//        |  <-- system:init --------- |  type:"system" subtype:"init"
//        |  <-- control_request ----- |  type:"control_request" subtype:"can_use_tool"
//        |  --- control_response ---> |  type:"control_response" subtype:"success"
//        |  <-- assistant ----------- |  type:"assistant"
//        |  <-- stream_event -------- |  type:"stream_event" (partial chunks)
//        |  <-- result --------------- |  type:"result" subtype:"success"
//        |                            |
//   Bridge Parent                     |
//   (via child stdin)                 |
//        |  --- update_env_vars ----> |  type:"update_environment_variables"
//        |  --- keep_alive ---------> |  type:"keep_alive"
//
//
// LOCAL MODE (no --sdk-url):
//
//   SDK Consumer / Parent          Child Process
//   (writes to child stdin)        (claude --print --input-format stream-json)
//        |                            |
//        |  --- user message -------> |  type:"user"
//        |  <-- system:init --------- |  type:"system" subtype:"init"
//        |  <-- control_request ----- |  type:"control_request" subtype:"can_use_tool"
//        |  --- control_response ---> |  type:"control_response" subtype:"success"
//        |  <-- assistant ----------- |  type:"assistant"
//        |  <-- result -------------- |  type:"result" subtype:"success"
//        |                            |
//        |  If --replay-user-messages:
//        |  <-- user (echo) --------- |  type:"user" (echoed back)
//        |  <-- assistant (echo) ---- |  type:"assistant" (echoed back)
//        |  <-- control_response ---- |  type:"control_response" (echoed back)


// ═══════════════════════════════════════════════════════════════════════════
// APPENDIX: Environment Variables
// ═══════════════════════════════════════════════════════════════════════════
//
// CLAUDE_CODE_SESSION_ACCESS_TOKEN   — JWT or session key for API auth
// CLAUDE_CODE_ENVIRONMENT_KIND       — "bridge" when spawned by bridge
// CLAUDE_CODE_POST_FOR_SESSION_INGRESS_V2 — "1" enables HybridTransport
// CLAUDE_CODE_USE_CCR_V2             — "1" enables SSE transport + CCRClient
// CLAUDE_CODE_WORKER_EPOCH           — integer epoch for CCR v2 worker
// CLAUDE_CODE_ENVIRONMENT_RUNNER_VERSION — runner version header
// CLAUDE_CODE_FORCE_SANDBOX          — "1" enables sandbox mode
// CLAUDE_CODE_REMOTE                 — "1" when running in remote mode
// CLAUDE_CODE_REMOTE_SESSION_ID      — remote session ID
// CLAUDE_CODE_INCLUDE_PARTIAL_MESSAGES — "1" enables stream_event output
// CLAUDE_CODE_OAUTH_TOKEN            — cleared by bridge for child
// CLAUDE_CODE_ORGANIZATION_UUID      — org UUID for session key auth
// CLAUDE_CODE_RESUME_INTERRUPTED_TURN — auto-resume interrupted turn


module.exports = {
  CLI_FLAGS,
  STDIN_MESSAGES,
  STDOUT_MESSAGES,
  CONTROL_REQUEST_SUBTYPES,
  CONTROL_RESPONSE,
  WEBSOCKET_CONSTANTS,
  HYBRID_TRANSPORT_CONSTANTS,
  SSE_TRANSPORT_CONSTANTS,
  CCR_CONSTANTS,
  TOKEN_REFRESH_CONSTANTS,
  buildSessionIngressUrl,
  decodeWorkSecret,
  normalizeCamelToSnake,
  createTransport,
};
