/**
 * Claude Code OAuth 2.0 + PKCE Authentication Flow
 *
 * Reverse-engineered from cli.js (v2.1.63, build 2026-02-28).
 * All mangled identifiers have been renamed to meaningful names.
 *
 * Flow overview:
 *   1. Generate PKCE code_verifier + code_challenge (S256)
 *   2. Spin up a localhost HTTP server to receive the authorization callback
 *   3. Build the authorization URL and open it in the user's browser
 *   4. Wait for the auth code via localhost callback OR manual paste
 *   5. Exchange auth code for access_token + refresh_token
 *   6. Persist tokens to keychain (macOS) or plaintext fallback
 *   7. Proactively refresh tokens before expiry, with file-system locking
 */

import * as crypto from "crypto";
import * as http from "http";
import { join } from "path";
import { chmodSync } from "fs";

// ---------------------------------------------------------------------------
// External helpers (stubs — these come from the broader CLI codebase)
// ---------------------------------------------------------------------------

/**
 * Axios-compatible HTTP client used throughout the CLI.
 * Replace with your own axios instance or fetch wrapper.
 */
import axios from "axios";

// Telemetry emitter (no-op placeholder). Original name: `n`
function emitTelemetry(eventName, payload = {}) {
  // In production this posts to Anthropic's telemetry endpoint.
}

// Error logger. Original name: `$6`
function logError(err) {
  console.error("[oauth]", err);
}

// Debug logger. Original name: `y`
function logDebug(msg, opts) {
  if (opts?.level === "error") console.error("[oauth]", msg);
  else console.debug("[oauth]", msg);
}

// ---------------------------------------------------------------------------
// § 1  OAuth Configuration Constants
//      Original: r7(), HHA, DPK, XPK  (lines 42500-42595)
// ---------------------------------------------------------------------------

/** Scope that gates inference access. Original: `dS` */
const SCOPE_USER_INFERENCE = "user:inference";

/** Scope for creating API keys. Original: `jPK` */
const SCOPE_ORG_CREATE_API_KEY = "org:create_api_key";

/** Beta header value for OAuth endpoints. Original: `BZ` */
const ANTHROPIC_BETA_HEADER = "oauth-2025-04-20";

/** Scopes requested when creating an API key. Original: `JHA` */
const API_KEY_SCOPES = [SCOPE_ORG_CREATE_API_KEY, "user:profile"];

/**
 * Scopes requested for a full Claude AI login (inference + sessions).
 * Original: `a61`
 */
const CLAUDE_AI_SCOPES = [
  "user:profile",
  SCOPE_USER_INFERENCE,
  "user:sessions:claude_code",
  "user:mcp_servers",
];

/**
 * Union of all scopes the CLI may request. Original: `BU1`
 */
const ALL_SCOPES = Array.from(new Set([...API_KEY_SCOPES, ...CLAUDE_AI_SCOPES]));

/**
 * Production OAuth endpoint configuration. Original: `HHA`
 */
const PROD_CONFIG = {
  BASE_API_URL: "https://api.anthropic.com",
  CONSOLE_AUTHORIZE_URL: "https://platform.claude.com/oauth/authorize",
  CLAUDE_AI_AUTHORIZE_URL: "https://claude.ai/oauth/authorize",
  TOKEN_URL: "https://platform.claude.com/v1/oauth/token",
  API_KEY_URL: "https://api.anthropic.com/api/oauth/claude_cli/create_api_key",
  ROLES_URL: "https://api.anthropic.com/api/oauth/claude_cli/roles",
  CONSOLE_SUCCESS_URL:
    "https://platform.claude.com/buy_credits?returnUrl=/oauth/code/success%3Fapp%3Dclaude-code",
  CLAUDEAI_SUCCESS_URL:
    "https://platform.claude.com/oauth/code/success?app=claude-code",
  MANUAL_REDIRECT_URL: "https://platform.claude.com/oauth/code/callback",
  CLIENT_ID: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  OAUTH_FILE_SUFFIX: "",
  MCP_PROXY_URL: "https://mcp-proxy.anthropic.com",
  MCP_PROXY_PATH: "/v1/mcp/{server_id}",
};

/**
 * Local-development OAuth endpoint configuration. Original: `DPK`
 */
const LOCAL_CONFIG = {
  BASE_API_URL: "http://localhost:3000",
  CONSOLE_AUTHORIZE_URL: "http://localhost:3000/oauth/authorize",
  CLAUDE_AI_AUTHORIZE_URL: "http://localhost:4000/oauth/authorize",
  TOKEN_URL: "http://localhost:3000/v1/oauth/token",
  API_KEY_URL: "http://localhost:3000/api/oauth/claude_cli/create_api_key",
  ROLES_URL: "http://localhost:3000/api/oauth/claude_cli/roles",
  CONSOLE_SUCCESS_URL:
    "http://localhost:3000/buy_credits?returnUrl=/oauth/code/success%3Fapp%3Dclaude-code",
  CLAUDEAI_SUCCESS_URL:
    "http://localhost:3000/oauth/code/success?app=claude-code",
  MANUAL_REDIRECT_URL:
    "https://console.staging.ant.dev/oauth/code/callback",
  CLIENT_ID: "22422756-60c9-4084-8eb7-27705fd5cf9a",
  OAUTH_FILE_SUFFIX: "-local-oauth",
  MCP_PROXY_URL: "http://localhost:8205",
  MCP_PROXY_PATH: "/v1/toolbox/shttp/mcp/{server_id}",
};

/**
 * Approved custom OAuth base URLs. Original: `XPK`
 */
const APPROVED_CUSTOM_OAUTH_URLS = [
  "https://beacon.claude-ai.staging.ant.dev",
  "https://claude.fedstart.com",
  "https://claude-staging.fedstart.com",
];

/**
 * Resolve the active OAuth configuration.
 *
 * Priority:
 *   1. CLAUDE_CODE_CUSTOM_OAUTH_URL env var (must be in allowlist)
 *   2. CLAUDE_CODE_OAUTH_CLIENT_ID env var overrides CLIENT_ID
 *   3. Environment switch: "local" | "staging" | "prod"
 *
 * Original: `r7()`  (line 42500)
 *
 * @returns {object} OAuth config with URLs + CLIENT_ID
 */
export function getOauthConfig() {
  // getEnvironment() would return "local" | "staging" | "prod".
  // Simplified here — default to prod.
  let config = PROD_CONFIG;

  const customUrl = process.env.CLAUDE_CODE_CUSTOM_OAUTH_URL;
  if (customUrl) {
    const baseUrl = customUrl.replace(/\/$/, "");
    if (!APPROVED_CUSTOM_OAUTH_URLS.includes(baseUrl)) {
      throw new Error("CLAUDE_CODE_CUSTOM_OAUTH_URL is not an approved endpoint.");
    }
    config = {
      ...config,
      BASE_API_URL: baseUrl,
      CONSOLE_AUTHORIZE_URL: `${baseUrl}/oauth/authorize`,
      CLAUDE_AI_AUTHORIZE_URL: `${baseUrl}/oauth/authorize`,
      TOKEN_URL: `${baseUrl}/v1/oauth/token`,
      API_KEY_URL: `${baseUrl}/api/oauth/claude_cli/create_api_key`,
      ROLES_URL: `${baseUrl}/api/oauth/claude_cli/roles`,
      CONSOLE_SUCCESS_URL: `${baseUrl}/oauth/code/success?app=claude-code`,
      CLAUDEAI_SUCCESS_URL: `${baseUrl}/oauth/code/success?app=claude-code`,
      MANUAL_REDIRECT_URL: `${baseUrl}/oauth/code/callback`,
      OAUTH_FILE_SUFFIX: "-custom-oauth",
    };
  }

  const clientIdOverride = process.env.CLAUDE_CODE_OAUTH_CLIENT_ID;
  if (clientIdOverride) {
    config = { ...config, CLIENT_ID: clientIdOverride };
  }

  return config;
}

// ---------------------------------------------------------------------------
// § 2  PKCE Helpers
//      Original: YL8, ev4, Ak4, qk4  (lines 337710-337724)
// ---------------------------------------------------------------------------

/**
 * Base64url-encode a Buffer (no padding, URL-safe alphabet).
 * Original: `YL8`
 *
 * @param {Buffer} buffer
 * @returns {string} base64url-encoded string
 */
function base64UrlEncode(buffer) {
  return buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

/**
 * Generate a cryptographically random PKCE code verifier (43-char base64url).
 * Original: `ev4`
 *
 * @returns {string}
 */
export function generateCodeVerifier() {
  return base64UrlEncode(crypto.randomBytes(32));
}

/**
 * Derive the S256 code challenge from a code verifier.
 * Original: `Ak4`
 *
 * @param {string} codeVerifier
 * @returns {string} base64url-encoded SHA-256 hash
 */
export function deriveCodeChallenge(codeVerifier) {
  const hash = crypto.createHash("sha256");
  hash.update(codeVerifier);
  return base64UrlEncode(hash.digest());
}

/**
 * Generate a cryptographically random OAuth state parameter.
 * Original: `qk4`
 *
 * @returns {string}
 */
export function generateState() {
  return base64UrlEncode(crypto.randomBytes(32));
}

// ---------------------------------------------------------------------------
// § 3  Scope Utilities
//      Original: qB, _u6  (lines 196458-196462)
// ---------------------------------------------------------------------------

/**
 * Check whether a set of scopes includes the inference scope, which
 * indicates a Claude AI login (as opposed to a Console-only login).
 * Original: `qB`
 *
 * @param {string[]|undefined} scopes
 * @returns {boolean}
 */
export function shouldUseClaudeAIAuth(scopes) {
  return Boolean(scopes?.includes(SCOPE_USER_INFERENCE));
}

/**
 * Parse a space-delimited scope string into an array.
 * Original: `_u6`
 *
 * @param {string|undefined} scopeString
 * @returns {string[]}
 */
export function parseScopes(scopeString) {
  return scopeString?.split(" ").filter(Boolean) ?? [];
}

// ---------------------------------------------------------------------------
// § 4  Authorization URL Builder
//      Original: Z_1  (lines 196464-196495)
// ---------------------------------------------------------------------------

/**
 * Build the full authorization URL that the user's browser navigates to.
 * Original: `Z_1`
 *
 * @param {object} params
 * @param {string}  params.codeChallenge   - S256 PKCE challenge
 * @param {string}  params.state           - opaque CSRF state value
 * @param {number}  params.port            - localhost callback server port
 * @param {boolean} params.isManual        - true => use manual redirect URL
 * @param {boolean} [params.loginWithClaudeAi] - use claude.ai authorize endpoint
 * @param {boolean} [params.inferenceOnly] - request only inference scope
 * @param {string}  [params.orgUUID]       - pre-select an organization
 * @param {string}  [params.loginHint]     - email hint for the login page
 * @param {string}  [params.loginMethod]   - e.g. "google", "github"
 * @returns {string} fully-qualified authorization URL
 */
export function buildAuthorizationUrl({
  codeChallenge,
  state,
  port,
  isManual,
  loginWithClaudeAi,
  inferenceOnly,
  orgUUID,
  loginHint,
  loginMethod,
}) {
  const config = getOauthConfig();
  const baseAuthorizeUrl = loginWithClaudeAi
    ? config.CLAUDE_AI_AUTHORIZE_URL
    : config.CONSOLE_AUTHORIZE_URL;

  const url = new URL(baseAuthorizeUrl);

  url.searchParams.append("code", "true");
  url.searchParams.append("client_id", config.CLIENT_ID);
  url.searchParams.append("response_type", "code");
  url.searchParams.append(
    "redirect_uri",
    isManual ? config.MANUAL_REDIRECT_URL : `http://localhost:${port}/callback`,
  );

  const scopes = inferenceOnly ? [SCOPE_USER_INFERENCE] : ALL_SCOPES;
  url.searchParams.append("scope", scopes.join(" "));
  url.searchParams.append("code_challenge", codeChallenge);
  url.searchParams.append("code_challenge_method", "S256");
  url.searchParams.append("state", state);

  if (orgUUID) url.searchParams.append("orgUUID", orgUUID);
  if (loginHint) url.searchParams.append("login_hint", loginHint);
  if (loginMethod) url.searchParams.append("login_method", loginMethod);

  return url.toString();
}

// ---------------------------------------------------------------------------
// § 5  Token Exchange
//      Original: F$8  (lines 196497-196518)
// ---------------------------------------------------------------------------

/**
 * Exchange an authorization code for tokens via the token endpoint.
 * Original: `F$8`
 *
 * @param {string}  authorizationCode - the code from the callback
 * @param {string}  state             - must match the original state
 * @param {string}  codeVerifier      - PKCE code verifier
 * @param {number}  port              - localhost callback port (for redirect_uri)
 * @param {boolean} [isManualRedirect=false] - whether the manual redirect URL was used
 * @param {number}  [expiresIn]       - optional custom token lifetime in seconds
 * @returns {Promise<object>} raw token response with access_token, refresh_token, expires_in, scope, account, organization
 */
export async function exchangeCodeForTokens(
  authorizationCode,
  state,
  codeVerifier,
  port,
  isManualRedirect = false,
  expiresIn,
) {
  const config = getOauthConfig();

  const body = {
    grant_type: "authorization_code",
    code: authorizationCode,
    redirect_uri: isManualRedirect
      ? config.MANUAL_REDIRECT_URL
      : `http://localhost:${port}/callback`,
    client_id: config.CLIENT_ID,
    code_verifier: codeVerifier,
    state,
  };

  if (expiresIn !== undefined) {
    body.expires_in = expiresIn;
  }

  const response = await axios.post(config.TOKEN_URL, body, {
    headers: { "Content-Type": "application/json" },
  });

  if (response.status !== 200) {
    throw new Error(
      response.status === 401
        ? "Authentication failed: Invalid authorization code"
        : `Token exchange failed (${response.status}): ${response.statusText}`,
    );
  }

  emitTelemetry("tengu_oauth_token_exchange_success", {});
  return response.data;
}

// ---------------------------------------------------------------------------
// § 6  Token Refresh
//      Original: $u6  (lines 196520-196584)
// ---------------------------------------------------------------------------

/**
 * Refresh an OAuth token using a refresh_token grant.
 * Also fetches the user profile to update subscription metadata.
 * Original: `$u6`
 *
 * @param {string} refreshToken - current refresh token
 * @param {object} [options]
 * @param {string[]} [options.scopes] - scopes to request (defaults to CLAUDE_AI_SCOPES)
 * @returns {Promise<OAuthTokenSet>} refreshed token set
 */
export async function refreshOAuthToken(refreshToken, { scopes } = {}) {
  const config = getOauthConfig();

  const body = {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: config.CLIENT_ID,
    scope: (scopes?.length ? scopes : CLAUDE_AI_SCOPES).join(" "),
  };

  try {
    const response = await axios.post(config.TOKEN_URL, body, {
      headers: { "Content-Type": "application/json" },
    });

    if (response.status !== 200) {
      throw new Error(`Token refresh failed: ${response.statusText}`);
    }

    const data = response.data;
    const {
      access_token: accessToken,
      refresh_token: newRefreshToken = refreshToken,
      expires_in: expiresInSeconds,
    } = data;

    const expiresAt = Date.now() + expiresInSeconds * 1000;
    const parsedScopes = parseScopes(data.scope);

    emitTelemetry("tengu_oauth_token_refresh_success", {});

    const profileInfo = await fetchProfileInfo(accessToken);

    // NOTE: In the original code, the global config store is updated here
    // with display name, billing type, extra usage, timestamps, etc.
    // That side-effect has been omitted from this standalone module.

    return {
      accessToken,
      refreshToken: newRefreshToken,
      expiresAt,
      scopes: parsedScopes,
      subscriptionType: profileInfo.subscriptionType,
      rateLimitTier: profileInfo.rateLimitTier,
      profile: profileInfo.rawProfile,
      tokenAccount: data.account
        ? {
            uuid: data.account.uuid,
            emailAddress: data.account.email_address,
            organizationUuid: data.organization?.uuid,
          }
        : undefined,
    };
  } catch (err) {
    const responseBody =
      axios.isAxiosError(err) && err.response?.data
        ? JSON.stringify(err.response.data)
        : undefined;

    emitTelemetry("tengu_oauth_token_refresh_failure", {
      error: err.message,
      ...(responseBody && { responseBody }),
    });

    throw err;
  }
}

// ---------------------------------------------------------------------------
// § 7  Profile & Roles Fetching
//      Original: ps, f_1, p$8  (lines 196421-196607)
// ---------------------------------------------------------------------------

/**
 * Fetch the raw OAuth profile from the API.
 * Original: `ps`
 *
 * @param {string} accessToken
 * @returns {Promise<object|undefined>} raw profile payload
 */
export async function fetchRawProfile(accessToken) {
  const config = getOauthConfig();
  const url = `${config.BASE_API_URL}/api/oauth/profile`;
  try {
    const response = await axios.get(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
    });
    return response.data;
  } catch (err) {
    logError(err);
  }
}

/**
 * Fetch and interpret the user's profile (subscription type, rate-limit tier, etc.).
 * Original: `f_1`
 *
 * @param {string} accessToken
 * @returns {Promise<ProfileInfo>}
 */
export async function fetchProfileInfo(accessToken) {
  const rawProfile = await fetchRawProfile(accessToken);
  const orgType = rawProfile?.organization?.organization_type;

  let subscriptionType = null;
  switch (orgType) {
    case "claude_max":
      subscriptionType = "max";
      break;
    case "claude_pro":
      subscriptionType = "pro";
      break;
    case "claude_enterprise":
      subscriptionType = "enterprise";
      break;
    case "claude_team":
      subscriptionType = "team";
      break;
    default:
      subscriptionType = null;
      break;
  }

  const info = {
    subscriptionType,
    rateLimitTier: rawProfile?.organization?.rate_limit_tier ?? null,
    hasExtraUsageEnabled:
      rawProfile?.organization?.has_extra_usage_enabled ?? null,
    billingType: rawProfile?.organization?.billing_type ?? null,
  };

  if (rawProfile?.account?.display_name) {
    info.displayName = rawProfile.account.display_name;
  }
  if (rawProfile?.account?.created_at) {
    info.accountCreatedAt = rawProfile.account.created_at;
  }
  if (rawProfile?.organization?.subscription_created_at) {
    info.subscriptionCreatedAt =
      rawProfile.organization.subscription_created_at;
  }

  emitTelemetry("tengu_oauth_profile_fetch_success", {});
  return { ...info, rawProfile };
}

/**
 * Fetch and store the user's organization/workspace roles.
 * Original: `p$8`
 *
 * @param {string} accessToken
 * @returns {Promise<object>} roles data { organization_role, workspace_role, organization_name }
 */
export async function fetchAndStoreUserRoles(accessToken) {
  const config = getOauthConfig();
  const response = await axios.get(config.ROLES_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });

  if (response.status !== 200) {
    throw new Error(`Failed to fetch user roles: ${response.statusText}`);
  }

  const roles = response.data;

  // In the original code, roles are written into the global config store.
  emitTelemetry("tengu_oauth_roles_stored", {
    org_role: roles.organization_role,
  });

  return roles;
}

/**
 * Create and persist a CLI API key via the OAuth-gated endpoint.
 * Original: `Q$8`
 *
 * @param {string} accessToken
 * @returns {Promise<string|null>} the raw API key, or null on failure
 */
export async function createAndStoreApiKey(accessToken) {
  const config = getOauthConfig();
  try {
    const response = await axios.post(config.API_KEY_URL, null, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const rawKey = response.data?.raw_key;
    if (rawKey) {
      await storeApiKeyInKeychain(rawKey);
      emitTelemetry("tengu_oauth_api_key", {
        status: "success",
        statusCode: response.status,
      });
      return rawKey;
    }
    return null;
  } catch (err) {
    emitTelemetry("tengu_oauth_api_key", {
      status: "failure",
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// § 8  Token Expiry Check
//      Original: KB  (line 196631)
// ---------------------------------------------------------------------------

/**
 * Returns true if the token is expired or will expire within 5 minutes.
 * A null expiresAt is treated as "not expired" (e.g. env-var tokens).
 * Original: `KB`
 *
 * @param {number|null} expiresAt - epoch ms when the token expires
 * @returns {boolean}
 */
export function isOAuthTokenExpired(expiresAt) {
  if (expiresAt === null) return false;
  const EXPIRY_BUFFER_MS = 300_000; // 5 minutes
  return Date.now() + EXPIRY_BUFFER_MS >= expiresAt;
}

// ---------------------------------------------------------------------------
// § 9  Session Key / Auth Header Builders
//      Original: _G, gM6, _D, u_  (lines 196381-196396, 196863-196868, 197263-197278)
// ---------------------------------------------------------------------------

/**
 * Retrieve the current session access token, from env var or cached store.
 * Original: `_G`
 *
 * @returns {string|undefined}
 */
export function getSessionAccessToken() {
  const envToken = process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN;
  if (envToken) return envToken;
  // In the original code, this falls through to OK9() which reads
  // from a file-descriptor-based token injection mechanism.
  return undefined;
}

/**
 * Build auth headers for the session-key authentication path.
 *
 * If the token starts with "sk-ant-sid" it is a session key and is sent
 * as a Cookie header; otherwise it is treated as a Bearer token.
 *
 * Original: `gM6`
 *
 * @returns {object} headers object (may be empty if no token)
 */
export function getSessionKeyAuthHeaders() {
  const token = getSessionAccessToken();
  if (!token) return {};

  if (token.startsWith("sk-ant-sid")) {
    const headers = { Cookie: `sessionKey=${token}` };
    const orgUuid = process.env.CLAUDE_CODE_ORGANIZATION_UUID;
    if (orgUuid) headers["X-Organization-Uuid"] = orgUuid;
    return headers;
  }

  return { Authorization: `Bearer ${token}` };
}

/**
 * Build standard API headers for session REST calls (Bearer + JSON + anthropic-version).
 * Original: `_D`
 *
 * @param {string} accessToken
 * @returns {object}
 */
export function getOAuthHeaders(accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "anthropic-version": "2023-06-01",
  };
}

/**
 * Resolve the best available auth headers — prefers OAuth, falls back to API key.
 * Original: `u_`
 *
 * @param {function} getOAuthTokens - returns { accessToken, scopes, ... } or null
 * @param {function} getApiKey      - returns API key string or null
 * @returns {{ headers: object, error?: string }}
 */
export function resolveAuthHeaders(getOAuthTokens, getApiKey) {
  const tokens = getOAuthTokens();
  if (tokens && shouldUseClaudeAIAuth(tokens.scopes)) {
    if (!tokens.accessToken) {
      return { headers: {}, error: "No OAuth token available" };
    }
    return {
      headers: {
        Authorization: `Bearer ${tokens.accessToken}`,
        "anthropic-beta": ANTHROPIC_BETA_HEADER,
      },
    };
  }

  const apiKey = getApiKey();
  if (!apiKey) return { headers: {}, error: "No API key available" };
  return { headers: { "x-api-key": apiKey } };
}

// ---------------------------------------------------------------------------
// § 10  Local OAuth Callback Server
//       Original: KL8  (lines 337594-337702)
// ---------------------------------------------------------------------------

/**
 * A minimal HTTP server that listens on localhost for the OAuth redirect callback.
 * It captures the authorization code from the query string and resolves a promise.
 *
 * Original class: `KL8`
 */
export class OAuthCallbackServer {
  /** @type {http.Server} */
  #httpServer;

  /** @type {number} */
  #port = 0;

  /** @type {function|null} */
  #promiseResolver = null;

  /** @type {function|null} */
  #promiseRejecter = null;

  /** @type {string|null} */
  #expectedState = null;

  /**
   * The HTTP response object for the callback request.  Held open so that
   * the orchestrator can send a redirect to the success page after token
   * exchange completes.
   * @type {http.ServerResponse|null}
   */
  #pendingResponse = null;

  /** @type {string} */
  #callbackPath;

  /**
   * @param {string} [callbackPath="/callback"] - URL path to listen on
   */
  constructor(callbackPath = "/callback") {
    this.#httpServer = http.createServer();
    this.#callbackPath = callbackPath;
  }

  /**
   * Start listening on the given port (or a random ephemeral port).
   * Original: `start`
   *
   * @param {number} [port] - port to listen on; 0 = random
   * @returns {Promise<number>} the port actually bound
   */
  async start(port) {
    return new Promise((resolve, reject) => {
      this.#httpServer.once("error", (err) => {
        reject(new Error(`Failed to start OAuth callback server: ${err.message}`));
      });
      this.#httpServer.listen(port ?? 0, "localhost", () => {
        const addr = this.#httpServer.address();
        this.#port = addr.port;
        resolve(this.#port);
      });
    });
  }

  /** @returns {number} */
  getPort() {
    return this.#port;
  }

  /**
   * Whether we received a callback and are holding the response open.
   * Original: `hasPendingResponse`
   *
   * @returns {boolean}
   */
  hasPendingResponse() {
    return this.#pendingResponse !== null;
  }

  /**
   * Wait for the authorization callback.  Installs the HTTP listener
   * and invokes `onReady` (which typically opens the browser).
   * Original: `waitForAuthorization`
   *
   * @param {string}   expectedState - the state parameter to validate
   * @param {function} onReady       - called once the server is listening
   * @returns {Promise<string>} the authorization code
   */
  async waitForAuthorization(expectedState, onReady) {
    return new Promise((resolve, reject) => {
      this.#promiseResolver = resolve;
      this.#promiseRejecter = reject;
      this.#expectedState = expectedState;
      this.#startLocalListener(onReady);
    });
  }

  /**
   * Redirect the held-open callback response to the success page.
   * Original: `handleSuccessRedirect`
   *
   * @param {string[]} scopes           - resolved scopes (to choose redirect target)
   * @param {function} [customHandler]   - optional custom redirect handler
   */
  handleSuccessRedirect(scopes, customHandler) {
    if (!this.#pendingResponse) return;

    if (customHandler) {
      customHandler(this.#pendingResponse, scopes);
      this.#pendingResponse = null;
      emitTelemetry("tengu_oauth_automatic_redirect", { custom_handler: true });
      return;
    }

    const config = getOauthConfig();
    const redirectUrl = shouldUseClaudeAIAuth(scopes)
      ? config.CLAUDEAI_SUCCESS_URL
      : config.CONSOLE_SUCCESS_URL;

    this.#pendingResponse.writeHead(302, { Location: redirectUrl });
    this.#pendingResponse.end();
    this.#pendingResponse = null;
    emitTelemetry("tengu_oauth_automatic_redirect", {});
  }

  /**
   * Redirect the held-open callback response to an error page.
   * Original: `handleErrorRedirect`
   */
  handleErrorRedirect() {
    if (!this.#pendingResponse) return;
    const config = getOauthConfig();
    this.#pendingResponse.writeHead(302, {
      Location: config.CLAUDEAI_SUCCESS_URL,
    });
    this.#pendingResponse.end();
    this.#pendingResponse = null;
    emitTelemetry("tengu_oauth_automatic_redirect_error", {});
  }

  /**
   * Attach the HTTP request handler and invoke the ready callback.
   * Original: `startLocalListener`
   *
   * @param {function} onReady
   */
  #startLocalListener(onReady) {
    this.#httpServer.on("request", this.#handleRedirect.bind(this));
    this.#httpServer.on("error", this.#handleError.bind(this));
    onReady();
  }

  /**
   * HTTP request handler — parses the callback URL for code + state.
   * Original: `handleRedirect`
   *
   * @param {http.IncomingMessage} req
   * @param {http.ServerResponse}  res
   */
  #handleRedirect(req, res) {
    const url = new URL(req.url || "", `http://${req.headers.host || "localhost"}`);

    if (url.pathname !== this.#callbackPath) {
      res.writeHead(404);
      res.end();
      return;
    }

    const code = url.searchParams.get("code") ?? undefined;
    const state = url.searchParams.get("state") ?? undefined;
    this.#validateAndRespond(code, state, res);
  }

  /**
   * Validate the code/state and resolve or reject the promise.
   * Original: `validateAndRespond`
   *
   * @param {string|undefined}     code
   * @param {string|undefined}     state
   * @param {http.ServerResponse}  res
   */
  #validateAndRespond(code, state, res) {
    if (!code) {
      res.writeHead(400);
      res.end("Authorization code not found");
      this.#reject(new Error("No authorization code received"));
      return;
    }

    if (state !== this.#expectedState) {
      res.writeHead(400);
      res.end("Invalid state parameter");
      this.#reject(new Error("Invalid state parameter"));
      return;
    }

    // Hold the response open for the success redirect
    this.#pendingResponse = res;
    this.#resolve(code);
  }

  /** @param {Error} err */
  #handleError(err) {
    logError(err);
    this.close();
    this.#reject(err);
  }

  /** @param {string} code */
  #resolve(code) {
    if (this.#promiseResolver) {
      this.#promiseResolver(code);
      this.#promiseResolver = null;
      this.#promiseRejecter = null;
    }
  }

  /** @param {Error} err */
  #reject(err) {
    if (this.#promiseRejecter) {
      this.#promiseRejecter(err);
      this.#promiseResolver = null;
      this.#promiseRejecter = null;
    }
  }

  /**
   * Shut down the HTTP server and clean up.
   * Original: `close`
   */
  close() {
    if (this.#pendingResponse) this.handleErrorRedirect();
    if (this.#httpServer) {
      this.#httpServer.removeAllListeners();
      this.#httpServer.close();
    }
  }
}

// ---------------------------------------------------------------------------
// § 11  OAuth Orchestrator
//       Original: $Y6  (lines 337727-337817)
// ---------------------------------------------------------------------------

/**
 * High-level orchestrator that drives the entire OAuth login flow:
 *   1. Starts the local callback server
 *   2. Generates PKCE values
 *   3. Builds auth URLs (manual + automatic)
 *   4. Opens the browser and waits for the code
 *   5. Exchanges the code for tokens
 *   6. Fetches the user profile
 *   7. Returns a normalized token set
 *
 * Original class: `$Y6`
 */
export class OAuthFlowOrchestrator {
  /** @type {string} PKCE code verifier for this flow instance */
  #codeVerifier;

  /** @type {OAuthCallbackServer|null} */
  #callbackServer = null;

  /** @type {number|null} */
  #port = null;

  /**
   * A resolver function that can be called when the user manually
   * pastes an authorization code (fallback for environments where
   * the localhost callback doesn't work).
   * @type {function|null}
   */
  #manualAuthCodeResolver = null;

  constructor() {
    this.#codeVerifier = generateCodeVerifier();
  }

  /**
   * Execute the full OAuth flow.
   *
   * @param {function} openManualUrl - async callback that receives the manual-paste URL
   *                                   and renders it for the user
   * @param {object}   [options]
   * @param {boolean}  [options.loginWithClaudeAi] - use claude.ai auth
   * @param {boolean}  [options.inferenceOnly]     - request inference-only scopes
   * @param {string}   [options.orgUUID]           - pre-select organization
   * @param {string}   [options.loginHint]         - email hint
   * @param {string}   [options.loginMethod]       - e.g. "google"
   * @param {number}   [options.expiresIn]         - custom token lifetime
   * @returns {Promise<OAuthTokenSet>}
   */
  async startOAuthFlow(openManualUrl, options) {
    this.#callbackServer = new OAuthCallbackServer();
    this.#port = await this.#callbackServer.start();

    const codeChallenge = deriveCodeChallenge(this.#codeVerifier);
    const state = generateState();

    const urlParams = {
      codeChallenge,
      state,
      port: this.#port,
      loginWithClaudeAi: options?.loginWithClaudeAi,
      inferenceOnly: options?.inferenceOnly,
      orgUUID: options?.orgUUID,
      loginHint: options?.loginHint,
      loginMethod: options?.loginMethod,
    };

    const manualUrl = buildAuthorizationUrl({ ...urlParams, isManual: true });
    const automaticUrl = buildAuthorizationUrl({ ...urlParams, isManual: false });

    // Wait for the authorization code — either via localhost callback
    // or manual paste.
    const authorizationCode = await this.#waitForAuthorizationCode(
      state,
      async () => {
        // Show the user the manual URL, then try to open the browser
        await openManualUrl(manualUrl);
        await openInBrowser(automaticUrl);
      },
    );

    const wasAutomatic = this.#callbackServer?.hasPendingResponse() ?? false;
    emitTelemetry("tengu_oauth_auth_code_received", { automatic: wasAutomatic });

    try {
      const tokenResponse = await exchangeCodeForTokens(
        authorizationCode,
        state,
        this.#codeVerifier,
        this.#port,
        !wasAutomatic, // isManualRedirect
        options?.expiresIn,
      );

      const profileInfo = await fetchProfileInfo(tokenResponse.access_token);

      if (wasAutomatic) {
        const scopes = parseScopes(tokenResponse.scope);
        this.#callbackServer?.handleSuccessRedirect(scopes);
      }

      return this.#formatTokens(
        tokenResponse,
        profileInfo.subscriptionType,
        profileInfo.rateLimitTier,
        profileInfo.rawProfile,
      );
    } catch (err) {
      if (wasAutomatic) this.#callbackServer?.handleErrorRedirect();
      throw err;
    } finally {
      this.#callbackServer?.close();
    }
  }

  /**
   * Race between the localhost callback and a manual code input.
   *
   * @param {string}   expectedState
   * @param {function} onReady - called when the server is listening
   * @returns {Promise<string>} authorization code
   */
  async #waitForAuthorizationCode(expectedState, onReady) {
    return new Promise((resolve, reject) => {
      this.#manualAuthCodeResolver = resolve;

      this.#callbackServer
        ?.waitForAuthorization(expectedState, onReady)
        .then((code) => {
          this.#manualAuthCodeResolver = null;
          resolve(code);
        })
        .catch((err) => {
          this.#manualAuthCodeResolver = null;
          reject(err);
        });
    });
  }

  /**
   * Called when the user manually pastes an authorization code.
   * Original: `handleManualAuthCodeInput`
   *
   * @param {{ authorizationCode: string }} input
   */
  handleManualAuthCodeInput(input) {
    if (this.#manualAuthCodeResolver) {
      this.#manualAuthCodeResolver(input.authorizationCode);
      this.#manualAuthCodeResolver = null;
      this.#callbackServer?.close();
    }
  }

  /**
   * Normalize the raw token endpoint response into an OAuthTokenSet.
   * Original: `formatTokens`
   *
   * @param {object}      rawResponse      - token endpoint JSON
   * @param {string|null} subscriptionType - "pro" | "max" | "team" | "enterprise" | null
   * @param {string|null} rateLimitTier
   * @param {object}      rawProfile
   * @returns {OAuthTokenSet}
   */
  #formatTokens(rawResponse, subscriptionType, rateLimitTier, rawProfile) {
    return {
      accessToken: rawResponse.access_token,
      refreshToken: rawResponse.refresh_token,
      expiresAt: Date.now() + rawResponse.expires_in * 1000,
      scopes: parseScopes(rawResponse.scope),
      subscriptionType,
      rateLimitTier,
      profile: rawProfile,
      tokenAccount: rawResponse.account
        ? {
            uuid: rawResponse.account.uuid,
            emailAddress: rawResponse.account.email_address,
            organizationUuid: rawResponse.organization?.uuid,
          }
        : undefined,
    };
  }

  /**
   * Tear down the callback server and clear manual input state.
   * Original: `cleanup`
   */
  cleanup() {
    this.#callbackServer?.close();
    this.#manualAuthCodeResolver = null;
  }
}

// ---------------------------------------------------------------------------
// § 12  Token Storage — Keychain Backend (macOS)
//       Original: u$4  (lines 279674-279740)
// ---------------------------------------------------------------------------

/**
 * macOS Keychain credential storage backend.
 *
 * Uses `security find-generic-password` / `security add-generic-password`
 * to store OAuth tokens encrypted in the system keychain.
 *
 * Original: `u$4`
 */
export const keychainStorage = {
  name: "keychain",

  /**
   * Synchronously read credentials from the keychain.
   * Returns the parsed JSON object, or null if not found.
   *
   * Uses `security find-generic-password -a <username> -w -s <service>`
   */
  read() {
    try {
      const service = buildKeychainServiceName("-credentials");
      const account = getSystemUsername();
      const raw = execSync(
        `security find-generic-password -a "${account}" -w -s "${service}"`,
      );
      if (raw) return JSON.parse(raw);
    } catch {
      return null;
    }
    return null;
  },

  /**
   * Async read from keychain via child process.
   */
  async readAsync() {
    try {
      const service = buildKeychainServiceName("-credentials");
      const account = getSystemUsername();
      const { stdout, code } = await execAsync("security", [
        "find-generic-password",
        "-a",
        account,
        "-w",
        "-s",
        service,
      ]);
      if (code === 0 && stdout) {
        return JSON.parse(stdout.trim());
      }
    } catch {
      // keychain item not found or locked
    }
    return null;
  },

  /**
   * Write credentials to the keychain.
   * Uses hex encoding to avoid shell quoting issues.
   *
   * @param {object} data - credentials object to persist
   * @returns {{ success: boolean, warning?: string }}
   */
  update(data) {
    try {
      const service = buildKeychainServiceName("-credentials");
      const account = getSystemUsername();
      const jsonString = JSON.stringify(data);
      const hexEncoded = Buffer.from(jsonString, "utf-8").toString("hex");
      const command = `add-generic-password -U -a "${account}" -s "${service}" -X "${hexEncoded}"\n`;

      const result = execSyncPiped("security", ["-i"], { input: command });
      if (result.exitCode !== 0) return { success: false };

      return { success: true };
    } catch {
      return { success: false };
    }
  },

  /**
   * Delete credentials from the keychain.
   * @returns {boolean}
   */
  delete() {
    try {
      const service = buildKeychainServiceName("-credentials");
      const account = getSystemUsername();
      execSync(
        `security delete-generic-password -a "${account}" -s "${service}"`,
      );
      return true;
    } catch {
      return false;
    }
  },
};

// ---------------------------------------------------------------------------
// § 13  Token Storage — Plaintext Backend
//       Original: _V8  (lines 279755-279801)
// ---------------------------------------------------------------------------

/**
 * Plaintext file credential storage backend.
 * Stores credentials as JSON in `~/.claude/.credentials.json` with mode 0600.
 *
 * Original: `_V8`
 */
export const plaintextStorage = {
  name: "plaintext",

  /**
   * Synchronously read credentials from the file.
   * @returns {object|null}
   */
  read() {
    const { storagePath } = getCredentialPaths();
    try {
      const raw = require("fs").readFileSync(storagePath, { encoding: "utf8" });
      return JSON.parse(raw);
    } catch {
      return null;
    }
  },

  /**
   * Async read credentials from the file.
   * @returns {Promise<object|null>}
   */
  async readAsync() {
    const { storagePath } = getCredentialPaths();
    try {
      const raw = await require("fs").promises.readFile(storagePath, {
        encoding: "utf8",
      });
      return JSON.parse(raw);
    } catch {
      return null;
    }
  },

  /**
   * Write credentials to the plaintext file with restrictive permissions.
   *
   * @param {object} data
   * @returns {{ success: boolean, warning?: string }}
   */
  update(data) {
    try {
      const { storageDir, storagePath } = getCredentialPaths();
      try {
        require("fs").mkdirSync(storageDir);
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }

      require("fs").writeFileSync(storagePath, JSON.stringify(data), {
        encoding: "utf8",
      });
      chmodSync(storagePath, 0o600); // 384 decimal = 0600 octal
      return {
        success: true,
        warning: "Warning: Storing credentials in plaintext.",
      };
    } catch {
      return { success: false };
    }
  },

  /**
   * Delete the plaintext credentials file.
   * @returns {boolean}
   */
  delete() {
    const { storagePath } = getCredentialPaths();
    try {
      require("fs").unlinkSync(storagePath);
      return true;
    } catch (err) {
      if (err.code === "ENOENT") return true;
      return false;
    }
  },
};

// ---------------------------------------------------------------------------
// § 14  Storage with Fallback
//       Original: b$4, kO  (lines 279602-279805)
// ---------------------------------------------------------------------------

/**
 * Wrap a primary storage backend with a fallback.
 * If the primary fails to read or write, the fallback is used instead.
 * Original: `b$4`
 *
 * @param {object} primary  - primary storage backend (e.g. keychain)
 * @param {object} fallback - fallback storage backend (e.g. plaintext)
 * @returns {object} combined storage backend
 */
export function createStorageWithFallback(primary, fallback) {
  return {
    name: `${primary.name}-with-${fallback.name}-fallback`,

    read() {
      const data = primary.read();
      if (data !== null && data !== undefined) return data;
      return fallback.read() || {};
    },

    async readAsync() {
      const data = await primary.readAsync();
      if (data !== null && data !== undefined) return data;
      return (await fallback.readAsync()) || {};
    },

    update(data) {
      const previousData = primary.read();
      const result = primary.update(data);
      if (result.success) {
        // If primary previously had no data, clean up fallback
        if (previousData === null) fallback.delete();
        return result;
      }
      // Primary failed — try fallback
      const fallbackResult = fallback.update(data);
      if (fallbackResult.success) {
        return { success: true, warning: fallbackResult.warning };
      }
      return { success: false };
    },

    delete() {
      const primaryDeleted = primary.delete();
      const fallbackDeleted = fallback.delete();
      return primaryDeleted || fallbackDeleted;
    },
  };
}

/**
 * Get the active credential storage backend for the current platform.
 * On macOS: keychain with plaintext fallback.
 * On other platforms: plaintext only.
 * Original: `kO`
 *
 * @returns {object} storage backend
 */
export function getCredentialStorage() {
  if (process.platform === "darwin") {
    return createStorageWithFallback(keychainStorage, plaintextStorage);
  }
  return plaintextStorage;
}

// ---------------------------------------------------------------------------
// § 15  Keychain / Storage Helpers
//       Original: bc, lW6, OV, bM1  (lines 279635-279748)
// ---------------------------------------------------------------------------

/**
 * Build the macOS Keychain service name for credential storage.
 * Includes the OAuth file suffix and an optional config-dir hash.
 * Original: `bc`
 *
 * @param {string} [suffix=""] - e.g. "-credentials"
 * @returns {string} keychain service name like "Claude Code-credentials"
 */
function buildKeychainServiceName(suffix = "") {
  const configDir = getConfigDir();
  const config = getOauthConfig();
  const dirHash = !process.env.CLAUDE_CONFIG_DIR
    ? ""
    : `-${crypto.createHash("sha256").update(configDir).digest("hex").substring(0, 8)}`;
  return `Claude Code${config.OAUTH_FILE_SUFFIX}${suffix}${dirHash}`;
}

/**
 * Get the current system username.
 * Original: `lW6`
 *
 * @returns {string}
 */
function getSystemUsername() {
  try {
    return process.env.USER || require("os").userInfo().username;
  } catch {
    return "claude-code-user";
  }
}

/**
 * Invalidate the in-memory keychain cache.
 * Called after writes and before fresh reads during token refresh.
 * Original: `OV`
 */
function invalidateKeychainCache() {
  // In the original code this resets a module-level cache: `aI = { data: null, valid: false }`
}

/**
 * Resolve the paths for plaintext credential storage.
 * Original: `bM1`
 *
 * @returns {{ storageDir: string, storagePath: string }}
 */
function getCredentialPaths() {
  const configDir = getConfigDir();
  return {
    storageDir: configDir,
    storagePath: join(configDir, ".credentials.json"),
  };
}

/**
 * Placeholder: return the CLI config directory (typically ~/.claude).
 * Original: `_A()`
 */
function getConfigDir() {
  return (
    process.env.CLAUDE_CONFIG_DIR ||
    join(require("os").homedir(), ".claude")
  );
}

// ---------------------------------------------------------------------------
// § 16  Token Persistence (save / read from storage)
//       Original: If6, z4, YR1, dT1  (lines 539459-539511, 539830-539857)
// ---------------------------------------------------------------------------

/**
 * Save an OAuthTokenSet into the credential storage.
 * Original: `If6`
 *
 * @param {OAuthTokenSet} tokens
 * @returns {{ success: boolean, warning?: string }}
 */
export function saveOAuthTokens(tokens) {
  if (!shouldUseClaudeAIAuth(tokens.scopes)) {
    emitTelemetry("tengu_oauth_tokens_not_claude_ai", {});
    return { success: true };
  }

  if (!tokens.refreshToken || !tokens.expiresAt) {
    emitTelemetry("tengu_oauth_tokens_inference_only", {});
    return { success: true };
  }

  const storage = getCredentialStorage();
  const backendName = storage.name;

  try {
    const existing = storage.read() || {};
    existing.claudeAiOauth = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
      subscriptionType: tokens.subscriptionType,
      rateLimitTier: tokens.rateLimitTier,
    };

    const result = storage.update(existing);
    if (result.success) {
      emitTelemetry("tengu_oauth_tokens_saved", { storageBackend: backendName });
    } else {
      emitTelemetry("tengu_oauth_tokens_save_failed", {
        storageBackend: backendName,
      });
    }
    return result;
  } catch (err) {
    logError(err);
    emitTelemetry("tengu_oauth_tokens_save_exception", {
      storageBackend: backendName,
      error: err.message,
    });
    return { success: false, warning: "Failed to save OAuth tokens" };
  }
}

/**
 * Read the current OAuth tokens.
 *
 * Priority:
 *   1. CLAUDE_CODE_OAUTH_TOKEN env var (inference-only, no refresh)
 *   2. CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR (injected token)
 *   3. Credential storage file (keychain / plaintext)
 *
 * Original: `z4`  (memoized with `T8()`)
 *
 * @returns {OAuthTokenSet|null}
 */
export function getOAuthTokens() {
  // 1. Direct env-var token
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return {
      accessToken: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      refreshToken: null,
      expiresAt: null,
      scopes: [SCOPE_USER_INFERENCE],
      subscriptionType: null,
      rateLimitTier: null,
    };
  }

  // 2. File-descriptor injected token (for sub-processes)
  // Original: qR1() — reads from CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
  // Omitted here for brevity; returns same shape with refreshToken: null.

  // 3. Credential storage
  try {
    const stored = getCredentialStorage().read()?.claudeAiOauth;
    if (!stored?.accessToken) return null;
    return stored;
  } catch (err) {
    logError(err);
    return null;
  }
}

/**
 * Async version of getOAuthTokens — reads from storage without blocking.
 * Used during proactive refresh where we need the freshest data.
 * Original: `YR1`
 *
 * @returns {Promise<OAuthTokenSet|null>}
 */
export async function getOAuthTokensAsync() {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return getOAuthTokens();

  try {
    const stored = (await getCredentialStorage().readAsync())?.claudeAiOauth;
    if (!stored?.accessToken) return null;
    return stored;
  } catch (err) {
    logError(err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// § 17  Proactive Token Refresh
//       Original: HO, Pl8  (lines 539512-539581)
// ---------------------------------------------------------------------------

/** Singleton promise to prevent concurrent refresh attempts. Original: `Or6` */
let _refreshInFlight = null;

/**
 * Proactively refresh the OAuth token if it is near expiry.
 *
 * De-duplicates concurrent calls: if a refresh is already in flight (and
 * force=false, retryCount=0), the existing promise is returned.
 *
 * Original: `HO`
 *
 * @param {number}  [retryCount=0] - current retry attempt (for lock contention)
 * @param {boolean} [force=false]  - force refresh even if token isn't near expiry
 * @returns {Promise<boolean>} true if a refresh was performed
 */
export function proactiveTokenRefresh(retryCount = 0, force = false) {
  if (retryCount === 0 && !force) {
    if (_refreshInFlight) return _refreshInFlight;
    _refreshInFlight = _proactiveTokenRefreshImpl(retryCount, force).finally(
      () => {
        _refreshInFlight = null;
      },
    );
    return _refreshInFlight;
  }
  return _proactiveTokenRefreshImpl(retryCount, force);
}

/**
 * Core proactive refresh logic with file-system locking.
 *
 * Steps:
 *   1. Quick check: does the cached token need refresh?
 *   2. Async read from storage to get the freshest token.
 *   3. Acquire a file-system lock on the config dir (prevents races
 *      between multiple CLI instances).
 *   4. Double-check under lock (another process may have refreshed).
 *   5. Call refreshOAuthToken().
 *   6. Persist the new tokens.
 *   7. Release the lock.
 *
 * Original: `Pl8`
 *
 * @param {number}  retryCount
 * @param {boolean} force
 * @returns {Promise<boolean>}
 */
async function _proactiveTokenRefreshImpl(retryCount, force) {
  const MAX_RETRIES = 5;

  // Quick check from cached (synchronous) token store
  const cachedTokens = getOAuthTokens();
  if (!force) {
    if (!cachedTokens?.refreshToken || !isOAuthTokenExpired(cachedTokens.expiresAt)) {
      return false;
    }
  }
  if (!cachedTokens?.refreshToken) return false;
  if (!shouldUseClaudeAIAuth(cachedTokens.scopes)) return false;

  // Invalidate caches, do a fresh async read
  invalidateKeychainCache();
  const freshTokens = await getOAuthTokensAsync();
  if (!freshTokens?.refreshToken || !isOAuthTokenExpired(freshTokens.expiresAt)) {
    return false;
  }

  // Acquire file-system lock
  const configDir = getConfigDir();
  let releaseLock;
  try {
    emitTelemetry("tengu_oauth_token_refresh_lock_acquiring", {});
    // In the original code: releaseLock = await properLock.lock(configDir)
    // Using a placeholder here:
    releaseLock = await acquireFileLock(configDir);
    emitTelemetry("tengu_oauth_token_refresh_lock_acquired", {});
  } catch (lockErr) {
    if (lockErr.code === "ELOCKED") {
      if (retryCount < MAX_RETRIES) {
        emitTelemetry("tengu_oauth_token_refresh_lock_retry", {
          retryCount: retryCount + 1,
        });
        await new Promise((r) =>
          setTimeout(r, 1000 + Math.random() * 1000),
        );
        return _proactiveTokenRefreshImpl(retryCount + 1, force);
      }
      emitTelemetry("tengu_oauth_token_refresh_lock_retry_limit_reached", {
        maxRetries: MAX_RETRIES,
      });
      return false;
    }
    logError(lockErr);
    emitTelemetry("tengu_oauth_token_refresh_lock_error", {
      error: lockErr.message,
    });
    return false;
  }

  try {
    // Double-check under lock — another process may have refreshed already
    invalidateKeychainCache();
    const tokensUnderLock = await getOAuthTokensAsync();
    if (
      !tokensUnderLock?.refreshToken ||
      !isOAuthTokenExpired(tokensUnderLock.expiresAt)
    ) {
      emitTelemetry("tengu_oauth_token_refresh_race_resolved", {});
      return false;
    }

    emitTelemetry("tengu_oauth_token_refresh_starting", {});
    const refreshed = await refreshOAuthToken(tokensUnderLock.refreshToken, {
      scopes: tokensUnderLock.scopes,
    });

    saveOAuthTokens(refreshed);
    invalidateKeychainCache();
    return true;
  } catch (err) {
    logError(err instanceof Error ? err : new Error(String(err)));
    invalidateKeychainCache();

    // Check if another process refreshed successfully while we failed
    const recovered = await getOAuthTokensAsync();
    if (recovered && !isOAuthTokenExpired(recovered.expiresAt)) {
      emitTelemetry("tengu_oauth_token_refresh_race_recovered", {});
      return true;
    }
    return false;
  } finally {
    emitTelemetry("tengu_oauth_token_refresh_lock_releasing", {});
    await releaseLock();
    emitTelemetry("tengu_oauth_token_refresh_lock_released", {});
  }
}

/**
 * Attempt to recover from a 401 by re-reading tokens or force-refreshing.
 * Original: `xk`
 *
 * @param {string} failedAccessToken - the token that received a 401
 * @returns {Promise<boolean>} true if recovery succeeded
 */
export async function recoverFrom401(failedAccessToken) {
  invalidateKeychainCache();
  const current = getOAuthTokens();
  if (!current?.refreshToken) return false;

  // If storage already has a different (newer) token, we're good
  if (current.accessToken !== failedAccessToken) {
    emitTelemetry("tengu_oauth_401_recovered_from_keychain", {});
    return true;
  }

  // Otherwise force a refresh
  return proactiveTokenRefresh(0, true);
}

// ---------------------------------------------------------------------------
// § 18  API Key Storage in Keychain
//       Original: d$8  (lines 539404-539441)
// ---------------------------------------------------------------------------

/**
 * Persist a CLI API key to the macOS Keychain (or config file on other platforms).
 * Original: `d$8`
 *
 * @param {string} apiKey
 */
async function storeApiKeyInKeychain(apiKey) {
  if (!/^[a-zA-Z0-9\-_]+$/.test(apiKey)) {
    throw new Error(
      "Invalid API key format. API key must contain only alphanumeric characters, dashes, and underscores.",
    );
  }

  let savedToKeychain = false;

  if (process.platform === "darwin") {
    try {
      const service = buildKeychainServiceName("");
      const account = getSystemUsername();
      const hex = Buffer.from(apiKey, "utf-8").toString("hex");
      const command = `add-generic-password -U -a "${account}" -s "${service}" -X "${hex}"\n`;
      // In the original: await execa("security", ["-i"], { input: command, reject: false })
      emitTelemetry("tengu_api_key_saved_to_keychain", {});
      savedToKeychain = true;
    } catch (err) {
      logError(err);
      emitTelemetry("tengu_api_key_keychain_error", { error: err.message });
      emitTelemetry("tengu_api_key_saved_to_config", {});
    }
  } else {
    emitTelemetry("tengu_api_key_saved_to_config", {});
  }

  // Also store in the config file as fallback
  // Original updates the global config store with primaryApiKey
}

// ---------------------------------------------------------------------------
// § 19  Helper Stubs
// ---------------------------------------------------------------------------

/**
 * Open a URL in the user's default browser.
 * Original: `n9`  (lines 279837+)
 *
 * @param {string} url
 * @returns {Promise<boolean>}
 */
async function openInBrowser(url) {
  const { exec } = require("child_process");
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "explorer"
        : "xdg-open";

  return new Promise((resolve) => {
    exec(`${cmd} "${url}"`, (err) => resolve(!err));
  });
}

/**
 * Placeholder for file-system lock acquisition (proper-lockfile in the original).
 * @param {string} dir
 * @returns {Promise<function>} release function
 */
async function acquireFileLock(dir) {
  // In production, this uses `proper-lockfile` or similar.
  // Returns an async function that releases the lock.
  return async () => {};
}

/**
 * Placeholder for synchronous shell command execution.
 * Original uses execa.sync / child_process.execSync
 */
function execSync(cmd) {
  return require("child_process").execSync(cmd, { encoding: "utf8" }).trim();
}

/**
 * Placeholder for piped synchronous execution (stdin).
 */
function execSyncPiped(cmd, args, opts) {
  const result = require("child_process").spawnSync(cmd, args, {
    ...opts,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return { exitCode: result.status };
}

/**
 * Placeholder for async shell command execution.
 */
async function execAsync(cmd, args) {
  const { spawn } = require("child_process");
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout?.on("data", (d) => (stdout += d.toString()));
    child.on("close", (code) => resolve({ stdout, code }));
  });
}

// ---------------------------------------------------------------------------
// § 20  Type Definitions (JSDoc)
// ---------------------------------------------------------------------------

/**
 * @typedef {object} OAuthTokenSet
 * @property {string}      accessToken       - JWT or opaque access token
 * @property {string|null}  refreshToken      - refresh token (null for env-var tokens)
 * @property {number|null}  expiresAt         - epoch ms when accessToken expires
 * @property {string[]}    scopes            - granted OAuth scopes
 * @property {string|null}  subscriptionType  - "pro" | "max" | "team" | "enterprise" | null
 * @property {string|null}  rateLimitTier     - rate-limit tier identifier
 * @property {object}      [profile]         - raw profile data from /api/oauth/profile
 * @property {object}      [tokenAccount]    - { uuid, emailAddress, organizationUuid }
 */

/**
 * @typedef {object} ProfileInfo
 * @property {string|null}  subscriptionType
 * @property {string|null}  rateLimitTier
 * @property {boolean|null} hasExtraUsageEnabled
 * @property {string|null}  billingType
 * @property {string}      [displayName]
 * @property {string}      [accountCreatedAt]
 * @property {string}      [subscriptionCreatedAt]
 * @property {object}       rawProfile
 */
