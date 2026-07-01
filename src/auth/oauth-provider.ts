// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Custom OAuthServerProvider for the self-hosted Node path.
//
// This server is simultaneously an OAuth 2.1 AS to Claude (issues its own
// MCP tokens backed by SqlServerStore) and an OAuth 2.0 client to Acumatica
// (brokers the real login). Mirror of what workers-oauth-provider does on the
// Cloudflare path.
//
// All OAuth state lives in IKeyValueStore (SQL mcp_kv) with TTLs:
//   oauth_client:{id}        — permanent   — DCR registrations
//   acumatica_state:{uuid}   — 600s        — authorize → callback
//   mcp_authcode:{uuid}      — 300s        — consent → /token (one-time)
//   mcp_token:{uuid}         — 3600s       — MCP access tokens
//   mcp_refresh:{uuid}       — 30d         — MCP refresh tokens

import type { Response } from "express";
import type { IKeyValueStore } from "../lib/kv-store";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type {
  OAuthServerProvider,
  AuthorizationParams,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";

const OAUTH_STATE_COOKIE = "acu_oauth_state";
const ACUMATICA_STATE_TTL_SECONDS = 600;
const MCP_AUTHCODE_TTL_SECONDS = 300;
const MCP_TOKEN_TTL_SECONDS = 3600;
const MCP_REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Stored in `acumatica_state:{uuid}` — all MCP OAuth params for the pending login. */
export interface StoredAcumaticaState {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  clientState?: string;
}

/** Stored in `mcp_authcode:{uuid}` — consumed once at /token exchange. */
interface StoredMcpAuthCode {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  acumaticaUsername: string;
  acumaticaDisplayName: string;
  scopes: string[];
}

/** Stored in `mcp_token:{uuid}`. */
interface StoredMcpToken {
  clientId: string;
  acumaticaUsername: string;
  acumaticaDisplayName: string;
  scopes: string[];
  expiresAt: number; // Unix seconds
}

/** Stored in `mcp_refresh:{uuid}`. */
interface StoredMcpRefresh {
  clientId: string;
  acumaticaUsername: string;
  acumaticaDisplayName: string;
  scopes: string[];
}

/**
 * KV-backed OAuth client store. Supports DCR and CIMD.
 *
 * CIMD (Client ID Metadata Document): when client_id is an https URL, the
 * store fetches the metadata document from that URL and caches it for 1 hour.
 * This is how claude.ai connects — it sends
 * client_id=https://claude.ai/oauth/mcp-oauth-client-metadata rather than
 * doing a DCR registration first. Clients never expire (DCR); CIMD cache TTL = 1h.
 */
export class KvClientsStore implements OAuthRegisteredClientsStore {
  constructor(private readonly store: IKeyValueStore) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    // Standard DCR lookup
    const raw = await this.store.get(`oauth_client:${clientId}`);
    if (raw) return JSON.parse(raw) as OAuthClientInformationFull;

    // CIMD: if client_id is an https URL, fetch the client metadata document
    let url: URL;
    try { url = new URL(clientId); } catch { return undefined; }
    if (url.protocol !== "https:") return undefined;

    return this.fetchAndCacheCimdClient(clientId);
  }

  async registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">
  ): Promise<OAuthClientInformationFull> {
    const full: OAuthClientInformationFull = {
      ...client,
      client_id: crypto.randomUUID(),
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
    await this.store.put(`oauth_client:${full.client_id}`, JSON.stringify(full));
    return full;
  }

  private async fetchAndCacheCimdClient(
    clientId: string
  ): Promise<OAuthClientInformationFull | undefined> {
    const cacheKey = `cimd:${clientId}`;
    const cached = await this.store.get(cacheKey);
    if (cached) return JSON.parse(cached) as OAuthClientInformationFull;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      let fetchRes: Awaited<ReturnType<typeof fetch>>;
      try {
        fetchRes = await fetch(clientId, {
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      if (!fetchRes.ok) {
        console.error(JSON.stringify({ level: "error", type: "cimd_fetch_failed", clientId, status: fetchRes.status }));
        return undefined;
      }
      const doc = (await fetchRes.json()) as Record<string, unknown>;
      const client: OAuthClientInformationFull = {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        redirect_uris: Array.isArray(doc.redirect_uris) ? (doc.redirect_uris as string[]) : [],
        token_endpoint_auth_method:
          typeof doc.token_endpoint_auth_method === "string" ? doc.token_endpoint_auth_method : "none",
        grant_types: Array.isArray(doc.grant_types) ? (doc.grant_types as string[]) : ["authorization_code"],
        response_types: Array.isArray(doc.response_types) ? (doc.response_types as string[]) : ["code"],
        client_name: typeof doc.client_name === "string" ? doc.client_name : undefined,
        client_uri: typeof doc.client_uri === "string" ? doc.client_uri : undefined,
      };
      await this.store.put(cacheKey, JSON.stringify(client), { expirationTtl: 3600 });
      console.log(JSON.stringify({ level: "info", type: "cimd_client_registered", clientId }));
      return client;
    } catch (err) {
      console.error(JSON.stringify({ level: "error", type: "cimd_fetch_failed", clientId, error: String(err) }));
      return undefined;
    }
  }
}

export interface AcumaticaOAuthProviderConfig {
  acumaticaUrl: string;
  acumaticaClientId: string;
  acumaticaClientSecret: string;
  publicBaseUrl: string;
}

export class AcumaticaOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;

  constructor(
    private readonly store: IKeyValueStore,
    private readonly config: AcumaticaOAuthProviderConfig
  ) {
    this.clientsStore = new KvClientsStore(store);
  }

  /**
   * Start the OAuth flow: stash the MCP authorize params, set the state
   * cookie, redirect to Acumatica login.
   */
  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response
  ): Promise<void> {
    const state = crypto.randomUUID();

    const stored: StoredAcumaticaState = {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scopes: params.scopes ?? [],
      clientState: params.state,
    };

    await this.store.put(`acumatica_state:${state}`, JSON.stringify(stored), {
      expirationTtl: ACUMATICA_STATE_TTL_SECONDS,
    });

    // Bind state to the browser that started the flow (login-CSRF protection).
    // Secure flag is omitted on HTTP (local dev) — browsers reject Secure
    // cookies over plain HTTP.
    const isHttps = this.config.publicBaseUrl.startsWith("https://");
    const securePart = isHttps ? "; Secure" : "";
    res.setHeader(
      "Set-Cookie",
      `${OAUTH_STATE_COOKIE}=${state}; HttpOnly${securePart}; SameSite=Lax; Path=/; Max-Age=${ACUMATICA_STATE_TTL_SECONDS}`
    );

    const authorizeUrl = new URL(`${this.config.acumaticaUrl}/identity/connect/authorize`);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("client_id", this.config.acumaticaClientId);
    authorizeUrl.searchParams.set("redirect_uri", `${this.config.publicBaseUrl}/callback`);
    // offline_access is REQUIRED for IdentityServer to issue a refresh token.
    authorizeUrl.searchParams.set("scope", "api openid profile email offline_access");
    authorizeUrl.searchParams.set("state", state);

    res.redirect(authorizeUrl.toString());
  }

  /**
   * Return the PKCE code_challenge for the given MCP auth code.
   * The SDK token handler calls this first, then verifies the challenge
   * before calling exchangeAuthorizationCode.
   */
  async challengeForAuthorizationCode(
    _client: OAuthClientInformationFull,
    authorizationCode: string
  ): Promise<string> {
    const raw = await this.store.get(`mcp_authcode:${authorizationCode}`);
    if (!raw) {
      throw new Error("Authorization code not found or expired");
    }
    return (JSON.parse(raw) as StoredMcpAuthCode).codeChallenge;
  }

  /**
   * Exchange the (already PKCE-verified) MCP auth code for MCP tokens.
   * Deletes the code on use — single-use.
   */
  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    _redirectUri?: string
  ): Promise<OAuthTokens> {
    const raw = await this.store.get(`mcp_authcode:${authorizationCode}`);
    if (!raw) {
      throw new Error("Authorization code not found or expired");
    }
    const code: StoredMcpAuthCode = JSON.parse(raw);
    await this.store.delete(`mcp_authcode:${authorizationCode}`);

    return this.issueMcpTokens(client.client_id, code.acumaticaUsername, code.acumaticaDisplayName, code.scopes);
  }

  /**
   * Exchange a refresh token for a new MCP access token.
   * Reuses the same refresh token (refresh token rotation not implemented here).
   */
  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[]
  ): Promise<OAuthTokens> {
    const raw = await this.store.get(`mcp_refresh:${refreshToken}`);
    if (!raw) {
      throw new Error("Refresh token not found or expired");
    }
    const stored: StoredMcpRefresh = JSON.parse(raw);
    const effectiveScopes = scopes && scopes.length > 0 ? scopes : stored.scopes;

    const accessToken = crypto.randomUUID();
    await this.store.put(
      `mcp_token:${accessToken}`,
      JSON.stringify({
        clientId: client.client_id,
        acumaticaUsername: stored.acumaticaUsername,
        acumaticaDisplayName: stored.acumaticaDisplayName,
        scopes: effectiveScopes,
        expiresAt: Math.floor(Date.now() / 1000) + MCP_TOKEN_TTL_SECONDS,
      } satisfies StoredMcpToken),
      { expirationTtl: MCP_TOKEN_TTL_SECONDS }
    );

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: MCP_TOKEN_TTL_SECONDS,
      scope: effectiveScopes.join(" "),
      refresh_token: refreshToken,
    };
  }

  /**
   * Verify a bearer token and return its AuthInfo.
   * extra.acumaticaUsername / extra.acumaticaDisplayName feed resolveProps().
   */
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const raw = await this.store.get(`mcp_token:${token}`);
    if (!raw) {
      throw new Error("Invalid or expired access token");
    }
    const stored: StoredMcpToken = JSON.parse(raw);
    if (stored.expiresAt < Math.floor(Date.now() / 1000)) {
      throw new Error("Access token expired");
    }
    return {
      token,
      clientId: stored.clientId,
      scopes: stored.scopes,
      expiresAt: stored.expiresAt,
      extra: {
        acumaticaUsername: stored.acumaticaUsername,
        acumaticaDisplayName: stored.acumaticaDisplayName,
      },
    };
  }

  /** Revoke an access or refresh token. No-op if already gone. */
  async revokeToken(
    _client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest
  ): Promise<void> {
    const { token, token_type_hint } = request;
    if (token_type_hint === "refresh_token") {
      await this.store.delete(`mcp_refresh:${token}`).catch(() => {});
    } else {
      await Promise.all([
        this.store.delete(`mcp_token:${token}`).catch(() => {}),
        this.store.delete(`mcp_refresh:${token}`).catch(() => {}),
      ]);
    }
  }

  // ── Internal helpers used by auth-routes.ts ───────────────────────────────

  /**
   * Load and atomically consume the acumatica_state record set in authorize().
   * Returns null if the state is unknown or expired.
   */
  async getAndDeleteAcumaticaState(state: string): Promise<StoredAcumaticaState | null> {
    const raw = await this.store.get(`acumatica_state:${state}`);
    if (!raw) return null;
    await this.store.delete(`acumatica_state:${state}`);
    return JSON.parse(raw) as StoredAcumaticaState;
  }

  /**
   * Mint the MCP auth code after the user consents. The code is stored for
   * one-time use by the SDK's /token handler (challengeForAuthorizationCode +
   * exchangeAuthorizationCode). Returns enough data for the consent POST to
   * build the redirect back to Claude.
   */
  async completeConsent(opts: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    acumaticaUsername: string;
    acumaticaDisplayName: string;
    scopes: string[];
    clientState?: string;
  }): Promise<{ code: string; redirectUri: string; clientState?: string }> {
    const code = crypto.randomUUID();
    await this.store.put(
      `mcp_authcode:${code}`,
      JSON.stringify({
        clientId: opts.clientId,
        redirectUri: opts.redirectUri,
        codeChallenge: opts.codeChallenge,
        acumaticaUsername: opts.acumaticaUsername,
        acumaticaDisplayName: opts.acumaticaDisplayName,
        scopes: opts.scopes,
      } satisfies StoredMcpAuthCode),
      { expirationTtl: MCP_AUTHCODE_TTL_SECONDS }
    );
    return { code, redirectUri: opts.redirectUri, clientState: opts.clientState };
  }

  // ── Private ───────────────────────────────────────────────────────────────

  private async issueMcpTokens(
    clientId: string,
    acumaticaUsername: string,
    acumaticaDisplayName: string,
    scopes: string[]
  ): Promise<OAuthTokens> {
    const accessToken = crypto.randomUUID();
    const refreshToken = crypto.randomUUID();
    const expiresAt = Math.floor(Date.now() / 1000) + MCP_TOKEN_TTL_SECONDS;

    await Promise.all([
      this.store.put(
        `mcp_token:${accessToken}`,
        JSON.stringify({
          clientId,
          acumaticaUsername,
          acumaticaDisplayName,
          scopes,
          expiresAt,
        } satisfies StoredMcpToken),
        { expirationTtl: MCP_TOKEN_TTL_SECONDS }
      ),
      this.store.put(
        `mcp_refresh:${refreshToken}`,
        JSON.stringify({
          clientId,
          acumaticaUsername,
          acumaticaDisplayName,
          scopes,
        } satisfies StoredMcpRefresh),
        { expirationTtl: MCP_REFRESH_TTL_SECONDS }
      ),
    ]);

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: MCP_TOKEN_TTL_SECONDS,
      scope: scopes.join(" "),
      refresh_token: refreshToken,
    };
  }
}
