/**
 * teleport.js — Deobfuscated from cli.js
 *
 * The "Teleport" system allows a Claude Code session to be:
 *   1. Resumed locally from a remote session ID (--teleport <sessionId>)
 *   2. Created remotely from a local prompt (background task dispatch)
 *
 * Key flows:
 *   teleportResumeSession()         — validate repo, fetch logs, reconstruct
 *   createRemoteSession()           — package local state, POST /v1/sessions
 *   reconstructMessagesFromLog()    — turn raw session log entries into the
 *                                     internal message array the main loop uses
 *
 * Lines referenced from cli.js (beautified):
 *   TeleportOperationError          ~57165
 *   parseGitRemoteUrl               ~128032
 *   extractRepoSlug                 ~128055
 *   getRepoInfo                     ~127997
 *   getSession                      ~196870
 *   extractBranchFromSession        ~196892
 *   makeAuthHeaders                 ~196863
 *   fetchSessionLogs (ingress)      ~197127
 *   fetchSessionLogsImpl            ~197133
 *   sendEventToRemoteSession        ~196896
 *   normalizeAttachment             ~418998
 *   reconstructMessagesFromLog      ~419024
 *   reconstructWithTurnState        ~419027
 *   generateTitleAndBranch          ~419438
 *   generateTitle                   ~419485
 *   ensureGitClean                  ~419489
 *   gitFetchOrigin                  ~419500
 *   ensureBranchUpstream            ~419510
 *   checkoutBranch                  ~419534
 *   getCurrentBranch                ~419556
 *   buildResumeMessages             ~419560
 *   checkoutTeleportBranch          ~419563
 *   validateSessionRepo             ~419578
 *   teleportResumeSession           ~419613
 *   detectTeleportErrors            ~419698
 *   checkPrerequisites              ~419408
 *   createFromPromptAndTeleport     ~419727
 *   fetchAndReconstructSession      ~419733
 *   pollSessionEvents               ~419772
 *   createRemoteSession             ~419806
 *   TITLE_BRANCH_PROMPT             ~419926
 *   makeSystemResumeMessage         ~419432
 *   makeTeleportContextMessage      ~419432
 *   makeBranchStatusMessage         ~419427
 *   removeUnmatchedToolUses         ~519470
 *   filterOrphanedThinkingMessages  ~520579
 *   filterWhitespaceOnlyAssistant   ~520528
 *   isSessionLogEntry               ~516178
 *   fetchEnvironments               ~419286
 *   truncateString                  ~130987
 *   getSessionUrl                   ~419987
 */

import { randomUUID } from "crypto";
import { relative as relativePath } from "path";

// ─── External helpers (provided by the runtime) ───────────────────────────────
//   log(msg)                    — debug logger (originally `y`)
//   logError(err)               — error logger (originally `$6`)
//   trackEvent(name, props)     — telemetry (originally `n`)
//   trackMetric(level, key, p)  — metric tracking (originally `w8`)
//   getConfig()                 — { BASE_API_URL, ... } (originally `r7()`)
//   getAuthState()              — { accessToken } (originally `z4()`)
//   getOrgUuid()                — string (originally `ny()`)
//   getWorkingDir()             — current cwd (originally `HA()`)
//   getProjectDir()             — project root (originally `y1()`)
//   getModelId()                — current model string (originally `c3()`)
//   getUserSettings()           — settings object (originally `SA()`)
//   getAuthCredentials()        — { accessToken, orgUUID } (originally `xN()`)
//   ensureAuthenticated()       — ensure login (originally `HO()`)
//   isFeatureEnabled(flag)      — organization feature flag (originally `ZH()`)
//   isGitClean(opts)            — check git status (originally `Va()`)
//   getCurrentRevision()        — HEAD sha (originally `TN()`)
//   getSystemPrompt(agents)     — system prompt builder (originally `Qq()`)
//   queryModel(opts)            — fast model query (originally `hM()`)
//   safeJsonParse(str)          — JSON.parse wrapper (originally `s3()`)
//   axios                       — HTTP client (originally `g8`)
//   chalk                       — terminal colors (originally `H1`)
//   zod                         — schema validation (originally `x`)
//   gitExec(cwd, args)          — run git command (originally `M8(eA(), args)`)
//   gitCwd()                    — git working directory (originally `eA()`)

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Error type
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Thrown when a teleport operation fails in a user-facing way.
 * Carries both a plain `message` (for logs) and a chalk-formatted
 * `formattedMessage` (for terminal output).
 */
class TeleportOperationError extends Error {
  /** @type {string} */
  formattedMessage;

  /**
   * @param {string} message          — Plain text error description.
   * @param {string} formattedMessage — Chalk-formatted string for terminal display.
   */
  constructor(message, formattedMessage) {
    super(message);
    this.formattedMessage = formattedMessage;
    this.name = "TeleportOperationError";
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Git URL Parsing
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Parses a git remote URL into `{ host, owner, name }`.
 *
 * Handles:
 *   - SSH:   git@github.com:owner/repo.git
 *   - HTTPS: https://github.com/owner/repo.git
 *   - Git:   git://github.com/owner/repo.git
 *
 * @param {string} remoteUrl
 * @returns {{ host: string, owner: string, name: string } | null}
 */
function parseGitRemoteUrl(remoteUrl) {
  const url = remoteUrl.trim();

  // SSH format: git@host:owner/repo.git
  const sshMatch = url.match(/^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (sshMatch?.[1] && sshMatch[2] && sshMatch[3]) {
    if (!isValidGitHost(sshMatch[1])) return null;
    return { host: sshMatch[1], owner: sshMatch[2], name: sshMatch[3] };
  }

  // Protocol format: https://host/owner/repo.git
  const protoMatch = url.match(
    /^(https?|ssh|git):\/\/(?:[^@]+@)?([^/:]+(?::\d+)?)\/([^/]+)\/([^/]+?)(?:\.git)?$/,
  );
  if (protoMatch?.[1] && protoMatch[2] && protoMatch[3] && protoMatch[4]) {
    const protocol = protoMatch[1];
    const fullHost = protoMatch[2];
    const hostWithoutPort = fullHost.split(":")[0] ?? "";
    if (!isValidGitHost(hostWithoutPort)) return null;
    return {
      host: protocol === "https" || protocol === "http" ? fullHost : hostWithoutPort,
      owner: protoMatch[3],
      name: protoMatch[4],
    };
  }

  return null;
}

/**
 * Extracts "owner/name" from a git URL. Falls back to a simple slash-split
 * for shorthand notations like "owner/repo".
 *
 * @param {string} url
 * @returns {string | null}
 */
function extractRepoSlug(url) {
  const trimmed = url.trim();
  const parsed = parseGitRemoteUrl(trimmed);
  if (parsed) {
    if (parsed.host !== "github.com") return null;
    return `${parsed.owner}/${parsed.name}`;
  }
  // Shorthand: "owner/repo" or "owner/repo.git"
  if (!trimmed.includes("://") && !trimmed.includes("@") && trimmed.includes("/")) {
    const parts = trimmed.split("/");
    if (parts.length === 2 && parts[0] && parts[1]) {
      const name = parts[1].replace(/\.git$/, "");
      return `${parts[0]}/${name}`;
    }
  }
  log(`Could not parse repository from: ${trimmed}`);
  return null;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Repository Detection
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Detects the current git repository from the working directory's remote URL.
 * Caches results per project directory.
 *
 * @returns {Promise<{ host: string, owner: string, name: string } | null>}
 */
async function getRepoInfo() {
  const projectDir = getProjectDir();
  if (repoInfoCache.has(projectDir)) return repoInfoCache.get(projectDir) ?? null;
  try {
    const remoteUrl = await getGitRemoteUrl();
    log(`Git remote URL: ${remoteUrl}`);
    if (!remoteUrl) {
      log("No git remote URL found");
      repoInfoCache.set(projectDir, null);
      repoSlugCache.set(projectDir, null);
      return null;
    }
    const parsed = parseGitRemoteUrl(remoteUrl);
    log(
      `Parsed repository: ${parsed ? `${parsed.host}/${parsed.owner}/${parsed.name}` : null} from URL: ${remoteUrl}`,
    );
    repoInfoCache.set(projectDir, parsed);
    if (parsed && parsed.host === "github.com") {
      repoSlugCache.set(projectDir, `${parsed.owner}/${parsed.name}`);
    } else {
      repoSlugCache.set(projectDir, null);
    }
    return parsed;
  } catch (err) {
    log(`Error detecting repository: ${err}`);
    repoInfoCache.set(projectDir, null);
    repoSlugCache.set(projectDir, null);
    return null;
  }
}

/** @type {Map<string, { host: string, owner: string, name: string } | null>} */
const repoInfoCache = new Map();
/** @type {Map<string, string | null>} */
const repoSlugCache = new Map();

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Session API Client
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Builds the standard Authorization + Content-Type + anthropic-version headers.
 * @param {string} accessToken
 * @returns {Record<string, string>}
 */
function makeAuthHeaders(accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
  };
}

/**
 * Fetches a session object from the Sessions API.
 *
 * GET /v1/sessions/:sessionId
 *
 * @param {string} sessionId
 * @returns {Promise<object>} — The full session document from the API.
 * @throws On 401 (expired), 404 (not found), or other server errors.
 */
async function getSession(sessionId) {
  const { accessToken, orgUUID } = await getAuthCredentials();
  const url = `${getConfig().BASE_API_URL}/v1/sessions/${sessionId}`;
  const headers = {
    ...makeAuthHeaders(accessToken),
    "anthropic-beta": "ccr-byoc-2025-07-29",
    "x-organization-uuid": orgUUID,
  };
  const response = await axios.get(url, {
    headers,
    timeout: 15_000,
    validateStatus: (status) => status < 500,
  });
  if (response.status !== 200) {
    const apiMessage = response.data?.error?.message;
    if (response.status === 404) throw new Error(`Session not found: ${sessionId}`);
    if (response.status === 401)
      throw new Error("Session expired. Please run /login to sign in again.");
    throw new Error(
      apiMessage || `Failed to fetch session: ${response.status} ${response.statusText}`,
    );
  }
  return response.data;
}

/**
 * Extracts the first branch name from the session's git_repository outcome.
 *
 * @param {object} sessionData — Full session document.
 * @returns {string | undefined}
 */
function extractBranchFromSession(sessionData) {
  return sessionData.session_context.outcomes?.find(
    (outcome) => outcome.type === "git_repository",
  )?.git_info?.branches[0];
}

/**
 * Sends a user message event to a remote session via the REST API.
 *
 * POST /v1/sessions/:sessionId/events
 *
 * @param {string} sessionId
 * @param {string} messageContent
 * @returns {Promise<boolean>} — true on success, false on failure.
 */
async function sendEventToRemoteSession(sessionId, messageContent) {
  try {
    const { accessToken, orgUUID } = await getAuthCredentials();
    const url = `${getConfig().BASE_API_URL}/v1/sessions/${sessionId}/events`;
    const headers = {
      ...makeAuthHeaders(accessToken),
      "anthropic-beta": "ccr-byoc-2025-07-29",
      "x-organization-uuid": orgUUID,
    };
    const payload = {
      events: [
        {
          uuid: randomUUID(),
          session_id: sessionId,
          type: "user",
          parent_tool_use_id: null,
          message: { role: "user", content: messageContent },
        },
      ],
    };
    log(`[sendEventToRemoteSession] Sending event to session ${sessionId}`);
    const response = await axios.post(url, payload, {
      headers,
      validateStatus: (s) => s < 500,
    });
    if (response.status === 200 || response.status === 201) {
      log(`[sendEventToRemoteSession] Successfully sent event to session ${sessionId}`);
      return true;
    }
    log(
      `[sendEventToRemoteSession] Failed with status ${response.status}: ${JSON.stringify(response.data)}`,
    );
    return false;
  } catch (err) {
    log(
      `[sendEventToRemoteSession] Error: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Session Log Fetching
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Fetches the session log lines via the session-ingress endpoint.
 *
 * GET /v1/session_ingress/session/:sessionId
 *
 * @param {string} sessionId
 * @param {string} accessToken
 * @param {string} orgUuid
 * @returns {Promise<object[] | null>} — Array of log-line objects, or null on failure.
 */
async function fetchSessionLogs(sessionId, accessToken, orgUuid) {
  const url = `${getConfig().BASE_API_URL}/v1/session_ingress/session/${sessionId}`;
  log(`[session-ingress] Fetching session logs from: ${url}`);
  const headers = { ...makeAuthHeaders(accessToken), "x-organization-uuid": orgUuid };
  return await fetchSessionLogsImpl(sessionId, url, headers);
}

/**
 * Implementation for fetching and parsing session log lines.
 *
 * @param {string} sessionId
 * @param {string} url
 * @param {Record<string, string>} headers
 * @returns {Promise<object[] | null>}
 */
async function fetchSessionLogsImpl(sessionId, url, headers) {
  try {
    const response = await axios.get(url, {
      headers,
      timeout: 20_000,
      validateStatus: (status) => status < 500,
      params: process.env.CLAUDE_AFTER_LAST_COMPACT
        ? { after_last_compact: true }
        : undefined,
    });

    if (response.status === 200) {
      const data = response.data;
      if (!data || typeof data !== "object" || !Array.isArray(data.loglines)) {
        logError(new Error(`Invalid session logs response format: ${JSON.stringify(data)}`));
        trackMetric("error", "session_get_fail_invalid_response");
        return null;
      }
      const logLines = data.loglines;
      log(`Fetched ${logLines.length} session logs for session ${sessionId}`);
      return logLines;
    }

    if (response.status === 404) {
      log(`No existing logs for session ${sessionId}`);
      trackMetric("warn", "session_get_no_logs_for_session");
      return [];
    }

    if (response.status === 401) {
      log("Auth token expired or invalid");
      trackMetric("error", "session_get_fail_bad_token");
      throw new Error("Your session has expired. Please run /login to sign in again.");
    }

    log(`Failed to fetch session logs: ${response.status} ${response.statusText}`);
    trackMetric("error", "session_get_fail_status", { status: response.status });
    return null;
  } catch (err) {
    logError(new Error(`Error fetching session logs: ${err.message}`));
    trackMetric("error", "session_get_fail_status", { status: err.status });
    return null;
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Message Reconstruction
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Checks whether a log entry is a recognized session event type
 * (user, assistant, attachment, system, or progress).
 *
 * @param {object} entry
 * @returns {boolean}
 */
function isSessionLogEntry(entry) {
  return (
    entry.type === "user" ||
    entry.type === "assistant" ||
    entry.type === "attachment" ||
    entry.type === "system" ||
    entry.type === "progress"
  );
}

/**
 * Normalizes attachment entries so that `new_file` / `new_directory` types
 * get converted to `file` / `directory` with a relative `displayPath`.
 *
 * @param {object} entry
 * @returns {object}
 */
function normalizeAttachment(entry) {
  if (entry.type !== "attachment") return entry;
  const attachment = entry.attachment;
  if (attachment.type === "new_file") {
    return {
      ...entry,
      attachment: {
        ...attachment,
        type: "file",
        displayPath: relativePath(getProjectDir(), attachment.filename),
      },
    };
  }
  if (attachment.type === "new_directory") {
    return {
      ...entry,
      attachment: {
        ...attachment,
        type: "directory",
        displayPath: relativePath(getProjectDir(), attachment.path),
      },
    };
  }
  if (!("displayPath" in attachment)) {
    const filePath =
      "filename" in attachment
        ? attachment.filename
        : "path" in attachment
          ? attachment.path
          : "skillDir" in attachment
            ? attachment.skillDir
            : undefined;
    if (filePath) {
      return {
        ...entry,
        attachment: {
          ...attachment,
          displayPath: relativePath(getProjectDir(), filePath),
        },
      };
    }
  }
  return entry;
}

/**
 * Removes assistant messages whose *only* content blocks are tool_use calls
 * that never received matching tool_result replies.
 *
 * This prevents dangling tool invocations from confusing the model on resume.
 *
 * @param {object[]} messages — Array of internal message objects.
 * @returns {object[]}
 */
function removeUnmatchedToolUses(messages) {
  // Collect all tool_use IDs and all tool_result IDs
  const toolUseIds = new Set();
  const toolResultIds = new Set();

  for (const msg of messages) {
    if (msg.type !== "user" && msg.type !== "assistant") continue;
    const content = msg.message.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === "tool_use") toolUseIds.add(block.id);
      if (block.type === "tool_result") toolResultIds.add(block.tool_use_id);
    }
  }

  // IDs that were used but never got a result
  const unmatchedIds = new Set([...toolUseIds].filter((id) => !toolResultIds.has(id)));
  if (unmatchedIds.size === 0) return messages;

  return messages.filter((msg) => {
    if (msg.type !== "assistant") return true;
    const content = msg.message.content;
    if (!Array.isArray(content)) return true;

    // Collect tool_use IDs in this assistant message
    const msgToolUseIds = [];
    for (const block of content) {
      if (block.type === "tool_use") msgToolUseIds.push(block.id);
    }
    if (msgToolUseIds.length === 0) return true;

    // Keep the message only if not ALL of its tool_uses are unmatched
    return !msgToolUseIds.every((id) => unmatchedIds.has(id));
  });
}

/**
 * Filters out assistant messages that contain ONLY thinking/redacted_thinking
 * blocks, unless another assistant message with the same `message.id` also
 * has non-thinking content (which means the thinking block is needed for
 * context).
 *
 * @param {object[]} messages
 * @returns {object[]}
 */
function filterOrphanedThinkingMessages(messages) {
  // Collect message IDs of assistant messages that have real (non-thinking) content
  const idsWithRealContent = new Set();
  for (const msg of messages) {
    if (msg.type !== "assistant") continue;
    const content = msg.message.content;
    if (!Array.isArray(content)) continue;
    if (
      content.some(
        (block) => block.type !== "thinking" && block.type !== "redacted_thinking",
      ) &&
      msg.message.id
    ) {
      idsWithRealContent.add(msg.message.id);
    }
  }

  return messages.filter((msg) => {
    if (msg.type !== "assistant") return true;
    const content = msg.message.content;
    if (!Array.isArray(content) || content.length === 0) return true;

    // If it has any non-thinking content, keep it
    if (
      !content.every(
        (block) => block.type === "thinking" || block.type === "redacted_thinking",
      )
    )
      return true;

    // If another message with the same ID has real content, keep the thinking
    if (msg.message.id && idsWithRealContent.has(msg.message.id)) return true;

    // Otherwise it's orphaned thinking — drop it
    trackEvent("tengu_filtered_orphaned_thinking_message", {
      messageUUID: msg.uuid,
      messageId: msg.message.id,
      blockCount: content.length,
    });
    return false;
  });
}

/**
 * Checks whether all content blocks in an array are empty-text blocks
 * (text blocks where the text is undefined or whitespace-only).
 *
 * @param {object[]} contentBlocks
 * @returns {boolean}
 */
function isWhitespaceOnlyContent(contentBlocks) {
  if (contentBlocks.length === 0) return false;
  for (const block of contentBlocks) {
    if (block.type !== "text") return false;
    if (block.text !== undefined && block.text.trim() !== "") return false;
  }
  return true;
}

/**
 * Removes assistant messages whose content is entirely whitespace-only text
 * blocks. When such a message is removed between two user messages, the
 * adjacent user messages are merged.
 *
 * @param {object[]} messages
 * @returns {object[]}
 */
function filterWhitespaceOnlyAssistantMessages(messages) {
  let hadWhitespaceOnly = false;
  const filtered = messages.filter((msg) => {
    if (msg.type !== "assistant") return true;
    const content = msg.message.content;
    if (!Array.isArray(content) || content.length === 0) return true;
    if (isWhitespaceOnlyContent(content)) {
      hadWhitespaceOnly = true;
      trackEvent("tengu_filtered_whitespace_only_assistant", {
        messageUUID: msg.uuid,
      });
      return false;
    }
    return true;
  });

  if (!hadWhitespaceOnly) return messages;

  // Merge adjacent user messages that resulted from removing assistant messages
  const merged = [];
  for (const msg of filtered) {
    const last = merged[merged.length - 1];
    if (msg.type === "user" && last?.type === "user") {
      merged[merged.length - 1] = mergeUserMessages(last, msg);
    } else {
      merged.push(msg);
    }
  }
  return merged;
}

/**
 * Determines the "turn interruption state" of a message array.
 *
 * Looks at the last non-system, non-progress message:
 *   - If it's an assistant message, the turn completed normally → "none".
 *   - If it's a user message that is meta/compact → "none".
 *   - If it's a user message that is a tool_result → "interrupted_turn".
 *   - If it's a user message (regular) → "interrupted_prompt".
 *   - Otherwise → "none".
 *
 * @param {object[]} messages
 * @returns {{ kind: "none" } | { kind: "interrupted_turn" } | { kind: "interrupted_prompt", message: object }}
 */
function detectTurnInterruptionState(messages) {
  if (messages.length === 0) return { kind: "none" };

  let lastRelevant;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.type !== "system" && msg.type !== "progress") {
      lastRelevant = msg;
      break;
    }
  }
  if (!lastRelevant) return { kind: "none" };
  if (lastRelevant.type === "assistant") return { kind: "none" };
  if (lastRelevant.type === "user") {
    if (lastRelevant.isMeta || lastRelevant.isCompactSummary) return { kind: "none" };
    if (isToolResultMessage(lastRelevant)) return { kind: "interrupted_turn" };
    return { kind: "interrupted_prompt", message: lastRelevant };
  }
  return { kind: "none" };
}

/**
 * Returns true if a user message is a tool_result message.
 * @param {object} msg
 * @returns {boolean}
 */
function isToolResultMessage(msg) {
  return (
    msg.type === "user" &&
    ((Array.isArray(msg.message.content) &&
      msg.message.content[0]?.type === "tool_result") ||
      Boolean(msg.toolUseResult))
  );
}

/**
 * Extracts a flat list of internal messages from raw session log entries.
 * Shorthand for reconstructWithTurnState(log).messages.
 *
 * @param {object[]} logEntries — Raw session log entries.
 * @returns {object[]}         — Reconstructed internal message array.
 */
function reconstructMessagesFromLog(logEntries) {
  return reconstructWithTurnState(logEntries).messages;
}

/**
 * Full reconstruction pipeline:
 *   1. Normalize attachments (new_file → file, etc.)
 *   2. Strip unknown permission modes
 *   3. Remove unmatched tool_use blocks (MV1)
 *   4. Filter orphaned thinking-only assistant messages (sc6)
 *   5. Filter whitespace-only assistant messages (ac6)
 *   6. Detect turn interruption state
 *   7. If the turn was interrupted mid-tool, append a "Continue" meta message
 *   8. If the last real message is a user message, insert a
 *      "No response requested." assistant placeholder after it
 *
 * @param {object[]} logEntries
 * @returns {{ messages: object[], turnInterruptionState: object }}
 */
function reconstructWithTurnState(logEntries) {
  try {
    // 1. Normalize attachment entries
    const normalized = logEntries.map(normalizeAttachment);

    // 2. Strip unknown permission modes
    const validPermissionModes = new Set(KNOWN_PERMISSION_MODES);
    for (const entry of normalized) {
      if (
        entry.type === "user" &&
        entry.permissionMode !== undefined &&
        !validPermissionModes.has(entry.permissionMode)
      ) {
        entry.permissionMode = undefined;
      }
    }

    // 3. Remove assistant messages with unmatched tool_use blocks
    const withoutUnmatched = removeUnmatchedToolUses(normalized);

    // 4. Filter orphaned thinking-only messages
    const withoutOrphanedThinking = filterOrphanedThinkingMessages(withoutUnmatched);

    // 5. Filter whitespace-only assistant messages
    const cleaned = filterWhitespaceOnlyAssistantMessages(withoutOrphanedThinking);

    // 6. Detect if the turn was interrupted
    const interruptionState = detectTurnInterruptionState(cleaned);

    let turnState;
    if (interruptionState.kind === "interrupted_turn") {
      // Insert a "Continue from where you left off." meta user message
      const [continueMessage] = splitContentBlocks([
        makeUserMessage({ content: "Continue from where you left off.", isMeta: true }),
      ]);
      cleaned.push(continueMessage);
      turnState = { kind: "interrupted_prompt", message: continueMessage };
    } else {
      turnState = interruptionState;
    }

    // 7. Find last non-system, non-progress message
    let lastRealIndex = -1;
    for (let i = cleaned.length - 1; i >= 0; i--) {
      const msg = cleaned[i];
      if (msg.type !== "system" && msg.type !== "progress") {
        lastRealIndex = i;
        break;
      }
    }

    // 8. If it's a user message, insert a "No response requested." assistant placeholder
    if (lastRealIndex !== -1 && cleaned[lastRealIndex].type === "user") {
      cleaned.splice(
        lastRealIndex + 1,
        0,
        makeAssistantMessage({ content: NO_RESPONSE_PLACEHOLDER }),
      );
    }

    return { messages: cleaned, turnInterruptionState: turnState };
  } catch (err) {
    logError(err);
    throw err;
  }
}

/** Placeholder text inserted when the last message is from the user. */
const NO_RESPONSE_PLACEHOLDER = "No response requested.";

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Title & Branch Generation
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Prompt template for the model to generate a session title and branch name.
 * The `{description}` placeholder is replaced with the actual task description.
 */
const TITLE_BRANCH_PROMPT = `You are coming up with a succinct title and git branch name for a coding session based on the provided description. The title should be clear, concise, and accurately reflect the content of the coding task.
You should keep it short and simple, ideally no more than 6 words. Avoid using jargon or overly technical terms unless absolutely necessary. The title should be easy to understand for anyone reading it.
Use sentence case for the title (capitalize only the first word and proper nouns), not Title Case.

The branch name should be clear, concise, and accurately reflect the content of the coding task.
You should keep it short and simple, ideally no more than 4 words. The branch should always start with "claude/" and should be all lower case, with words separated by dashes.

Return a JSON object with "title" and "branch" fields.

Example 1: {"title": "Fix login button not working on mobile", "branch": "claude/fix-mobile-login-button"}
Example 2: {"title": "Update README with installation instructions", "branch": "claude/update-readme"}
Example 3: {"title": "Improve performance of data processing script", "branch": "claude/improve-data-processing"}

Here is the session description:
<description>{description}</description>
Please generate a title and branch name for this session.`;

/**
 * Uses a fast model query to generate a short title and a `claude/...` branch
 * name from a task description.
 *
 * Falls back to a truncated description + "claude/task" on any error.
 *
 * @param {string}      description
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ title: string, branchName: string }>}
 */
async function generateTitleAndBranch(description, signal) {
  const fallbackTitle = truncateString(description, 75);
  const fallbackBranch = "claude/task";

  try {
    const prompt = TITLE_BRANCH_PROMPT.replace("{description}", description);
    const result = await queryModel({
      systemPrompt: getSystemPrompt([]),
      userPrompt: prompt,
      outputFormat: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: {
            title: { type: "string" },
            branch: { type: "string" },
          },
          required: ["title", "branch"],
          additionalProperties: false,
        },
      },
      signal,
      options: {
        querySource: "teleport_generate_title",
        agents: [],
        isNonInteractiveSession: false,
        hasAppendSystemPrompt: false,
        mcpTools: [],
      },
    });

    const contentBlock = result.message.content[0];
    if (contentBlock?.type !== "text") return { title: fallbackTitle, branchName: fallbackBranch };

    const parsed = safeJsonParse(contentBlock.text.trim());
    const validated = zod
      .object({ title: zod.string(), branch: zod.string() })
      .safeParse(parsed);

    if (validated.success) {
      return {
        title: validated.data.title || fallbackTitle,
        branchName: validated.data.branch || fallbackBranch,
      };
    }
    return { title: fallbackTitle, branchName: fallbackBranch };
  } catch (err) {
    logError(new Error(`Error generating title and branch: ${err}`));
    return { title: fallbackTitle, branchName: fallbackBranch };
  }
}

/**
 * Convenience wrapper: generates just the title.
 * @param {string}      description
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
async function generateTitle(description, signal) {
  const { title } = await generateTitleAndBranch(description, signal);
  return title;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Git Operations
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Asserts that the current git working directory has no uncommitted changes
 * (untracked files are ignored). Throws TeleportOperationError if dirty.
 */
async function ensureGitClean() {
  if (!(await isGitClean({ ignoreUntracked: true }))) {
    trackEvent("tengu_teleport_error_git_not_clean", {});
    throw new TeleportOperationError(
      "Git working directory is not clean. Please commit or stash your changes before using --teleport.",
      chalk.red(
        "Error: Git working directory is not clean. Please commit or stash your changes before using --teleport.\n",
      ),
    );
  }
}

/**
 * Fetches from origin, optionally a specific branch.
 * Falls back to fetching just the ref if the refspec approach fails.
 *
 * @param {string} [branchName]
 */
async function gitFetchOrigin(branchName) {
  const args = branchName
    ? ["fetch", "origin", `${branchName}:${branchName}`]
    : ["fetch", "origin"];
  const { code, stderr } = await gitExec(gitCwd(), args);
  if (code !== 0) {
    if (branchName && stderr.includes("refspec")) {
      log(`Specific branch fetch failed, trying to fetch ref: ${branchName}`);
      const result = await gitExec(gitCwd(), ["fetch", "origin", branchName]);
      if (result.code !== 0)
        logError(new Error(`Failed to fetch from remote origin: ${result.stderr}`));
    } else {
      logError(new Error(`Failed to fetch from remote origin: ${stderr}`));
    }
  }
}

/**
 * Ensures a local branch has its upstream set to `origin/<branchName>`,
 * but only if that remote branch actually exists.
 *
 * @param {string} branchName
 */
async function ensureBranchUpstream(branchName) {
  // Check if upstream is already set
  const { code: upstreamCode } = await gitExec(gitCwd(), [
    "rev-parse",
    "--abbrev-ref",
    `${branchName}@{upstream}`,
  ]);
  if (upstreamCode === 0) {
    log(`Branch '${branchName}' already has upstream set`);
    return;
  }

  // Check if remote branch exists
  const { code: remoteCode } = await gitExec(gitCwd(), [
    "rev-parse",
    "--verify",
    `origin/${branchName}`,
  ]);
  if (remoteCode === 0) {
    log(`Setting upstream for '${branchName}' to 'origin/${branchName}'`);
    const { code, stderr } = await gitExec(gitCwd(), [
      "branch",
      "--set-upstream-to",
      `origin/${branchName}`,
      branchName,
    ]);
    if (code !== 0) log(`Failed to set upstream for '${branchName}': ${stderr}`);
    else log(`Successfully set upstream for '${branchName}'`);
  } else {
    log(`Remote branch 'origin/${branchName}' does not exist, skipping upstream setup`);
  }
}

/**
 * Checks out a branch, trying multiple strategies:
 *   1. Local checkout
 *   2. `git checkout -b <branch> --track origin/<branch>`
 *   3. `git checkout --track origin/<branch>`
 *
 * After successful checkout, sets the upstream tracking branch.
 *
 * @param {string} branchName
 * @throws {TeleportOperationError}
 */
async function checkoutBranch(branchName) {
  let { code, stderr } = await gitExec(gitCwd(), ["checkout", branchName]);
  if (code !== 0) {
    log(`Local checkout failed, trying to checkout from origin: ${stderr}`);
    const result = await gitExec(gitCwd(), [
      "checkout",
      "-b",
      branchName,
      "--track",
      `origin/${branchName}`,
    ]);
    code = result.code;
    stderr = result.stderr;
    if (code !== 0) {
      log(`Remote checkout with -b failed, trying without -b: ${stderr}`);
      const result2 = await gitExec(gitCwd(), [
        "checkout",
        "--track",
        `origin/${branchName}`,
      ]);
      code = result2.code;
      stderr = result2.stderr;
    }
  }

  if (code !== 0) {
    trackEvent("tengu_teleport_error_branch_checkout_failed", {});
    throw new TeleportOperationError(
      `Failed to checkout branch '${branchName}': ${stderr}`,
      chalk.red(`Failed to checkout branch '${branchName}'\n`),
    );
  }

  await ensureBranchUpstream(branchName);
}

/**
 * Returns the name of the currently checked-out branch.
 * @returns {Promise<string>}
 */
async function getCurrentBranch() {
  const { stdout } = await gitExec(gitCwd(), ["branch", "--show-current"]);
  return stdout.trim();
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Teleport Branch Checkout
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Attempts to check out the target teleport branch.
 *
 * If `branchName` is provided, fetches from origin and checks it out.
 * If checkout fails, stays on the current branch and returns the error.
 *
 * @param {string | undefined} branchName
 * @returns {Promise<{ branchName: string, branchError: Error | null }>}
 */
async function checkoutTeleportBranch(branchName) {
  try {
    const currentBefore = await getCurrentBranch();
    log(`Current branch before teleport: '${currentBefore}'`);

    if (branchName) {
      log(`Switching to branch '${branchName}'...`);
      await gitFetchOrigin(branchName);
      await checkoutBranch(branchName);
      const currentAfter = await getCurrentBranch();
      log(`Branch after checkout: '${currentAfter}'`);
    } else {
      log("No branch specified, staying on current branch");
    }

    return { branchName: await getCurrentBranch(), branchError: null };
  } catch (err) {
    const currentBranch = await getCurrentBranch();
    const error = err instanceof Error ? err : new Error(String(err));
    return { branchName: currentBranch, branchError: error };
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Repository Validation
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Validates that the user's current local repo matches the remote session's
 * associated repository.
 *
 * Possible return statuses:
 *   - "match"            — repos match (same owner/name, same host)
 *   - "no_repo_required" — session has no associated repo, or no source URL
 *   - "not_in_repo"      — session requires a repo but user is not in one
 *   - "mismatch"         — session repo does not match local repo
 *   - "error"            — validation failed
 *
 * @param {object} sessionData — Full session document from getSession().
 * @returns {Promise<{
 *   status: "match" | "no_repo_required" | "not_in_repo" | "mismatch" | "error",
 *   sessionRepo?: string,
 *   currentRepo?: string | null,
 *   sessionHost?: string,
 *   currentHost?: string,
 *   errorMessage?: string
 * }>}
 */
async function validateSessionRepo(sessionData) {
  const localRepo = await getRepoInfo();
  const localSlug = localRepo ? `${localRepo.owner}/${localRepo.name}` : null;

  // Find the git_repository source in the session context
  const gitSource = sessionData.session_context.sources.find(
    (source) => source.type === "git_repository",
  );

  if (!gitSource?.url) {
    log(
      localSlug
        ? "Session has no associated repository, proceeding without validation"
        : "Session has no repo requirement and not in git directory, proceeding",
    );
    return { status: "no_repo_required" };
  }

  const parsedSessionUrl = parseGitRemoteUrl(gitSource.url);
  const sessionSlug = parsedSessionUrl
    ? `${parsedSessionUrl.owner}/${parsedSessionUrl.name}`
    : extractRepoSlug(gitSource.url);

  if (!sessionSlug) return { status: "no_repo_required" };

  log(`Session is for repository: ${sessionSlug}, current repo: ${localSlug ?? "none"}`);

  if (!localSlug) {
    return {
      status: "not_in_repo",
      sessionRepo: sessionSlug,
      sessionHost: parsedSessionUrl?.host,
      currentRepo: null,
    };
  }

  const stripPort = (host) => host.replace(/:\d+$/, "");

  const slugsMatch = localSlug.toLowerCase() === sessionSlug.toLowerCase();
  const hostsMatch =
    !localRepo ||
    !parsedSessionUrl ||
    stripPort(localRepo.host.toLowerCase()) ===
      stripPort(parsedSessionUrl.host.toLowerCase());

  if (slugsMatch && hostsMatch) {
    return { status: "match", sessionRepo: sessionSlug, currentRepo: localSlug };
  }

  return {
    status: "mismatch",
    sessionRepo: sessionSlug,
    currentRepo: localSlug,
    sessionHost: parsedSessionUrl?.host,
    currentHost: localRepo?.host,
  };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Resume Messages
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Creates a system-level "informational" message entry.
 *
 * @param {string} content
 * @param {"suggestion"|"warning"|"error"} level
 * @param {string} [toolUseId]
 * @param {boolean} [preventContinuation]
 * @returns {object}
 */
function makeSystemInfoMessage(content, level, toolUseId, preventContinuation) {
  return {
    type: "system",
    subtype: "informational",
    content,
    isMeta: false,
    timestamp: new Date().toISOString(),
    uuid: generateUUID(),
    toolUseID: toolUseId,
    level,
    ...(preventContinuation && { preventContinuation }),
  };
}

/**
 * Creates a message indicating the branch status after a teleport resume.
 *
 * @param {Error | null} branchError — null means success; an Error means
 *   the branch checkout failed (session will be resumed on the current branch).
 * @returns {object} — A system informational message.
 */
function makeBranchStatusMessage(branchError) {
  if (branchError === null) {
    return makeSystemInfoMessage("Session resumed", "suggestion");
  }
  const errorText =
    branchError instanceof TeleportOperationError
      ? branchError.formattedMessage
      : branchError.message;
  return makeSystemInfoMessage(
    `Session resumed without branch: ${errorText}`,
    "warning",
  );
}

/**
 * Creates a meta user message telling the model that the session is being
 * continued from another machine and the working directory may have changed.
 *
 * @returns {object}
 */
function makeTeleportContextMessage() {
  return makeUserMessage({
    content: `This session is being continued from another machine. Application state may have changed. The updated working directory is ${getWorkingDir()}`,
    isMeta: true,
  });
}

/**
 * Builds the full list of messages for a resumed teleport session:
 *   1. Reconstructed messages from the original session log
 *   2. A teleport context message (meta)
 *   3. A branch status message (success/warning)
 *
 * @param {object[]} logEntries  — Raw session log entries.
 * @param {Error | null} branchError
 * @returns {object[]}
 */
function buildResumeMessages(logEntries, branchError) {
  return [
    ...reconstructMessagesFromLog(logEntries),
    makeTeleportContextMessage(),
    makeBranchStatusMessage(branchError),
  ];
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Prerequisites Check
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Checks teleport prerequisites and returns a set of error codes.
 *
 * Possible error codes:
 *   - "needsLogin"    — user must re-authenticate
 *   - "needsGitStash" — working directory has uncommitted changes
 *
 * @returns {Promise<Set<string>>}
 */
async function checkPrerequisites() {
  const errors = new Set();
  const [needsLogin, isClean] = await Promise.all([
    checkNeedsLogin(),
    checkIsGitClean(),
  ]);
  if (needsLogin) errors.add("needsLogin");
  if (!isClean) errors.add("needsGitStash");
  return errors;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Fetch Environments
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Fetches the list of available remote environments from the API.
 *
 * GET /v1/environment_providers
 *
 * @returns {Promise<Array<{ environment_id: string, name: string, kind: string }>>}
 */
async function fetchEnvironments() {
  const accessToken = getAuthState()?.accessToken;
  if (!accessToken) {
    throw new Error(
      "Claude Code web sessions require authentication with a Claude.ai account. " +
        "API key authentication is not sufficient. " +
        "Please run /login to authenticate, or check your authentication status with /status.",
    );
  }
  const orgUuid = await getOrgUuid();
  if (!orgUuid) throw new Error("Unable to get organization UUID");

  const url = `${getConfig().BASE_API_URL}/v1/environment_providers`;
  try {
    const headers = {
      ...makeAuthHeaders(accessToken),
      "x-organization-uuid": orgUuid,
    };
    const response = await axios.get(url, { headers, timeout: 15_000 });
    if (response.status !== 200) {
      throw new Error(
        `Failed to fetch environments: ${response.status} ${response.statusText}`,
      );
    }
    return response.data.environments;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    logError(error);
    throw new Error(`Failed to fetch environments: ${error.message}`);
  }
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Core Teleport: Resume Session
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Main entry point for `--teleport <sessionId>`.
 *
 * Validates that:
 *   1. Remote sessions are allowed by org policy.
 *   2. The user is authenticated with a Claude.ai account (not just an API key).
 *   3. The current local repo matches the session's associated repo.
 *
 * Then fetches the session log, extracts the branch, and returns the
 * reconstructed message array + branch name.
 *
 * @param {string}                         sessionId
 * @param {(phase: string) => void}        [onProgress] — Called with phase names:
 *   "validating", "fetching_logs", "fetching_branch".
 * @returns {Promise<{ log: object[], branch: string | undefined }>}
 * @throws {TeleportOperationError}
 */
async function teleportResumeSession(sessionId, onProgress) {
  if (!isFeatureEnabled("allow_remote_sessions")) {
    throw new Error("Remote sessions are disabled by your organization's policy.");
  }

  log(`Resuming code session ID: ${sessionId}`);

  try {
    const accessToken = getAuthState()?.accessToken;
    if (!accessToken) {
      trackEvent("tengu_teleport_resume_error", { error_type: "no_access_token" });
      throw new Error(
        "Claude Code web sessions require authentication with a Claude.ai account. " +
          "API key authentication is not sufficient. " +
          "Please run /login to authenticate, or check your authentication status with /status.",
      );
    }

    const orgUuid = await getOrgUuid();
    if (!orgUuid) {
      trackEvent("tengu_teleport_resume_error", { error_type: "no_org_uuid" });
      throw new Error("Unable to get organization UUID for constructing session URL");
    }

    onProgress?.("validating");

    // Fetch the session metadata
    const sessionData = await getSession(sessionId);

    // Validate that we're in the right repo
    const validation = await validateSessionRepo(sessionData);

    switch (validation.status) {
      case "match":
      case "no_repo_required":
        break;

      case "not_in_repo": {
        trackEvent("tengu_teleport_error_repo_not_in_git_dir_sessions_api", {
          sessionId,
        });
        const repoLabel =
          validation.sessionHost &&
          validation.sessionHost.toLowerCase() !== "github.com"
            ? `${validation.sessionHost}/${validation.sessionRepo}`
            : validation.sessionRepo;
        throw new TeleportOperationError(
          `You must run claude --teleport ${sessionId} from a checkout of ${repoLabel}.`,
          chalk.red(
            `You must run claude --teleport ${sessionId} from a checkout of ${chalk.bold(repoLabel)}.\n`,
          ),
        );
      }

      case "mismatch": {
        trackEvent("tengu_teleport_error_repo_mismatch_sessions_api", { sessionId });
        const hostsDiffer =
          validation.sessionHost &&
          validation.currentHost &&
          validation.sessionHost.replace(/:\d+$/, "").toLowerCase() !==
            validation.currentHost.replace(/:\d+$/, "").toLowerCase();
        const expectedLabel = hostsDiffer
          ? `${validation.sessionHost}/${validation.sessionRepo}`
          : validation.sessionRepo;
        const actualLabel = hostsDiffer
          ? `${validation.currentHost}/${validation.currentRepo}`
          : validation.currentRepo;
        throw new TeleportOperationError(
          `You must run claude --teleport ${sessionId} from a checkout of ${expectedLabel}.\nThis repo is ${actualLabel}.`,
          chalk.red(
            `You must run claude --teleport ${sessionId} from a checkout of ${chalk.bold(expectedLabel)}.\nThis repo is ${chalk.bold(actualLabel)}.\n`,
          ),
        );
      }

      case "error":
        throw new TeleportOperationError(
          validation.errorMessage || "Failed to validate session repository",
          chalk.red(
            `Error: ${validation.errorMessage || "Failed to validate session repository"}\n`,
          ),
        );

      default: {
        const _exhaustive = validation.status;
        throw new Error(`Unhandled repo validation status: ${_exhaustive}`);
      }
    }

    // Fetch logs and reconstruct
    return await fetchAndReconstructSession(
      sessionId,
      orgUuid,
      accessToken,
      onProgress,
      sessionData,
    );
  } catch (err) {
    if (err instanceof TeleportOperationError) throw err;
    const error = err instanceof Error ? err : new Error(String(err));
    logError(error);
    trackEvent("tengu_teleport_resume_error", {
      error_type: "resume_session_id_catch",
    });
    throw new TeleportOperationError(
      error.message,
      chalk.red(`Error: ${error.message}\n`),
    );
  }
}

/**
 * Fetches session logs, filters them to recognized message types, and
 * extracts the branch from session outcomes.
 *
 * @param {string}                  sessionId
 * @param {string}                  orgUuid
 * @param {string}                  accessToken
 * @param {(phase: string) => void} [onProgress]
 * @param {object}                  [sessionData] — Pre-fetched session document.
 * @returns {Promise<{ log: object[], branch: string | undefined }>}
 */
async function fetchAndReconstructSession(
  sessionId,
  orgUuid,
  accessToken,
  onProgress,
  sessionData,
) {
  const startTime = Date.now();
  try {
    log(`[teleport] Starting fetch for session: ${sessionId}`);
    onProgress?.("fetching_logs");

    const fetchStart = Date.now();
    const logEntries = await fetchSessionLogs(sessionId, accessToken, orgUuid);
    log(`[teleport] Session logs fetched in ${Date.now() - fetchStart}ms`);

    if (logEntries === null) {
      throw new Error("Failed to fetch session logs");
    }

    const filterStart = Date.now();
    // Keep only recognized message types, exclude sidechain entries
    const filteredMessages = logEntries.filter(
      (entry) => isSessionLogEntry(entry) && !entry.isSidechain,
    );
    log(
      `[teleport] Filtered ${logEntries.length} entries to ${filteredMessages.length} messages in ${Date.now() - filterStart}ms`,
    );

    onProgress?.("fetching_branch");

    // Extract branch from session outcomes
    const branch = sessionData ? extractBranchFromSession(sessionData) : undefined;
    if (branch) log(`[teleport] Found branch: ${branch}`);

    log(`[teleport] Total teleportFromSessionsAPI time: ${Date.now() - startTime}ms`);
    return { log: filteredMessages, branch };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (axios.isAxiosError(err) && err.response?.status === 404) {
      trackEvent("tengu_teleport_error_session_not_found_404", { sessionId });
      throw new TeleportOperationError(
        `${sessionId} not found.`,
        `${sessionId} not found.\n${chalk.dim("Run /status in Claude Code to check your account.")}`,
      );
    }
    logError(error);
    throw new Error(`Failed to fetch session from Sessions API: ${error.message}`);
  }
}

/**
 * Polls session events from the REST API (used for background/non-subscribe
 * polling). Fetches all events, filters out env_manager_log and
 * control_response entries, and extracts the branch.
 *
 * GET /v1/sessions/:sessionId/events
 *
 * @param {string} sessionId
 * @returns {Promise<{ log: object[], branch: string | undefined }>}
 */
async function pollSessionEvents(sessionId) {
  const accessToken = getAuthState()?.accessToken;
  if (!accessToken) throw new Error("No access token for polling");
  const orgUuid = await getOrgUuid();
  if (!orgUuid) throw new Error("No org UUID for polling");

  const headers = {
    ...makeAuthHeaders(accessToken),
    "anthropic-beta": "ccr-byoc-2025-07-29",
    "x-organization-uuid": orgUuid,
  };
  const url = `${getConfig().BASE_API_URL}/v1/sessions/${sessionId}/events`;
  const response = await axios.get(url, { headers, timeout: 30_000 });

  if (response.status !== 200) {
    throw new Error(`Failed to fetch session events: ${response.statusText}`);
  }

  const data = response.data;
  if (!data?.data || !Array.isArray(data.data)) {
    throw new Error("Invalid events response");
  }

  const events = [];
  for (const event of data.data) {
    if (event && typeof event === "object" && "type" in event) {
      // Skip internal event types
      if (event.type === "env_manager_log" || event.type === "control_response")
        continue;
      if ("session_id" in event) events.push(event);
    }
  }

  let branch;
  try {
    const sessionData = await getSession(sessionId);
    branch = extractBranchFromSession(sessionData);
  } catch {
    // Branch extraction is optional
  }

  return { log: events, branch };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Core Teleport: Create Remote Session
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Creates a new remote session and dispatches a prompt to it.
 *
 * This is the "teleport to remote" flow (background task creation):
 *   1. Ensure authentication.
 *   2. Detect the local repository and current revision.
 *   3. Generate a title and branch name from the description.
 *   4. Fetch available environments and select one.
 *   5. POST /v1/sessions to create the session.
 *
 * @param {object}      options
 * @param {string}      [options.initialMessage]  — The user's prompt.
 * @param {string}      [options.description]     — Used for title/branch generation
 *   (falls back to initialMessage).
 * @param {AbortSignal} [options.signal]
 * @param {string}      [options.branchName]      — Override for git revision.
 * @returns {Promise<{ id: string, title: string } | null>}
 */
async function createRemoteSession(options) {
  if (!isFeatureEnabled("allow_remote_sessions")) {
    throw new Error("Remote sessions are disabled by your organization's policy.");
  }

  const { initialMessage, description, signal } = options;

  try {
    await ensureAuthenticated();

    const accessToken = getAuthState()?.accessToken;
    if (!accessToken) {
      logError(new Error("No access token found for remote session creation"));
      return null;
    }

    const orgUuid = await getOrgUuid();
    if (!orgUuid) {
      logError(
        new Error("Unable to get organization UUID for remote session creation"),
      );
      return null;
    }

    // ── Detect repository ──────────────────────────────────────────────────
    const repoInfo = await getRepoInfo();
    let gitSource = null;
    let gitOutcome = null;
    const { title, branchName } = await generateTitleAndBranch(
      description || initialMessage || "Background task",
      signal,
    );

    if (repoInfo) {
      const { host, owner, name } = repoInfo;
      const revision = options.branchName ?? (await getCurrentRevision()) ?? undefined;
      log(
        `[teleportToRemote] Git source: ${host}/${owner}/${name}, revision: ${revision ?? "none"}`,
      );
      gitSource = {
        type: "git_repository",
        url: `https://${host}/${owner}/${name}`,
        revision,
      };
      gitOutcome = {
        type: "git_repository",
        git_info: {
          type: "github",
          repo: `${owner}/${name}`,
          branches: [branchName],
        },
      };
    } else {
      log(
        "[teleportToRemote] No repository detected — session will have an empty sandbox",
      );
    }

    // ── Select environment ─────────────────────────────────────────────────
    const environments = await fetchEnvironments();
    if (!environments || environments.length === 0) {
      logError(new Error("No environments available for session creation"));
      return null;
    }

    const defaultEnvironmentId = getUserSettings()?.remote?.defaultEnvironmentId;
    const selectedEnv =
      (defaultEnvironmentId &&
        environments.find((env) => env.environment_id === defaultEnvironmentId)) ||
      environments.find((env) => env.kind !== "bridge") ||
      environments[0];

    if (!selectedEnv) {
      logError(new Error("No environments available for session creation"));
      return null;
    }

    if (defaultEnvironmentId) {
      const isDefault = selectedEnv.environment_id === defaultEnvironmentId;
      log(
        isDefault
          ? `Using configured default environment: ${defaultEnvironmentId}`
          : `Configured default environment ${defaultEnvironmentId} not found, using first available`,
      );
    }

    const environmentId = selectedEnv.environment_id;
    log(`Selected environment: ${environmentId} (${selectedEnv.name})`);

    // ── Build and POST the session payload ─────────────────────────────────
    const apiUrl = `${getConfig().BASE_API_URL}/v1/sessions`;
    const headers = {
      ...makeAuthHeaders(accessToken),
      "anthropic-beta": "ccr-byoc-2025-07-29",
      "x-organization-uuid": orgUuid,
    };

    const sessionContext = {
      sources: gitSource ? [gitSource] : [],
      outcomes: gitOutcome ? [gitOutcome] : [],
      model: getModelId(),
    };

    const initialEvents = initialMessage
      ? [
          {
            type: "event",
            data: {
              uuid: randomUUID(),
              session_id: "",
              type: "user",
              parent_tool_use_id: null,
              message: { role: "user", content: initialMessage },
            },
          },
        ]
      : [];

    const payload = {
      title,
      events: initialEvents,
      session_context: sessionContext,
      environment_id: environmentId,
    };

    log(`Creating session with payload: ${JSON.stringify(payload, null, 2)}`);

    const response = await axios.post(apiUrl, payload, { headers, signal });

    if (!(response.status === 200 || response.status === 201)) {
      logError(
        new Error(
          `API request failed with status ${response.status}: ${response.statusText}\n\nResponse data: ${JSON.stringify(response.data, null, 2)}`,
        ),
      );
      return null;
    }

    const sessionData = response.data;
    if (!sessionData || typeof sessionData.id !== "string") {
      logError(
        new Error(
          `Cannot determine session ID from API response: ${JSON.stringify(response.data)}`,
        ),
      );
      return null;
    }

    log(`Successfully created remote session: ${sessionData.id}`);
    return { id: sessionData.id, title: sessionData.title || title };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    logError(error);
    return null;
  }
}

/**
 * Convenience: creates a remote session from a prompt after running the
 * prerequisite error-detection UI. Used by the /remote-control flow.
 *
 * @param {object}      inkApp      — Ink render instance for error UI.
 * @param {string}      message     — The user's prompt.
 * @param {AbortSignal} signal
 * @param {string}      [branchName]
 * @returns {Promise<{ id: string, title: string } | null>}
 */
async function createFromPromptAndTeleport(inkApp, message, signal, branchName) {
  await detectAndResolveTeleportErrors(inkApp, new Set(["needsGitStash"]));
  return createRemoteSession({ initialMessage: message, signal, branchName });
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Session URL
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

/**
 * Determines the base Claude.ai URL based on whether the session or org
 * appears to be on a staging environment.
 *
 * @param {string} [sessionId]
 * @param {string} [orgId]
 * @returns {string}
 */
function getBaseClaudeUrl(sessionId, orgId) {
  const isStaging =
    sessionId?.includes("_staging_") === true ||
    orgId?.includes("staging") === true;
  return isStaging ? "https://claude-ai.staging.ant.dev" : "https://claude.ai";
}

/**
 * Returns the browser-accessible URL for a remote session.
 *
 * @param {string} sessionId
 * @param {string} [orgId]
 * @returns {string} — e.g. "https://claude.ai/code/<sessionId>"
 */
function getSessionUrl(sessionId, orgId) {
  return `${getBaseClaudeUrl(sessionId, orgId)}/code/${sessionId}`;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
//  Exports
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

export {
  // Error type
  TeleportOperationError,

  // Git URL parsing
  parseGitRemoteUrl,
  extractRepoSlug,

  // Repository detection
  getRepoInfo,

  // Session API
  makeAuthHeaders,
  getSession,
  extractBranchFromSession,
  sendEventToRemoteSession,

  // Log fetching
  fetchSessionLogs,
  fetchSessionLogsImpl,

  // Message reconstruction
  isSessionLogEntry,
  normalizeAttachment,
  removeUnmatchedToolUses,
  filterOrphanedThinkingMessages,
  filterWhitespaceOnlyAssistantMessages,
  reconstructMessagesFromLog,
  reconstructWithTurnState,
  detectTurnInterruptionState,

  // Title / branch
  TITLE_BRANCH_PROMPT,
  generateTitleAndBranch,
  generateTitle,

  // Git operations
  ensureGitClean,
  gitFetchOrigin,
  ensureBranchUpstream,
  checkoutBranch,
  getCurrentBranch,
  checkoutTeleportBranch,

  // Repo validation
  validateSessionRepo,

  // Resume messages
  makeSystemInfoMessage,
  makeBranchStatusMessage,
  makeTeleportContextMessage,
  buildResumeMessages,

  // Prerequisites
  checkPrerequisites,

  // Environments
  fetchEnvironments,

  // Core teleport
  teleportResumeSession,
  fetchAndReconstructSession,
  pollSessionEvents,
  createRemoteSession,
  createFromPromptAndTeleport,

  // Session URL
  getBaseClaudeUrl,
  getSessionUrl,

  // Constants
  NO_RESPONSE_PLACEHOLDER,
};
