/**
 * Claude Code Session REST API
 *
 * Reverse-engineered from cli.js (v2.1.63, build 2026-02-28).
 * All mangled identifiers have been renamed to meaningful names.
 *
 * The Sessions API manages remote Claude Code sessions (cloud sandboxes).
 * Each session has:
 *   - A unique ID
 *   - A title
 *   - A status ("idle" | "working" | "waiting" | "completed" | "archived" | "cancelled" | "rejected")
 *   - A session_context with git sources and outcomes
 *   - An environment (sandbox) where the agent runs
 *   - A sequence of events (user messages, agent responses)
 *
 * All endpoints live under `{BASE_API_URL}/v1/sessions` and require:
 *   - Bearer token authentication (OAuth access token)
 *   - The `anthropic-beta: ccr-byoc-2025-07-29` header
 *   - An `x-organization-uuid` header
 */

import { randomUUID } from "crypto";

// ---------------------------------------------------------------------------
// External dependencies (stubs — replace with your own implementations)
// ---------------------------------------------------------------------------

import axios from "axios";

// Re-use auth utilities from the OAuth module
import {
  getOauthConfig,
  getOAuthHeaders,
  getOAuthTokens,
  isOAuthTokenExpired,
  shouldUseClaudeAIAuth,
  proactiveTokenRefresh,
} from "../auth/oauth.js";

// ---------------------------------------------------------------------------
// Logging helpers
// ---------------------------------------------------------------------------

function logDebug(msg) {
  console.debug("[sessions]", msg);
}

function logError(err) {
  console.error("[sessions]", err);
}

function emitTelemetry(eventName, payload = {}) {
  // No-op telemetry placeholder
}

// ---------------------------------------------------------------------------
// § 1  Constants
// ---------------------------------------------------------------------------

/** Beta header required for all session API calls. */
const SESSIONS_BETA_HEADER = "ccr-byoc-2025-07-29";

/**
 * Retry backoff schedule for GET requests (in ms).
 * Original: `eC7` + `c$8`  (line 196982)
 */
const RETRY_DELAYS = [2000, 4000, 8000, 16000];
const MAX_RETRIES = RETRY_DELAYS.length;

/**
 * Max retries for event PUT (sync) requests.
 * Original: `V_1`
 */
const MAX_EVENT_SYNC_RETRIES = 3;

// ---------------------------------------------------------------------------
// § 2  Session Schema (Zod-equivalent plain object shape)
//      Original: JK9  (lines 196983-197006)
// ---------------------------------------------------------------------------

/**
 * @typedef {object} CodeSession
 * @property {string}  id          - unique session UUID
 * @property {string}  title       - display title
 * @property {string}  description - session description
 * @property {string}  status      - one of: idle, working, waiting, completed, archived, cancelled, rejected
 * @property {object|null} repo    - associated git repo info
 * @property {string}  repo.name
 * @property {{ login: string }} repo.owner
 * @property {string}  [repo.default_branch]
 * @property {string[]} turns      - turn IDs
 * @property {string}  created_at  - ISO timestamp
 * @property {string}  updated_at  - ISO timestamp
 */

const VALID_SESSION_STATUSES = [
  "idle",
  "working",
  "waiting",
  "completed",
  "archived",
  "cancelled",
  "rejected",
];

// ---------------------------------------------------------------------------
// § 3  Auth Preparation
//      Original: xN  (lines 196808-196817)
// ---------------------------------------------------------------------------

/**
 * Resolve the organization UUID from the cached OAuth profile.
 * Original: `ny`  (lines 196669-196677)
 *
 * @returns {Promise<string|null>}
 */
async function getOrganizationUUID() {
  // In the original code, this checks the global config store first,
  // then falls back to fetching the profile from the API.
  // Simplified here — the caller should provide it or fetch it.
  const tokens = getOAuthTokens();
  if (!tokens?.accessToken) return null;

  try {
    const config = getOauthConfig();
    const response = await axios.get(`${config.BASE_API_URL}/api/oauth/profile`, {
      headers: {
        Authorization: `Bearer ${tokens.accessToken}`,
        "Content-Type": "application/json",
      },
    });
    return response.data?.organization?.uuid ?? null;
  } catch {
    return null;
  }
}

/**
 * Prepare authentication for a session API request.
 * Ensures an OAuth token and organization UUID are available.
 *
 * Original: `xN`
 *
 * @returns {Promise<{ accessToken: string, orgUUID: string }>}
 * @throws {Error} if authentication or org UUID is unavailable
 */
async function prepareApiRequest() {
  const accessToken = getOAuthTokens()?.accessToken;
  if (accessToken === undefined) {
    throw new Error(
      "Claude Code web sessions require authentication with a Claude.ai account. " +
        "API key authentication is not sufficient. Please run /login to authenticate, " +
        "or check your authentication status with /status.",
    );
  }

  const orgUUID = await getOrganizationUUID();
  if (!orgUUID) {
    throw new Error("Unable to get organization UUID");
  }

  return { accessToken, orgUUID };
}

// ---------------------------------------------------------------------------
// § 4  Request Helpers
// ---------------------------------------------------------------------------

/**
 * Build the standard headers for session API calls.
 *
 * @param {string} accessToken
 * @param {string} orgUUID
 * @returns {object}
 */
function buildSessionHeaders(accessToken, orgUUID) {
  return {
    ...getOAuthHeaders(accessToken),
    "anthropic-beta": SESSIONS_BETA_HEADER,
    "x-organization-uuid": orgUUID,
  };
}

/**
 * Determine whether an Axios error is retryable (network error or 5xx).
 * Original: `jK9`  (lines 196780-196785)
 *
 * @param {Error} err
 * @returns {boolean}
 */
function isRetryableError(err) {
  if (!axios.isAxiosError(err)) return false;
  if (!err.response) return true; // network error
  if (err.response.status >= 500) return true;
  return false;
}

/**
 * Perform a GET request with exponential-backoff retries.
 * Original: `AS7` ("axiosGetWithRetry")  (lines 196786-196806)
 *
 * @param {string} url
 * @param {object} config - axios request config
 * @returns {Promise<object>} axios response
 */
async function axiosGetWithRetry(url, config) {
  let lastError;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await axios.get(url, config);
    } catch (err) {
      lastError = err;
      if (!isRetryableError(err)) throw err;
      if (attempt >= MAX_RETRIES) {
        logDebug(
          `Request failed after ${attempt + 1} attempts: ${err instanceof Error ? err.message : String(err)}`,
        );
        throw err;
      }
      const delay = RETRY_DELAYS[attempt] ?? 2000;
      logDebug(
        `Request failed (attempt ${attempt + 1}/${MAX_RETRIES + 1}), retrying in ${delay}ms: ${err instanceof Error ? err.message : String(err)}`,
      );
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastError;
}

/**
 * Extract an error message from an API error response body.
 * Original: `qQ8`  (lines 487525-487537)
 *
 * @param {any} data - response body
 * @returns {string|undefined}
 */
function extractErrorMessage(data) {
  if (!data || typeof data !== "object") return undefined;
  if ("message" in data && typeof data.message === "string") return data.message;
  if (
    "error" in data &&
    data.error !== null &&
    typeof data.error === "object" &&
    "message" in data.error &&
    typeof data.error.message === "string"
  ) {
    return data.error.message;
  }
  return undefined;
}

/**
 * Parse a GitHub repository URL into "owner/repo" form.
 * Original: `Cq6`
 *
 * @param {string} url - e.g. "https://github.com/owner/repo"
 * @returns {string|null} "owner/repo" or null
 */
function parseGitHubRepository(url) {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.replace(/^\//, "").replace(/\.git$/, "").split("/");
    if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  } catch {
    // not a valid URL
  }
  return null;
}

// ---------------------------------------------------------------------------
// § 5  List Sessions
//      Original: l$8 ("fetchCodeSessionsFromSessionsAPI")  (lines 196818-196862)
// ---------------------------------------------------------------------------

/**
 * Fetch all code sessions from the Sessions API.
 * Returns a normalized list of CodeSession objects.
 *
 * Original: `l$8`
 *
 * @returns {Promise<CodeSession[]>}
 */
export async function listSessions() {
  const { accessToken, orgUUID } = await prepareApiRequest();
  const config = getOauthConfig();
  const url = `${config.BASE_API_URL}/v1/sessions`;

  try {
    const headers = buildSessionHeaders(accessToken, orgUUID);
    const response = await axiosGetWithRetry(url, { headers });

    if (response.status !== 200) {
      throw new Error(`Failed to fetch code sessions: ${response.statusText}`);
    }

    return response.data.data.map((session) => {
      // Extract git repository info from session context
      const gitSource = session.session_context.sources.find(
        (src) => src.type === "git_repository",
      );

      let repo = null;
      if (gitSource?.url) {
        const ownerRepo = parseGitHubRepository(gitSource.url);
        if (ownerRepo) {
          const [owner, name] = ownerRepo.split("/");
          if (owner && name) {
            repo = {
              name,
              owner: { login: owner },
              default_branch: gitSource.revision || undefined,
            };
          }
        }
      }

      return {
        id: session.id,
        title: session.title || "Untitled",
        description: "",
        status: session.session_status,
        repo,
        turns: [],
        created_at: session.created_at,
        updated_at: session.updated_at,
      };
    });
  } catch (err) {
    const wrapped = err instanceof Error ? err : new Error(String(err));
    logError(wrapped);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// § 6  Get Session
//      Original: pM6 ("fetchSession")  (lines 196870-196891)
// ---------------------------------------------------------------------------

/**
 * Fetch a single session by ID.
 *
 * Original: `pM6`
 *
 * @param {string} sessionId
 * @returns {Promise<object>} raw session data from the API
 * @throws {Error} on 404, 401, or other HTTP errors
 */
export async function getSession(sessionId) {
  const { accessToken, orgUUID } = await prepareApiRequest();
  const config = getOauthConfig();
  const url = `${config.BASE_API_URL}/v1/sessions/${sessionId}`;

  const headers = buildSessionHeaders(accessToken, orgUUID);
  const response = await axios.get(url, {
    headers,
    timeout: 15000,
    validateStatus: (status) => status < 500,
  });

  if (response.status !== 200) {
    const errorMessage = response.data?.error?.message;
    if (response.status === 404) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (response.status === 401) {
      throw new Error(
        "Session expired. Please run /login to sign in again.",
      );
    }
    throw new Error(
      errorMessage ||
        `Failed to fetch session: ${response.status} ${response.statusText}`,
    );
  }

  return response.data;
}

// ---------------------------------------------------------------------------
// § 7  Get Branch from Session
//      Original: T_1 ("getBranchFromSession")  (lines 196892-196894)
// ---------------------------------------------------------------------------

/**
 * Extract the output branch name from a session's context.
 *
 * The branch is stored in session_context.outcomes where type is "git_repository".
 *
 * Original: `T_1`
 *
 * @param {object} session - raw session data from getSession()
 * @returns {string|undefined} the branch name, or undefined
 */
export function getBranchFromSession(session) {
  return session.session_context.outcomes?.find(
    (outcome) => outcome.type === "git_repository",
  )?.git_info?.branches[0];
}

// ---------------------------------------------------------------------------
// § 8  Fetch Session Events
//      Original: Zs4  (lines 419772-419804)
// ---------------------------------------------------------------------------

/**
 * Fetch all events for a session (messages, tool uses, etc.).
 * Also fetches the session to extract the output branch.
 *
 * Filters out internal event types (env_manager_log, control_response).
 *
 * Original: `Zs4`
 *
 * @param {string} sessionId
 * @returns {Promise<{ log: object[], branch: string|undefined }>}
 */
export async function fetchSessionEvents(sessionId) {
  const tokens = getOAuthTokens();
  const accessToken = tokens?.accessToken;
  if (!accessToken) throw new Error("No access token for polling");

  const orgUUID = await getOrganizationUUID();
  if (!orgUUID) throw new Error("No org UUID for polling");

  const config = getOauthConfig();
  const url = `${config.BASE_API_URL}/v1/sessions/${sessionId}/events`;
  const headers = {
    ...getOAuthHeaders(accessToken),
    "anthropic-beta": SESSIONS_BETA_HEADER,
    "x-organization-uuid": orgUUID,
  };

  const response = await axios.get(url, { headers, timeout: 30000 });

  if (response.status !== 200) {
    throw new Error(`Failed to fetch session events: ${response.statusText}`);
  }

  const body = response.data;
  if (!body?.data || !Array.isArray(body.data)) {
    throw new Error("Invalid events response");
  }

  // Filter out internal event types
  const events = [];
  for (const event of body.data) {
    if (event && typeof event === "object" && "type" in event) {
      // Skip internal-only event types
      if (event.type === "env_manager_log" || event.type === "control_response") {
        continue;
      }
      if ("session_id" in event) {
        events.push(event);
      }
    }
  }

  // Fetch the branch from the session itself
  let branch;
  try {
    const session = await getSession(sessionId);
    branch = getBranchFromSession(session);
  } catch {
    // branch extraction is best-effort
  }

  return { log: events, branch };
}

// ---------------------------------------------------------------------------
// § 9  Send Event to Session
//      Original: i$8 ("sendEventToRemoteSession")  (lines 196896-196936)
// ---------------------------------------------------------------------------

/**
 * Send a user message event to a remote session.
 *
 * Original: `i$8`
 *
 * @param {string}       sessionId - target session ID
 * @param {string|Array} content   - message content (string or content blocks)
 * @returns {Promise<boolean>} true on success
 */
export async function sendEventToSession(sessionId, content) {
  try {
    const { accessToken, orgUUID } = await prepareApiRequest();
    const config = getOauthConfig();
    const url = `${config.BASE_API_URL}/v1/sessions/${sessionId}/events`;
    const headers = buildSessionHeaders(accessToken, orgUUID);

    const payload = {
      events: [
        {
          uuid: randomUUID(),
          session_id: sessionId,
          type: "user",
          parent_tool_use_id: null,
          message: { role: "user", content },
        },
      ],
    };

    logDebug(`[sendEventToRemoteSession] Sending event to session ${sessionId}`);

    const response = await axios.post(url, payload, {
      headers,
      validateStatus: (status) => status < 500,
    });

    if (response.status === 200 || response.status === 201) {
      logDebug(
        `[sendEventToRemoteSession] Successfully sent event to session ${sessionId}`,
      );
      return true;
    }

    logDebug(
      `[sendEventToRemoteSession] Failed with status ${response.status}: ${JSON.stringify(response.data)}`,
    );
    return false;
  } catch (err) {
    logDebug(
      `[sendEventToRemoteSession] Error: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

// ---------------------------------------------------------------------------
// § 10  Create Session (primary — from teleport-to-remote flow)
//       Original: xb8  (lines 419806-419924)
// ---------------------------------------------------------------------------

/**
 * Fetch available environments (sandboxes) for session creation.
 * Original: `tc6`  (lines 419286-419305)
 *
 * @returns {Promise<Array<{ environment_id: string, name: string, kind: string }>>}
 */
export async function listEnvironments() {
  const tokens = getOAuthTokens();
  const accessToken = tokens?.accessToken;
  if (!accessToken) {
    throw new Error(
      "Claude Code web sessions require authentication with a Claude.ai account. " +
        "API key authentication is not sufficient.",
    );
  }

  const orgUUID = await getOrganizationUUID();
  if (!orgUUID) throw new Error("Unable to get organization UUID");

  const config = getOauthConfig();
  const url = `${config.BASE_API_URL}/v1/environment_providers`;

  const headers = {
    ...getOAuthHeaders(accessToken),
    "x-organization-uuid": orgUUID,
  };

  const response = await axios.get(url, { headers, timeout: 15000 });
  if (response.status !== 200) {
    throw new Error(
      `Failed to fetch environments: ${response.status} ${response.statusText}`,
    );
  }

  return response.data.environments;
}

/**
 * Create a new remote session via the teleport-to-remote flow.
 *
 * This is the primary creation path used by the CLI when a user runs
 * a "background task" or "teleports" a local session to the cloud.
 *
 * Original: `xb8`
 *
 * @param {object} params
 * @param {string}        [params.initialMessage]  - first user message to seed the session
 * @param {string}        [params.description]     - task description (used for title generation)
 * @param {AbortSignal}   [params.signal]          - abort signal
 * @param {string}        [params.branchName]      - override branch name
 * @returns {Promise<{ id: string, title: string }|null>} created session, or null on failure
 */
export async function createSession({
  initialMessage,
  description,
  signal,
  branchName,
} = {}) {
  // Ensure token is fresh
  await proactiveTokenRefresh();

  const tokens = getOAuthTokens();
  const accessToken = tokens?.accessToken;
  if (!accessToken) {
    logError(new Error("No access token found for remote session creation"));
    return null;
  }

  const orgUUID = await getOrganizationUUID();
  if (!orgUUID) {
    logError(
      new Error("Unable to get organization UUID for remote session creation"),
    );
    return null;
  }

  // Resolve environment
  let environments;
  try {
    environments = await listEnvironments();
  } catch (err) {
    logError(err);
    return null;
  }

  if (!environments || environments.length === 0) {
    logError(new Error("No environments available for session creation"));
    return null;
  }

  // Select environment: prefer configured default, then non-bridge, then first
  const defaultEnvId = undefined; // Would come from user settings
  const selectedEnv =
    (defaultEnvId && environments.find((e) => e.environment_id === defaultEnvId)) ||
    environments.find((e) => e.kind !== "bridge") ||
    environments[0];

  if (!selectedEnv) {
    logError(new Error("No environments available for session creation"));
    return null;
  }

  const environmentId = selectedEnv.environment_id;
  logDebug(`Selected environment: ${environmentId} (${selectedEnv.name})`);

  // Build session context
  // NOTE: In the original code, git repository info is detected from the
  // local working directory. Here we accept it as a parameter or omit it.
  const sessionContext = {
    sources: [],
    outcomes: [],
    model: "claude-sonnet-4-20250514", // Would come from getMainLoopModel()
  };

  // Build initial events
  const events = initialMessage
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

  const title = description || initialMessage || "Background task";

  const body = {
    title,
    events,
    session_context: sessionContext,
    environment_id: environmentId,
  };

  logDebug(`Creating session with payload: ${JSON.stringify(body, null, 2)}`);

  const config = getOauthConfig();
  const url = `${config.BASE_API_URL}/v1/sessions`;
  const headers = buildSessionHeaders(accessToken, orgUUID);

  const response = await axios.post(url, body, { headers, signal });

  if (!(response.status === 200 || response.status === 201)) {
    logError(
      new Error(
        `API request failed with status ${response.status}: ${response.statusText}\n\nResponse data: ${JSON.stringify(response.data, null, 2)}`,
      ),
    );
    return null;
  }

  const data = response.data;
  if (!data || typeof data.id !== "string") {
    logError(
      new Error(
        `Cannot determine session ID from API response: ${JSON.stringify(response.data)}`,
      ),
    );
    return null;
  }

  logDebug(`Successfully created remote session: ${data.id}`);
  return { id: data.id, title: data.title || title };
}

// ---------------------------------------------------------------------------
// § 11  Create Session (bridge / remote-control variant)
//       Original: t5z  (lines 487319-487438)
// ---------------------------------------------------------------------------

/**
 * Create a new session via the bridge/remote-control path.
 *
 * This variant is used by external integrations (GitHub App, etc.) that
 * create sessions on behalf of the user. It supports custom base URLs,
 * permission modes, and explicit git repository configuration.
 *
 * Original: `t5z`
 *
 * @param {object} params
 * @param {string}        params.environmentId   - target environment UUID
 * @param {string}        params.title           - session title
 * @param {Array}         params.events          - initial events array
 * @param {string}        [params.gitRepoUrl]    - git repository URL
 * @param {string}        [params.branch]        - branch name
 * @param {AbortSignal}   [params.signal]        - abort signal
 * @param {string}        [params.baseUrl]       - override API base URL
 * @param {function}      [params.getAccessToken] - custom token provider
 * @param {string}        [params.permissionMode] - e.g. "auto-approve"
 * @returns {Promise<string|null>} session ID, or null on failure
 */
export async function createSessionViaBridge({
  environmentId,
  title,
  events,
  gitRepoUrl,
  branch,
  signal,
  baseUrl,
  getAccessToken,
  permissionMode,
} = {}) {
  const accessToken = getAccessToken?.() ?? getOAuthTokens()?.accessToken;
  if (!accessToken) {
    logDebug("[bridge] No access token for session creation");
    return null;
  }

  const orgUUID = await getOrganizationUUID();
  if (!orgUUID) {
    logDebug("[bridge] No org UUID for session creation");
    return null;
  }

  // Build git source/outcome from the repo URL
  let gitSource = null;
  let gitOutcome = null;

  if (gitRepoUrl) {
    // Try parsing as a full remote URL
    const ownerRepo = parseGitHubRepository(gitRepoUrl);
    if (ownerRepo) {
      const [owner, name] = ownerRepo.split("/");
      if (owner && name) {
        gitSource = {
          type: "git_repository",
          url: `https://github.com/${owner}/${name}`,
          revision: branch || undefined,
        };
        gitOutcome = {
          type: "git_repository",
          git_info: {
            type: "github",
            repo: `${owner}/${name}`,
            branches: [`claude/${branch || "task"}`],
          },
        };
      }
    }
  }

  const body = {
    title,
    events,
    session_context: {
      sources: gitSource ? [gitSource] : [],
      outcomes: gitOutcome ? [gitOutcome] : [],
      model: "claude-sonnet-4-20250514", // Would come from getMainLoopModel()
    },
    environment_id: environmentId,
    source: "remote-control",
    ...(permissionMode && { permission_mode: permissionMode }),
  };

  const config = getOauthConfig();
  const headers = {
    ...getOAuthHeaders(accessToken),
    "anthropic-beta": SESSIONS_BETA_HEADER,
    "x-organization-uuid": orgUUID,
  };

  const url = `${baseUrl ?? config.BASE_API_URL}/v1/sessions`;

  let response;
  try {
    response = await axios.post(url, body, {
      headers,
      signal,
      validateStatus: (status) => status < 500,
    });
  } catch (err) {
    logDebug(
      `[bridge] Session creation request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }

  if (!(response.status === 200 || response.status === 201)) {
    const errMsg = extractErrorMessage(response.data);
    logDebug(
      `[bridge] Session creation failed with status ${response.status}${errMsg ? `: ${errMsg}` : ""}`,
    );
    return null;
  }

  const data = response.data;
  if (
    !data ||
    typeof data !== "object" ||
    !("id" in data) ||
    typeof data.id !== "string"
  ) {
    logDebug("[bridge] No session ID in response");
    return null;
  }

  return data.id;
}

// ---------------------------------------------------------------------------
// § 12  Archive Session
//       Original: e5z  (lines 487439-487478)
// ---------------------------------------------------------------------------

/**
 * Archive (soft-delete) a session.
 *
 * Original: `e5z`
 *
 * @param {string} sessionId
 * @param {object} [options]
 * @param {function} [options.getAccessToken] - custom token provider
 * @param {string}   [options.baseUrl]        - override API base URL
 */
export async function archiveSession(sessionId, options = {}) {
  const accessToken = options.getAccessToken?.() ?? getOAuthTokens()?.accessToken;
  if (!accessToken) {
    logDebug("[bridge] No access token for session archive");
    return;
  }

  const orgUUID = await getOrganizationUUID();
  if (!orgUUID) {
    logDebug("[bridge] No org UUID for session archive");
    return;
  }

  const config = getOauthConfig();
  const headers = {
    ...getOAuthHeaders(accessToken),
    "anthropic-beta": SESSIONS_BETA_HEADER,
    "x-organization-uuid": orgUUID,
  };

  const url = `${options.baseUrl ?? config.BASE_API_URL}/v1/sessions/${sessionId}/archive`;

  logDebug(`[bridge] Archiving session ${sessionId}`);

  const response = await axios.post(url, {}, {
    headers,
    timeout: 10000,
    validateStatus: (status) => status < 500,
  });

  if (response.status === 200) {
    logDebug(`[bridge] Session ${sessionId} archived successfully`);
  } else {
    const errMsg = extractErrorMessage(response.data);
    logDebug(
      `[bridge] Session archive failed with status ${response.status}${errMsg ? `: ${errMsg}` : ""}`,
    );
  }
}

// ---------------------------------------------------------------------------
// § 13  Update Session Title
//       Original: n$8 (inline) + A9z (bridge)  (lines 196938-196970, 487479-487524)
// ---------------------------------------------------------------------------

/**
 * Update the title of a session (inline variant, used from the main loop).
 *
 * Original: `n$8`
 *
 * @param {string} sessionId
 * @param {string} newTitle
 * @returns {Promise<boolean>} true on success
 */
export async function updateSessionTitle(sessionId, newTitle) {
  try {
    const { accessToken, orgUUID } = await prepareApiRequest();
    const config = getOauthConfig();
    const url = `${config.BASE_API_URL}/v1/sessions/${sessionId}`;
    const headers = buildSessionHeaders(accessToken, orgUUID);

    logDebug(
      `[updateSessionTitle] Updating title for session ${sessionId}: "${newTitle}"`,
    );

    const response = await axios.patch(
      url,
      { title: newTitle },
      { headers, validateStatus: (status) => status < 500 },
    );

    if (response.status === 200) {
      logDebug(
        `[updateSessionTitle] Successfully updated title for session ${sessionId}`,
      );
      return true;
    }

    logDebug(
      `[updateSessionTitle] Failed with status ${response.status}: ${JSON.stringify(response.data)}`,
    );
    return false;
  } catch (err) {
    logDebug(
      `[updateSessionTitle] Error: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}

/**
 * Update the title of a session (bridge variant, used by external integrations).
 *
 * Original: `A9z`
 *
 * @param {string} sessionId
 * @param {string} newTitle
 * @param {object} [options]
 * @param {function} [options.getAccessToken] - custom token provider
 * @param {string}   [options.baseUrl]        - override API base URL
 */
export async function updateSessionTitleViaBridge(sessionId, newTitle, options = {}) {
  const accessToken = options.getAccessToken?.() ?? getOAuthTokens()?.accessToken;
  if (!accessToken) {
    logDebug("[bridge] No access token for session title update");
    return;
  }

  const orgUUID = await getOrganizationUUID();
  if (!orgUUID) {
    logDebug("[bridge] No org UUID for session title update");
    return;
  }

  const config = getOauthConfig();
  const headers = {
    ...getOAuthHeaders(accessToken),
    "anthropic-beta": SESSIONS_BETA_HEADER,
    "x-organization-uuid": orgUUID,
  };

  const url = `${options.baseUrl ?? config.BASE_API_URL}/v1/sessions/${sessionId}`;

  logDebug(`[bridge] Updating session title: ${sessionId} -> ${newTitle}`);

  try {
    const response = await axios.patch(
      url,
      { title: newTitle },
      { headers, timeout: 10000, validateStatus: (status) => status < 500 },
    );

    if (response.status === 200) {
      logDebug("[bridge] Session title updated successfully");
    } else {
      const errMsg = extractErrorMessage(response.data);
      logDebug(
        `[bridge] Session title update failed with status ${response.status}${errMsg ? `: ${errMsg}` : ""}`,
      );
    }
  } catch (err) {
    logDebug(
      `[bridge] Session title update request failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// § 14  API Summary
// ---------------------------------------------------------------------------

/**
 * Complete endpoint reference:
 *
 * GET    /v1/sessions                       - listSessions()
 * POST   /v1/sessions                       - createSession() / createSessionViaBridge()
 * GET    /v1/sessions/:id                   - getSession()
 * PATCH  /v1/sessions/:id                   - updateSessionTitle() / updateSessionTitleViaBridge()
 * POST   /v1/sessions/:id/archive           - archiveSession()
 * GET    /v1/sessions/:id/events            - fetchSessionEvents()
 * POST   /v1/sessions/:id/events            - sendEventToSession()
 * GET    /v1/environment_providers           - listEnvironments()
 *
 * All endpoints require:
 *   - Authorization: Bearer <access_token>
 *   - anthropic-version: 2023-06-01
 *   - anthropic-beta: ccr-byoc-2025-07-29
 *   - x-organization-uuid: <org_uuid>
 *   - Content-Type: application/json
 */
