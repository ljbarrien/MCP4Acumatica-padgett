// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0

import { OAuthProvider, getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Env, AppEnv, AuthProps } from "./types/acumatica";
import { registerAllTools } from "./register-tools";
import { AcumaticaApiError } from "./lib/acumatica-client";
import { RateLimitError } from "./lib/rate-limiter";
import { redactFields, redactParamsForLog } from "./lib/redact";
import { logRedaction, logError, writeLogsToR2 } from "./lib/logger";
import { getConfig } from "./lib/config";
import { CloudflareKVStore } from "./platform/cloudflare-kv-store";
import { CloudflareR2BlobStore } from "./platform/cloudflare-r2-blob-store";
import { DOTokenProvider } from "./platform/do-token-provider";
import { AcumaticaAuthHandler } from "./auth/acumatica-auth-handler";
import { ReauthRequiredError } from "./auth/acumatica-oauth";

// Re-exported so the Cloudflare runtime can find the DO class named in
// wrangler.jsonc's durable_objects bindings / migrations.
export { TokenManager } from "./token-manager";

export class AcumaticaMcpServer extends McpAgent<Env, Record<string, unknown>, AuthProps> {
  server = new McpServer({
    name: "mcp4acumatica",
    version: "0.36.0",
  });

  private redactPatterns?: string;
  private redactSkip?: string;
  // Constructed in init(); never mutate `this.env` (which the CF runtime
  // hands us) because that object is shared across the isolate.
  private appEnv!: AppEnv;

  // ── Log buffering ──────────────────────────────────────────────
  // Buffer entries and flush to R2 when the buffer hits a size
  // threshold OR a DO alarm fires. The buffer is persisted to
  // `ctx.storage` on every append, so eviction between the tool call
  // and the alarm firing can't drop the batch — the alarm handler
  // runs on a fresh DO instance with empty memory and hydrates the
  // buffer from storage before flushing.
  private logBuffer: Record<string, unknown>[] = [];
  private bufferHydrated = false;
  private alarmScheduled = false;
  private flushing = false;
  private static readonly LOG_FLUSH_THRESHOLD = 25;  // entries
  private static readonly LOG_FLUSH_DELAY_MS = 15_000;
  private static readonly LOG_RETRY_DELAY_MS = 30_000;
  private static readonly LOG_BUFFER_KEY = "log_buffer";

  async init() {
    // Build the platform-agnostic AppEnv from the Cloudflare bindings.
    // We construct a fresh object rather than mutating `this.env`; the CF
    // runtime may share that env reference across requests in the same
    // isolate, so hot-patching a `store` field onto it would be a
    // cross-request side effect masquerading as instance state.
    this.appEnv = {
      ACUMATICA_URL: this.env.ACUMATICA_URL,
      ACUMATICA_TENANT: this.env.ACUMATICA_TENANT,
      ACUMATICA_ENDPOINT_VERSION: this.env.ACUMATICA_ENDPOINT_VERSION,
      ACUMATICA_ENDPOINT_NAME: this.env.ACUMATICA_ENDPOINT_NAME,
      ACUMATICA_MAX_RECORDS: this.env.ACUMATICA_MAX_RECORDS,
      ACUMATICA_CLIENT_ID: this.env.ACUMATICA_CLIENT_ID,
      ACUMATICA_CLIENT_SECRET: this.env.ACUMATICA_CLIENT_SECRET,
      COOKIE_ENCRYPTION_KEY: this.env.COOKIE_ENCRYPTION_KEY,
      ACUMATICA_MCP_ROLE: this.env.ACUMATICA_MCP_ROLE,
      REDACT_PATTERNS: this.env.REDACT_PATTERNS,
      REDACT_SKIP: this.env.REDACT_SKIP,
      store: new CloudflareKVStore(this.env.TOKEN_STORE),
      tokenProvider: new DOTokenProvider(this.env.TOKEN_MANAGER),
      indexStore: this.env.INDEX_STORE ? new CloudflareR2BlobStore(this.env.INDEX_STORE) : undefined,
    };

    // Read runtime config from KV with env var fallback
    this.redactPatterns = await getConfig(this.appEnv.store, "redact_patterns", this.appEnv.REDACT_PATTERNS);
    this.redactSkip = await getConfig(this.appEnv.store, "redact_skip", this.appEnv.REDACT_SKIP);

    // All tool registration now lives in the shared module (src/register-tools.ts)
    // so the Cloudflare and Node (self-host) entry points can't drift. The DO
    // supplies its own identity (this.props) and its R2-buffering callTool.
    await registerAllTools(this.server, this.appEnv, {
      getProps: () => this.props,
      callTool: (fn, toolName, params) => this.callTool(fn, toolName, params),
    });
  }

  /**
   * Hydrate the in-memory buffer from persistent storage. Runs once per
   * DO instance lifetime. This is the piece that lets the alarm path
   * survive DO eviction: when the runtime spins up a fresh instance to
   * run `alarm()`, `this.logBuffer` starts empty, and without hydration
   * the flush would be a no-op.
   */
  private async hydrateBuffer(): Promise<void> {
    if (this.bufferHydrated) return;
    const persisted = await this.ctx.storage.get<Record<string, unknown>[]>(
      AcumaticaMcpServer.LOG_BUFFER_KEY
    );
    if (persisted && persisted.length > 0) {
      // Persisted entries are older than anything already pushed in this
      // instance — keep them first so R2 files stay chronologically ordered.
      this.logBuffer = [...persisted, ...this.logBuffer];
    }
    this.bufferHydrated = true;
  }

  /** Mirror the in-memory buffer to DO storage (or clear it when empty). */
  private async persistBuffer(): Promise<void> {
    if (this.logBuffer.length === 0) {
      await this.ctx.storage.delete(AcumaticaMcpServer.LOG_BUFFER_KEY);
    } else {
      await this.ctx.storage.put(AcumaticaMcpServer.LOG_BUFFER_KEY, this.logBuffer);
    }
  }

  /**
   * Flush buffered log entries to R2. Serialized via `flushing` so the
   * threshold path and alarm path can't race. On R2 failure the snapshot
   * is re-enqueued at the head of the buffer and a retry alarm is
   * scheduled — previously this silently dropped the batch.
   */
  private async flushLogs(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      await this.hydrateBuffer();
      if (this.logBuffer.length === 0) return;
      const entries = this.logBuffer.slice();
      this.logBuffer = [];
      await this.persistBuffer();
      const ok = await writeLogsToR2(this.env.mcp4acumatica_logs, entries);
      if (!ok) {
        // Re-enqueue at the head so ordering is preserved, and schedule
        // a retry alarm. Any entries buffered during the await go after.
        this.logBuffer = [...entries, ...this.logBuffer];
        await this.persistBuffer();
        await this.scheduleAlarm(AcumaticaMcpServer.LOG_RETRY_DELAY_MS);
      }
    } finally {
      this.flushing = false;
    }
  }

  /**
   * Add log entries to the buffer. Flush immediately if the size
   * threshold is reached; otherwise ensure a DO alarm is scheduled
   * so an idle buffer still lands in R2. The buffer is mirrored to
   * DO storage so eviction before the alarm fires can't drop it.
   */
  private async bufferLogs(entries: Record<string, unknown>[]): Promise<void> {
    await this.hydrateBuffer();
    this.logBuffer.push(...entries);
    await this.persistBuffer();
    if (this.logBuffer.length >= AcumaticaMcpServer.LOG_FLUSH_THRESHOLD && !this.flushing) {
      await this.flushLogs();
      return;
    }
    await this.scheduleAlarm(AcumaticaMcpServer.LOG_FLUSH_DELAY_MS);
  }

  private async scheduleAlarm(delayMs: number): Promise<void> {
    if (this.alarmScheduled) return;
    await this.ctx.storage.setAlarm(Date.now() + delayMs);
    this.alarmScheduled = true;
  }

  /**
   * DO alarm handler — fires after LOG_FLUSH_DELAY_MS of idle to drain
   * the buffer. Runs on a fresh DO instance after eviction, so
   * `flushLogs()` must hydrate from storage before flushing to R2.
   */
  async alarm(): Promise<void> {
    this.alarmScheduled = false;
    await this.flushLogs();
  }

  /**
   * Revoke this user's MCP grant(s) so the next `/mcp` request fails bearer
   * validation (401 + WWW-Authenticate) and the client silently re-runs OAuth.
   * Called when the downstream Acumatica authorization is permanently dead.
   *
   * The grant's `userId` is the Acumatica username (see completeAuthorization
   * in the auth handler), so we can find this user's grants without threading a
   * grant ID through props. All of the user's grants share the one per-user
   * Acumatica token — if it's dead it's dead for every client, so revoking all
   * of them is correct; each re-auths independently on its next call.
   *
   * `env.OAUTH_PROVIDER` is injected only on the Worker request path, not on the
   * DO's env, so we reconstruct the helpers from the shared provider options.
   */
  private async revokeUserGrantsForReauth(): Promise<void> {
    const username = this.props.acumaticaUsername;
    if (!username) return;
    try {
      const api = getOAuthApi(oauthProviderOptions, this.env);
      let cursor: string | undefined;
      do {
        const page = await api.listUserGrants(username, cursor ? { cursor } : undefined);
        await Promise.allSettled(page.items.map((g) => api.revokeGrant(g.id, username)));
        cursor = page.cursor;
      } while (cursor);
    } catch (err) {
      // Revocation is best-effort — if it fails the user falls back to the
      // existing "please reconnect" behavior rather than silent re-auth.
      console.error("Failed to revoke MCP grant for re-auth:", err instanceof Error ? err.message : err);
    }
  }

  /**
   * Wraps a tool handler, catching known errors and returning
   * MCP-formatted text content.
   */
  private async callTool(
    fn: () => Promise<unknown>,
    toolName?: string,
    params?: Record<string, unknown>
  ): Promise<{ content: Array<{ type: "text"; text: string }> }> {
    const start = Date.now();
    const r2Entries: Record<string, unknown>[] = [];
    // Scrub any SSN/card-shaped needles the model passed inside filter
    // expressions or other string params. These go into the long-term
    // audit log; the name-based redactor doesn't help here because the
    // param *keys* (filterExpression, topN, etc.) are not PII.
    const toolParams = redactParamsForLog(params || {});

    try {
      const result = await fn();

      // Apply sensitive field redaction (uses KV config with env var fallback)
      const { data, redactedFields: redacted } = redactFields(
        result,
        this.redactPatterns,
        this.redactSkip
      );

      if (redacted.length > 0) {
        logRedaction(
          toolName || "unknown",
          this.props.acumaticaUsername,
          redacted
        );
        r2Entries.push({
          level: "info",
          type: "field_redaction",
          timestamp: new Date().toISOString(),
          tool: toolName || "unknown",
          acumaticaUsername: this.props.acumaticaUsername,
          redactedFields: redacted,
          redactedCount: redacted.length,
        });
      }

      // Log successful tool invocation. Per-HTTP-call logs are emitted
      // separately by AcumaticaClient as `acumatica_http_call`; this is
      // the MCP-level outcome as seen by the model.
      const durationMs = Date.now() - start;
      const invocationEntry = {
        level: "info",
        type: "tool_invocation",
        timestamp: new Date().toISOString(),
        tool: toolName || "unknown",
        acumaticaUsername: this.props.acumaticaUsername,
        params: toolParams,
        status: "success",
        durationMs,
      };
      console.log(JSON.stringify(invocationEntry));
      r2Entries.push(invocationEntry);

      // Buffer log entries (flushed to R2 on threshold or delayed alarm)
      await this.bufferLogs(r2Entries);

      const content: Array<{ type: "text"; text: string }> = [
        { type: "text" as const, text: JSON.stringify(data, null, 2) },
      ];

      if (redacted.length > 0) {
        content.push({
          type: "text" as const,
          text: `[Note: ${redacted.length} sensitive field(s) were automatically redacted. Verify critical data directly in Acumatica.]`,
        });
      }

      return { content };
    } catch (error) {
      const message =
        error instanceof AcumaticaApiError
          ? error.message
          : error instanceof RateLimitError
            ? error.message
            : error instanceof Error
              ? error.message
              : "An unexpected error occurred.";

      // Log failed tool invocation
      const durationMs = Date.now() - start;
      const errorEntry = {
        level: "error",
        type: "tool_invocation",
        timestamp: new Date().toISOString(),
        tool: toolName || "unknown",
        acumaticaUsername: this.props.acumaticaUsername,
        params: toolParams,
        status: "error",
        durationMs,
        error: message,
      };
      logError(toolName || "unknown", error);
      r2Entries.push(errorEntry);

      // Buffer log entries (flushed to R2 on threshold or delayed alarm)
      await this.bufferLogs(r2Entries);

      // Hard auth failure: revoke the MCP grant so the next request 401s and
      // the client re-runs OAuth automatically instead of the user manually
      // disconnecting/reconnecting. This turn still returns the error text;
      // Claude typically retries, at which point the re-auth kicks in.
      if (error instanceof ReauthRequiredError) {
        await this.revokeUserGrantsForReauth();
      }

      return {
        content: [{ type: "text" as const, text: `Error: ${message}` }],
      };
    }
  }
}

// The OAuthProvider wraps the entire worker.
// - apiRoute requests (/mcp, /sse) require a valid bearer token
// - All other requests are passed to the AcumaticaAuthHandler (login flow, health, etc.)
//
// The cast on `apiHandler` is narrow on purpose: `McpAgent.serve(path)`
// returns `{ fetch<E>(...) }` with a generic method, while OAuthProvider
// expects `ExportedHandler<Env>`. The shapes match but TS can't unify the
// generic, so we cast to the interface OAuthProvider wants. Replacing the
// previous `as any` keeps the rest of the type-check honest.
type ExportedHandlerWithFetch<E> = ExportedHandler<E> & Required<Pick<ExportedHandler<E>, "fetch">>;
const mcpApiHandler = AcumaticaMcpServer.serve("/mcp") as unknown as ExportedHandlerWithFetch<Env>;

// Shared between the live provider and the DO's grant-revocation path
// (getOAuthApi reconstructs the helpers from these same options).
export const oauthProviderOptions = {
  apiRoute: ["/mcp", "/sse"],
  apiHandler: mcpApiHandler,
  defaultHandler: AcumaticaAuthHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
  clientIdMetadataDocumentEnabled: true,
  scopesSupported: ["api"],
};

export default new OAuthProvider(oauthProviderOptions);
