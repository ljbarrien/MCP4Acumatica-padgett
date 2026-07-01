// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Self-hosted Node entry point (Phase 5).
// Express + MCP SDK McpServer + StreamableHTTPServerTransport on POST /mcp.
// OAuth 2.1 AS via mcpAuthRouter + custom AcumaticaOAuthProvider.
// One process = one Acumatica tenant (one company). IIS strips the /<company>
// prefix, so this app serves at a plain port with no path prefix.
//
// Runtime deps:
//   express, @types/express, @modelcontextprotocol/sdk,
//   mssql, msnodesqlv8, @types/mssql, dotenv

import { config as loadDotenv } from "dotenv";
import { createRequire } from "node:module";
import express, { type Request, type Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, createOAuthMetadata } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";

import type { AppEnv, AuthProps } from "./types/acumatica";
import { SqlServerStore } from "./platform/sql-server-store";
import { NodeTokenProvider } from "./platform/node-token-provider";
import { registerAllTools, type RegisterCtx } from "./register-tools";
import { getConfig } from "./lib/config";
import { redactFields, redactParamsForLog } from "./lib/redact";
import { logRedaction, logError } from "./lib/logger";
import { AcumaticaApiError } from "./lib/acumatica-client";
import { RateLimitError } from "./lib/rate-limiter";
import { AcumaticaOAuthProvider } from "./auth/oauth-provider";
import { createAuthRouter } from "./auth/auth-routes";

// Load settings from this project's .dev.vars file (same KEY=value format as a
// .env file). Must run before any environment variable is read below.
loadDotenv({ path: ".dev.vars" });

// ── mssql / msnodesqlv8 must load via require, NOT an ESM import. ──
// An ESM import silently falls back to the tedious driver, which can't parse
// the ODBC connection string ("config.server is required"). (Phase 3 lesson.)
const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-var-requires
const sql = require("mssql/msnodesqlv8");

function reqEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

// Per-instance identity — set differently per company (.env per instance).
const COMPANY = reqEnv("MCP_COMPANY"); // e.g. "<company>" — also the mcp_kv tenant value
const PORT = parseInt(reqEnv("PORT"), 10); // e.g. 8787
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL ?? `http://localhost:${PORT}`;

async function main(): Promise<void> {
  // 1. SQL connection pool — Windows integrated auth via the ODBC driver.
  //    NOTE: match this to the exact connection your Phase 3 SqlServerStore
  //    unit test already proved against your SQL server and database. The store
  //    is driver-agnostic (the pool is injected), so the choice lives here.
  const pool = new sql.ConnectionPool({
    server: reqEnv("SQL_SERVER"), // your SQL server hostname
    database: reqEnv("SQL_DATABASE"), // your MCP database name
    driver: "msnodesqlv8",
    options: { trustedConnection: true },
  });
  await pool.connect();

  const store = new SqlServerStore(pool, COMPANY);

  // 2. Node platform pieces + the portable AppEnv.
  const tokenProvider = new NodeTokenProvider(store, {
    url: reqEnv("ACUMATICA_URL"),
    clientId: reqEnv("ACUMATICA_CLIENT_ID"),
    clientSecret: reqEnv("ACUMATICA_CLIENT_SECRET"),
    cookieEncryptionKey: reqEnv("COOKIE_ENCRYPTION_KEY"),
  });

  const appEnv: AppEnv = {
    ACUMATICA_URL: reqEnv("ACUMATICA_URL"),
    ACUMATICA_TENANT: reqEnv("ACUMATICA_TENANT"),
    ACUMATICA_ENDPOINT_VERSION: reqEnv("ACUMATICA_ENDPOINT_VERSION"), // your R1 value
    ACUMATICA_ENDPOINT_NAME: process.env.ACUMATICA_ENDPOINT_NAME, // optional, defaults "Default"
    ACUMATICA_MAX_RECORDS: process.env.ACUMATICA_MAX_RECORDS ?? "1000",
    ACUMATICA_CLIENT_ID: reqEnv("ACUMATICA_CLIENT_ID"),
    ACUMATICA_CLIENT_SECRET: reqEnv("ACUMATICA_CLIENT_SECRET"),
    COOKIE_ENCRYPTION_KEY: reqEnv("COOKIE_ENCRYPTION_KEY"),
    ACUMATICA_MCP_ROLE: process.env.ACUMATICA_MCP_ROLE,
    REDACT_PATTERNS: process.env.REDACT_PATTERNS,
    REDACT_SKIP: process.env.REDACT_SKIP,
    store,
    tokenProvider,
    indexStore: undefined, // Phase 4: schema-knowledge tools degrade to a "build the index" hint
  };

  // Resolve redaction config once at boot (KV/SQL override → env fallback),
  // exactly as the Cloudflare init() does. Avoids a store read per tool call.
  const redactPatterns = await getConfig(store, "redact_patterns", appEnv.REDACT_PATTERNS);
  const redactSkip = await getConfig(store, "redact_skip", appEnv.REDACT_SKIP);

  // 3. OAuth provider + HTTP server.
  const issuerUrl = new URL(PUBLIC_BASE_URL);

  const authProvider = new AcumaticaOAuthProvider(store, {
    acumaticaUrl: appEnv.ACUMATICA_URL,
    acumaticaClientId: appEnv.ACUMATICA_CLIENT_ID,
    acumaticaClientSecret: appEnv.ACUMATICA_CLIENT_SECRET,
    publicBaseUrl: PUBLIC_BASE_URL,
  });

  const app = express();
  app.use(express.json());

  // Build the OAuth metadata object so we can augment it before serving.
  // We add client_id_metadata_document_supported so claude.ai (which uses CIMD
  // rather than DCR) knows our server handles URL-format client IDs.
  // We also alias /.well-known/openid-configuration for ChatGPT compatibility.
  // Both handlers are mounted BEFORE mcpAuthRouter so they shadow the SDK's
  // default metadata handler for these two paths.
  const oauthMetadata = createOAuthMetadata({ provider: authProvider, issuerUrl, baseUrl: issuerUrl });
  const enhancedMetadata = { ...oauthMetadata, client_id_metadata_document_supported: true };
  const metadataHandler = (_req: Request, res: Response): void => {
    res.setHeader("Cache-Control", "no-store");
    res.json(enhancedMetadata);
  };
  app.get("/.well-known/oauth-authorization-server", metadataHandler);
  app.get("/.well-known/openid-configuration", metadataHandler);

  // SDK auth router: installs /authorize, /token, /register, /revoke,
  // /.well-known/oauth-authorization-server (shadowed above), /.well-known/oauth-protected-resource
  // MUST be mounted at app root per SDK docs.
  app.use(mcpAuthRouter({ provider: authProvider, issuerUrl, baseUrl: issuerUrl }));

  // Acumatica-specific routes: /callback (Acumatica redirect) + /consent.
  app.use(
    createAuthRouter(authProvider, tokenProvider, store, {
      acumaticaUrl: appEnv.ACUMATICA_URL,
      acumaticaTenant: appEnv.ACUMATICA_TENANT,
      acumaticaClientId: appEnv.ACUMATICA_CLIENT_ID,
      acumaticaClientSecret: appEnv.ACUMATICA_CLIENT_SECRET,
      acumaticaEndpointVersion: appEnv.ACUMATICA_ENDPOINT_VERSION,
      cookieEncryptionKey: appEnv.COOKIE_ENCRYPTION_KEY,
      publicBaseUrl: PUBLIC_BASE_URL,
      mcpRole: appEnv.ACUMATICA_MCP_ROLE,
    })
  );

  // Stateless Streamable HTTP: a fresh McpServer + transport per request,
  // bound to the authenticated user. requireBearerAuth validates the MCP
  // access token and populates req.auth for resolveProps().
  app.post("/mcp", requireBearerAuth({ verifier: authProvider }), async (req: Request, res: Response) => {
    try {
      const props = resolveProps(req);
      const server = await buildServer(appEnv, props, redactPatterns, redactSkip);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logError("mcp_request", err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  // Stateless server: no SSE stream (GET) and no session teardown (DELETE).
  const methodNotAllowed = (_req: Request, res: Response) =>
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed (stateless server)" },
      id: null,
    });
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  app.get("/health", (_req: Request, res: Response) => res.json({ ok: true, company: COMPANY }));

  app.listen(PORT, () => {
    console.log(
      JSON.stringify({
        level: "info",
        type: "server_start",
        company: COMPANY,
        port: PORT,
        timestamp: new Date().toISOString(),
      })
    );
  });
}

// ── Per-request identity ──────────────────────────────────────────
// Read the authenticated user from req.auth.extra, populated by
// requireBearerAuth via AcumaticaOAuthProvider.verifyAccessToken().
// Set DEV_NO_AUTH=1 to bypass OAuth and use MCP_DEV_USER for local debugging.
function resolveProps(req: Request): AuthProps {
  if (process.env.DEV_NO_AUTH === "1") {
    const username = process.env.MCP_DEV_USER ?? "dev-user";
    return { acumaticaUsername: username, acumaticaDisplayName: process.env.MCP_DEV_DISPLAY_NAME ?? username };
  }
  const extra = req.auth?.extra;
  if (!extra) {
    throw new Error("No auth info on request — bearer token missing or requireBearerAuth not applied");
  }
  return {
    acumaticaUsername: extra.acumaticaUsername as string,
    acumaticaDisplayName: (extra.acumaticaDisplayName as string) || (extra.acumaticaUsername as string),
  };
}

// ── Build a fresh MCP server bound to this request's user ──────────
async function buildServer(
  appEnv: AppEnv,
  props: AuthProps,
  redactPatterns?: string,
  redactSkip?: string
): Promise<McpServer> {
  const server = new McpServer({ name: "mcp4acumatica", version: "0.36.0" });
  const ctx: RegisterCtx = {
    getProps: () => props,
    callTool: makeCallTool(props, redactPatterns, redactSkip),
  };
  await registerAllTools(server, appEnv, ctx);
  return server;
}

// ── Node callTool: redaction + structured stdout logging ──────────
// Same redaction + audit fields as the Cloudflare callTool, minus the R2
// buffering / DO-alarm machinery. NSSM captures stdout to the per-company
// log folder, which is the runbook's chosen audit sink.
function makeCallTool(props: AuthProps, redactPatterns?: string, redactSkip?: string) {
  return async function callTool(
    fn: () => Promise<unknown>,
    toolName?: string,
    params?: Record<string, unknown>
  ): Promise<{ content: Array<{ type: "text"; text: string }> }> {
    const start = Date.now();
    const toolParams = redactParamsForLog(params || {});
    try {
      const result = await fn();
      const { data, redactedFields } = redactFields(result, redactPatterns, redactSkip);

      if (redactedFields.length > 0) {
        logRedaction(toolName || "unknown", props.acumaticaUsername, redactedFields);
      }
      console.log(
        JSON.stringify({
          level: "info",
          type: "tool_invocation",
          timestamp: new Date().toISOString(),
          tool: toolName || "unknown",
          acumaticaUsername: props.acumaticaUsername,
          params: toolParams,
          status: "success",
          durationMs: Date.now() - start,
        })
      );

      const content: Array<{ type: "text"; text: string }> = [
        { type: "text", text: JSON.stringify(data, null, 2) },
      ];
      if (redactedFields.length > 0) {
        content.push({
          type: "text",
          text: `[Note: ${redactedFields.length} sensitive field(s) were automatically redacted. Verify critical data directly in Acumatica.]`,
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

      logError(toolName || "unknown", error);
      console.log(
        JSON.stringify({
          level: "error",
          type: "tool_invocation",
          timestamp: new Date().toISOString(),
          tool: toolName || "unknown",
          acumaticaUsername: props.acumaticaUsername,
          params: toolParams,
          status: "error",
          durationMs: Date.now() - start,
          error: message,
        })
      );

      // PHASE 5: on ReauthRequiredError, invalidate the session so the client
      // silently re-runs OAuth (the Cloudflare grant-revoke equivalent).
      return { content: [{ type: "text", text: `Error: ${message}` }] };
    }
  };
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      level: "fatal",
      type: "server_boot_failed",
      error: err instanceof Error ? err.message : String(err),
      timestamp: new Date().toISOString(),
    })
  );
  process.exit(1);
});
