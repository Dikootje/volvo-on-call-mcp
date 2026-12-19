import { createHash, randomBytes } from "node:crypto";
import type { Config } from "./config.js";
import { type Session, type Store, unixNow } from "./store.js";

const PENDING_LOGIN_TTL_SECONDS = 15 * 60;
const REFRESH_MARGIN_SECONDS = 30;
const REQUEST_TIMEOUT_MS = 30_000;

/** An auth problem the user has to fix; the message says how. */
export class AuthError extends Error {}

interface TokenResponse {
  access_token: string;
  token_type?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
}

interface Discovery {
  authorization_endpoint: string;
  token_endpoint: string;
}

function isLoopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

/** https everywhere; plain http only towards loopback (local testing). */
function assertSecure(url: URL, label: string): void {
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && isLoopback(url.hostname)) return;
  throw new AuthError(`${label} must use https (got ${url.origin}).`);
}

function requireCredentials(config: Config): { clientId: string; clientSecret: string } {
  if (!config.clientId || !config.clientSecret) {
    throw new AuthError(
      "Volvo OAuth client credentials are missing. Create and publish an app at https://developer.volvocars.com/account/ " +
        `with redirect URI ${config.redirectUri}, then set VOLVO_CLIENT_ID and VOLVO_CLIENT_SECRET (and VCC_API_KEY) ` +
        "in the server's environment and restart it."
    );
  }
  return { clientId: config.clientId, clientSecret: config.clientSecret };
}

async function fetchDiscovery(config: Config): Promise<Discovery> {
  const issuer = new URL(config.authIssuer);
  assertSecure(issuer, "Auth issuer");
  const response = await fetch(`${config.authIssuer}/.well-known/openid-configuration`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  if (!response.ok) throw new AuthError(`OIDC discovery at ${config.authIssuer} failed with HTTP ${response.status}.`);
  const discovery = (await response.json()) as Partial<Discovery>;
  for (const key of ["authorization_endpoint", "token_endpoint"] as const) {
    const value = discovery[key];
    if (typeof value !== "string") throw new AuthError(`OIDC discovery response has no ${key}.`);
    const endpoint = new URL(value);
    assertSecure(endpoint, key);
    if (endpoint.origin !== issuer.origin) throw new AuthError(`${key} must share the auth issuer origin.`);
  }
  return discovery as Discovery;
}

async function tokenRequest(tokenEndpoint: string, params: Record<string, string>): Promise<TokenResponse> {
  const response = await fetch(tokenEndpoint, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  });
  const body = await response.text();
  if (!response.ok) {
    throw new AuthError(`Token endpoint returned HTTP ${response.status}: ${body.trim().slice(0, 300)}`);
  }
  const parsed = JSON.parse(body) as Partial<TokenResponse>;
  if (typeof parsed.access_token !== "string") throw new AuthError("Token endpoint response has no access_token.");
  return parsed as TokenResponse;
}

function toSession(tokens: TokenResponse, tokenEndpoint: string, previous?: Session): Session {
  return {
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token ?? previous?.refresh_token,
    scope: tokens.scope ?? previous?.scope,
    token_type: tokens.token_type ?? previous?.token_type,
    expires_at: typeof tokens.expires_in === "number" ? unixNow() + tokens.expires_in : undefined,
    token_endpoint: tokenEndpoint
  };
}

/** Accepts the full redirected URL, a path with query, or a bare query string. */
function parseCallback(input: string, redirectUri: string): URLSearchParams {
  const raw = input.trim();
  if (!raw) throw new AuthError("The callback URL is empty.");
  const expected = new URL(redirectUri);
  let url: URL;
  try {
    if (/^https?:\/\//.test(raw)) url = new URL(raw);
    else if (raw.startsWith("/")) url = new URL(raw, expected.origin);
    else if (raw.includes("=")) url = new URL(`${expected.pathname}?${raw.replace(/^\?/, "")}`, expected.origin);
    else throw new Error("no query");
  } catch {
    throw new AuthError("Invalid callback input. Paste the full redirected URL (it contains code= and state=).");
  }
  if (url.pathname !== expected.pathname) {
    throw new AuthError(`Unexpected callback path ${url.pathname}; expected ${expected.pathname}.`);
  }
  return url.searchParams;
}

export class Auth {
  private refreshing?: Promise<Session>;

  constructor(
    private readonly config: Config,
    private readonly store: Store
  ) {}

  /** Starts an authorization-code + PKCE login and returns the URL the user must open. */
  async startLogin(): Promise<string> {
    const { clientId } = requireCredentials(this.config);
    const discovery = await fetchDiscovery(this.config);
    const state = randomBytes(24).toString("base64url");
    const codeVerifier = randomBytes(64).toString("base64url");
    const url = new URL(discovery.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", this.config.redirectUri);
    url.searchParams.set("scope", this.config.scopes);
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", createHash("sha256").update(codeVerifier).digest("base64url"));
    url.searchParams.set("code_challenge_method", "S256");
    this.store.update(s => {
      s.pending_login = {
        state,
        code_verifier: codeVerifier,
        redirect_uri: this.config.redirectUri,
        token_endpoint: discovery.token_endpoint,
        created_at: unixNow()
      };
    });
    return url.toString();
  }

  /** Finishes the login started by startLogin with the URL the browser was redirected to. */
  async completeLogin(callback: string): Promise<Session> {
    const { clientId, clientSecret } = requireCredentials(this.config);
    const pending = this.store.read().pending_login;
    if (!pending || unixNow() - pending.created_at > PENDING_LOGIN_TTL_SECONDS) {
      throw new AuthError("No login is in progress (or it expired after 15 minutes). Start a new one first.");
    }
    const params = parseCallback(callback, pending.redirect_uri);
    const error = params.get("error");
    if (error) throw new AuthError(`Volvo rejected the login: ${error} ${params.get("error_description") ?? ""}`.trim());
    if (params.get("state") !== pending.state) {
      throw new AuthError("The callback's state does not match the login in progress. Start a new login and use its URL.");
    }
    const code = params.get("code");
    if (!code) throw new AuthError("The callback URL has no code parameter.");

    const tokens = await tokenRequest(pending.token_endpoint, {
      grant_type: "authorization_code",
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: pending.redirect_uri,
      code,
      code_verifier: pending.code_verifier
    });
    const session = toSession(tokens, pending.token_endpoint);
    this.store.update(s => {
      s.session = session;
      delete s.pending_login;
    });
    return session;
  }

  logout(): void {
    this.store.update(s => {
      delete s.session;
      delete s.pending_login;
    });
  }

  /** A valid access token, refreshed when it expires within 30 seconds or when `force` is set. */
  async accessToken(force = false): Promise<string> {
    const session = this.store.read().session;
    if (!session) {
      throw new AuthError("Not logged in to Volvo. Call volvo_auth_start, open the URL it returns, then call volvo_auth_complete.");
    }
    const expiring = session.expires_at !== undefined && session.expires_at <= unixNow() + REFRESH_MARGIN_SECONDS;
    if (!force && !expiring) return session.access_token;
    // One refresh at a time: Volvo rotates refresh tokens, so parallel refreshes would invalidate each other
    this.refreshing ??= this.refresh(session).finally(() => {
      this.refreshing = undefined;
    });
    return (await this.refreshing).access_token;
  }

  private async refresh(session: Session): Promise<Session> {
    if (!session.refresh_token) {
      throw new AuthError("The Volvo access token expired and there is no refresh token. Log in again with volvo_auth_start.");
    }
    const { clientId, clientSecret } = requireCredentials(this.config);
    let tokens: TokenResponse;
    try {
      tokens = await tokenRequest(session.token_endpoint, {
        grant_type: "refresh_token",
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: session.refresh_token
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new AuthError(`Refreshing the Volvo access token failed (${detail}). Log in again with volvo_auth_start.`);
    }
    const refreshed = toSession(tokens, session.token_endpoint, session);
    this.store.update(s => {
      s.session = refreshed;
    });
    return refreshed;
  }
}
