// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Self-hosted ITokenProvider. Replaces the Cloudflare per-user TokenManager
// Durable Object: it owns a user's Acumatica token (read from the store,
// refresh when stale, write back) and serializes concurrent refreshes so two
// of Claude's parallel tool calls can't race on IdentityServer's
// rotate-on-use refresh token.
//
// The DO got per-user serialization for free (one DO instance per user). Here
// one provider instance serves every user in the company, so we keep a small
// in-process "one refresh at a time, per username" lock (the `inflight` map).
// Single process = no distributed lock needed.
//
// Place at: src/platform/node-token-provider.ts

import type { IKeyValueStore } from "../lib/kv-store";
import type { ITokenProvider, TokenResult } from "../lib/token-provider";
import type { StoredToken } from "../types/acumatica";
import { refreshAcumaticaToken, USER_TOKEN_TTL_SECONDS } from "../auth/acumatica-oauth";
import { decryptString, encryptString } from "../lib/crypto";

export interface NodeTokenProviderConfig {
  url: string;
  clientId: string;
  clientSecret: string;
  cookieEncryptionKey: string;
}

function tokenKey(username: string): string {
  return `user_token:${username}`;
}

export class NodeTokenProvider implements ITokenProvider {
  // One in-flight resolve per username. Concurrent callers share it, so a
  // refresh happens at most once per user at a time (the DO's `inflight`,
  // scoped per-username instead of per-DO-instance).
  private inflight = new Map<string, Promise<TokenResult>>();

  constructor(
    private readonly store: IKeyValueStore,
    private readonly config: NodeTokenProviderConfig
  ) {}

  /** Return a valid access token for the user, refreshing if necessary. */
  async getAccessToken(username: string): Promise<TokenResult> {
    const existing = this.inflight.get(username);
    if (existing) return existing;

    const p = this.resolve(username);
    this.inflight.set(username, p);
    void p.finally(() => {
      if (this.inflight.get(username) === p) this.inflight.delete(username);
    });
    return p;
  }

  /**
   * Seed a freshly-issued token right after OAuth login (Phase 5 callback),
   * so there's no window where a stale record is read after re-auth.
   * `stored.refresh_token` must already be encrypted by the caller.
   */
  async setToken(username: string, stored: StoredToken): Promise<void> {
    await this.writeToken(username, stored);
    this.inflight.delete(username); // drop any refresh racing this fresh token
  }

  private async resolve(username: string): Promise<TokenResult> {
    let stored: StoredToken | undefined;
    try {
      stored = await this.readToken(username);
    } catch (e) {
      this.logOutcome(username, "transient", "storage_read_error");
      return {
        status: "transient",
        message: e instanceof Error ? e.message : "storage error",
      };
    }

    if (!stored) {
      this.logOutcome(username, "reauth", "no_token");
      return {
        status: "reauth",
        message:
          "No Acumatica token found for your account. Please reconnect to re-authorize with Acumatica.",
      };
    }

    // Still has at least 60s of life — use it as-is. (Phase 4 smoke test stays
    // on this happy path: seed a token with a far-future expires_at and the
    // refresh/decrypt branches below are never touched.)
    if (stored.expires_at > Date.now() + 60_000) {
      return { status: "ok", accessToken: stored.access_token };
    }

    if (!stored.refresh_token) {
      this.logOutcome(username, "reauth", "no_refresh_token");
      return {
        status: "reauth",
        message:
          "Your Acumatica session has expired and no refresh token is available. Please reconnect to re-authorize.",
      };
    }

    let refreshToken: string;
    try {
      refreshToken = await decryptString(stored.refresh_token, this.config.cookieEncryptionKey);
    } catch {
      // Corrupt record or rotated COOKIE_ENCRYPTION_KEY — unrecoverable.
      this.logOutcome(username, "reauth", "decrypt_failed");
      return {
        status: "reauth",
        message:
          "Your stored Acumatica credentials could not be read. Please reconnect to re-authorize.",
      };
    }

    const outcome = await refreshAcumaticaToken(
      { url: this.config.url, clientId: this.config.clientId, clientSecret: this.config.clientSecret },
      refreshToken,
      username
    );

    if (outcome.status === "ok") {
      const encryptedRefresh = await encryptString(
        outcome.refresh_token,
        this.config.cookieEncryptionKey
      );
      const next: StoredToken = {
        access_token: outcome.access_token,
        refresh_token: encryptedRefresh,
        expires_at: Date.now() + outcome.expires_in * 1000,
      };
      await this.writeToken(username, next);
      return { status: "ok", accessToken: outcome.access_token };
    }

    if (outcome.status === "reauth") {
      this.logOutcome(username, "reauth", "refresh_4xx");
      return {
        status: "reauth",
        message:
          "Your Acumatica session has expired. Re-authorizing — reconnect the MCP server if you are not prompted automatically.",
      };
    }

    this.logOutcome(username, "transient", `refresh_${outcome.detail}`);
    return {
      status: "transient",
      message: `Acumatica token refresh failed (${outcome.detail}). Please try again shortly.`,
    };
  }

  // Single store now (no DO-vs-KV reconciliation like the Cloudflare version).
  private async readToken(username: string): Promise<StoredToken | undefined> {
    const raw = await this.store.get(tokenKey(username));
    return raw ? (JSON.parse(raw) as StoredToken) : undefined;
  }

  private async writeToken(username: string, stored: StoredToken): Promise<void> {
    await this.store.put(tokenKey(username), JSON.stringify(stored), {
      expirationTtl: USER_TOKEN_TTL_SECONDS,
    });
  }

  /** Structured diagnostic for any non-ok resolution. Never logs token material. */
  private logOutcome(username: string, status: string, reason: string): void {
    console.log(
      JSON.stringify({
        level: "warn",
        type: "token_resolve_outcome",
        timestamp: new Date().toISOString(),
        acumaticaUsername: username,
        status,
        reason,
      })
    );
  }
}
