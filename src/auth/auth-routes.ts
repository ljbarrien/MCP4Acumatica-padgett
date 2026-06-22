// Copyright 2026 Hall Boys, Inc.
// SPDX-License-Identifier: Apache-2.0
//
// Express routes for the Acumatica-specific OAuth callback + consent.
// Port of acumatica-auth-handler.ts (Cloudflare/Hono) to Express.
//
// GET  /callback — Acumatica redirects here after login
// GET  /consent  — show minimal consent page
// POST /consent  — complete MCP token issuance

import express from "express";
import type { NodeTokenProvider } from "../platform/node-token-provider";
import type { StoredToken } from "../types/acumatica";
import { AcumaticaOAuthProvider } from "./oauth-provider";
import { encryptString, parseCookies } from "../lib/crypto";
import { logAuthEvent } from "../lib/logger";
import { USER_TOKEN_TTL_SECONDS } from "../auth/acumatica-oauth";
import { interpretTokenError } from "../lib/preflight";

const OAUTH_STATE_COOKIE = "acu_oauth_state";
const CONSENT_TTL_SECONDS = 300; // 5 minutes

export interface AuthRoutesConfig {
  acumaticaUrl: string;
  acumaticaTenant: string;
  acumaticaClientId: string;
  acumaticaClientSecret: string;
  acumaticaEndpointVersion: string;
  cookieEncryptionKey: string;
  publicBaseUrl: string;
  mcpRole?: string;
}

/** Pending consent: the full authorize request + Acumatica token response. */
interface PendingConsent {
  authorizeReq: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    scopes: string[];
    clientState?: string;
  };
  acumaticaUsername: string;
  acumaticaDisplayName: string;
  acumaticaTokens: {
    access_token: string;
    refresh_token: string; // plaintext — encrypted before writing to user_token:
    expires_in: number;
  };
}

export function createAuthRouter(
  provider: AcumaticaOAuthProvider,
  tokenProvider: NodeTokenProvider,
  store: { get(key: string): Promise<string | null>; put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>; delete(key: string): Promise<void> },
  config: AuthRoutesConfig
): express.Router {
  const router = express.Router();

  // ── GET /callback — Acumatica redirects here after login ─────────────────

  router.get("/callback", async (req, res) => {
    const { code, state, error, error_description } = req.query as Record<string, string>;

    if (error) {
      res.status(400).send(
        `Acumatica error: ${error}${error_description ? ` — ${error_description}` : ""}`
      );
      return;
    }

    if (!code || !state) {
      res.status(400).send("Missing code or state in callback.");
      return;
    }

    // Verify the state cookie set at /authorize (login-CSRF protection).
    const cookies = parseCookies(req.headers.cookie);
    const cookieState = cookies[OAUTH_STATE_COOKIE];
    if (!cookieState || cookieState !== state) {
      logAuthEvent("callback_state_mismatch", "unknown", { hasCookie: Boolean(cookieState) });
      // Burn the KV record — state is single-use even on mismatch.
      await store.delete(`acumatica_state:${state}`).catch(() => {});
      res.status(400).send("OAuth state mismatch. Please close this tab and try connecting again.");
      return;
    }

    // Load and consume the authorize params.
    const authorizeReq = await provider.getAndDeleteAcumaticaState(state);
    if (!authorizeReq) {
      res.status(400).send("Invalid or expired state. Please try connecting again.");
      return;
    }

    // Clear the state cookie — it has served its purpose.
    const isHttps = config.publicBaseUrl.startsWith("https://");
    const securePart = isHttps ? "; Secure" : "";
    res.setHeader(
      "Set-Cookie",
      `${OAUTH_STATE_COOKIE}=; HttpOnly${securePart}; SameSite=Lax; Path=/; Max-Age=0`
    );

    // Exchange the Acumatica code for tokens.
    const tokenResp = await fetch(`${config.acumaticaUrl}/identity/connect/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: config.acumaticaClientId,
        client_secret: config.acumaticaClientSecret,
        redirect_uri: `${config.publicBaseUrl}/callback`,
      }),
    });

    if (!tokenResp.ok) {
      let errorCode: string | undefined;
      try {
        const body = (await tokenResp.json()) as { error?: string };
        errorCode = body.error;
      } catch {
        // non-JSON body — leave errorCode undefined
      }
      console.error(
        `Acumatica token exchange failed: HTTP ${tokenResp.status}${errorCode ? ` (${errorCode})` : ""}`
      );
      logAuthEvent("login_denied", "unknown", {
        reason: "token_exchange_failed",
        status: tokenResp.status,
        errorCode,
      });
      const info = interpretTokenError(tokenResp.status, errorCode);
      res.status(502).send(`${info.title}: ${info.detail}`);
      return;
    }

    const acumaticaTokens = (await tokenResp.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };

    // Resolve the Acumatica user identity via OIDC, then auth contract fallback.
    let acumaticaUsername = `user_${state}`;
    let acumaticaDisplayName = "Unknown User";

    try {
      const oidcResp = await fetch(`${config.acumaticaUrl}/identity/connect/userinfo`, {
        headers: { Authorization: `Bearer ${acumaticaTokens.access_token}`, Accept: "application/json" },
      });
      if (oidcResp.ok) {
        const oidc = (await oidcResp.json()) as { sub?: string; name?: string; preferred_username?: string };
        acumaticaUsername = oidc.preferred_username || oidc.sub || acumaticaUsername;
        acumaticaDisplayName = oidc.name || acumaticaUsername;
        console.log("User info (OIDC): resolved username");
      } else {
        console.log(`User info (OIDC): HTTP ${oidcResp.status}, trying auth contract...`);
        const authResp = await fetch(
          `${config.acumaticaUrl}/entity/auth/${config.acumaticaEndpointVersion}/UserSecurityInfo`,
          { headers: { Authorization: `Bearer ${acumaticaTokens.access_token}`, Accept: "application/json" } }
        );
        if (authResp.ok) {
          const info = (await authResp.json()) as { Username?: { value: string }; DisplayName?: { value: string } };
          acumaticaUsername = info.Username?.value || acumaticaUsername;
          acumaticaDisplayName = info.DisplayName?.value || acumaticaUsername;
          console.log("User info (auth): resolved username");
        } else {
          console.error(`User info (auth): HTTP ${authResp.status}`);
        }
      }
    } catch (e) {
      console.error("Failed to fetch Acumatica user info:", e instanceof Error ? e.message : e);
      // acumaticaUsername stays as the full UUID-based fallback
    }

    // Role gate: check MCPAccess canary GI via OData.
    const requiredRole = config.mcpRole || "MCP Access";
    const roleResult = await checkUserRole(
      config.acumaticaUrl,
      config.acumaticaTenant,
      acumaticaTokens.access_token,
      acumaticaUsername,
      requiredRole
    );

    if (roleResult.kind === "denied") {
      logAuthEvent("login_denied", acumaticaUsername, { reason: "missing_role", requiredRole });
      res.status(403).setHeader("Content-Type", "text/html; charset=utf-8").send(
        renderAccessDeniedPage(acumaticaDisplayName, requiredRole)
      );
      return;
    }

    if (roleResult.kind === "misconfigured") {
      logAuthEvent("login_denied", acumaticaUsername, {
        reason: "role_check_misconfigured",
        requiredRole,
        status: roleResult.status,
        detail: roleResult.reason,
      });
      res.status(503).setHeader("Content-Type", "text/html; charset=utf-8").send(
        renderRoleCheckErrorPage(requiredRole, roleResult.reason)
      );
      return;
    }

    // Store pending consent and redirect the browser to /consent.
    const consentId = crypto.randomUUID();
    const pending: PendingConsent = {
      authorizeReq,
      acumaticaUsername,
      acumaticaDisplayName,
      acumaticaTokens,
    };
    await store.put(`consent:${consentId}`, JSON.stringify(pending), {
      expirationTtl: CONSENT_TTL_SECONDS,
    });

    res.redirect(`/consent?id=${consentId}`);
  });

  // ── GET /consent — show the consent page ─────────────────────────────────

  router.get("/consent", async (req, res) => {
    const consentId = req.query.id as string | undefined;
    if (!consentId) {
      res.status(400).send("Missing consent ID.");
      return;
    }

    const raw = await store.get(`consent:${consentId}`);
    if (!raw) {
      res.status(400).send("Consent request expired. Please try connecting again.");
      return;
    }

    const pending: PendingConsent = JSON.parse(raw);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(renderConsentPage(consentId, pending.acumaticaDisplayName));
  });

  // ── POST /consent — complete the MCP OAuth flow ───────────────────────────

  router.post("/consent", express.urlencoded({ extended: false }), async (req, res) => {
    const consentId = req.body?.consent_id as string | undefined;
    if (!consentId) {
      res.status(400).send("Missing consent ID.");
      return;
    }

    const raw = await store.get(`consent:${consentId}`);
    if (!raw) {
      res.status(400).send("Consent request expired. Please try connecting again.");
      return;
    }

    const pending: PendingConsent = JSON.parse(raw);
    await store.delete(`consent:${consentId}`);

    // Encrypt the Acumatica refresh token at rest.
    const encryptedRefresh = await encryptString(
      pending.acumaticaTokens.refresh_token,
      config.cookieEncryptionKey
    );

    // Write the per-user Acumatica token to the SQL KV store.
    const storedToken: StoredToken = {
      access_token: pending.acumaticaTokens.access_token,
      refresh_token: encryptedRefresh,
      expires_at: Date.now() + pending.acumaticaTokens.expires_in * 1000, // milliseconds
    };
    await store.put(`user_token:${pending.acumaticaUsername}`, JSON.stringify(storedToken), {
      expirationTtl: USER_TOKEN_TTL_SECONDS,
    });

    // Seed the in-process NodeTokenProvider so there's no stale-token window.
    try {
      await tokenProvider.setToken(pending.acumaticaUsername, storedToken);
    } catch (e) {
      console.warn("tokenProvider.setToken failed (will read from KV):", e instanceof Error ? e.message : e);
    }

    logAuthEvent("consent_accepted", pending.acumaticaUsername);

    // Mint the MCP auth code and redirect back to Claude.
    const result = await provider.completeConsent({
      clientId: pending.authorizeReq.clientId,
      redirectUri: pending.authorizeReq.redirectUri,
      codeChallenge: pending.authorizeReq.codeChallenge,
      acumaticaUsername: pending.acumaticaUsername,
      acumaticaDisplayName: pending.acumaticaDisplayName,
      scopes: pending.authorizeReq.scopes,
      clientState: pending.authorizeReq.clientState,
    });

    logAuthEvent("login_success", pending.acumaticaUsername);

    const redirectUrl = new URL(result.redirectUri);
    redirectUrl.searchParams.set("code", result.code);
    if (result.clientState) redirectUrl.searchParams.set("state", result.clientState);

    res.redirect(redirectUrl.toString());
  });

  return router;
}

// ── Role check ───────────────────────────────────────────────────────────────

type RoleCheckResult =
  | { kind: "granted" }
  | { kind: "denied" }
  | { kind: "misconfigured"; reason: string; status?: number };

/**
 * Check whether the authenticated user has the required MCP role by
 * querying the canary GI (`MCPAccess`) via OData. Returns a discriminated
 * result so the caller can render a meaningful error:
 *
 *   - 200 → `granted` (user has the role)
 *   - 403 → `denied` (user is missing the role)
 *   - 404 → `misconfigured` (canary GI is missing or not exposed via OData)
 *   - 5xx / network errors → `misconfigured` (Acumatica or tenant misconfig)
 *
 * Ported verbatim from acumatica-auth-handler.ts (Cloudflare path).
 */
async function checkUserRole(
  acumaticaUrl: string,
  tenant: string,
  accessToken: string,
  username: string,
  _requiredRole: string
): Promise<RoleCheckResult> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };

  const giName = "MCPAccess";
  const giUrl = `${acumaticaUrl}/t/${tenant}/api/odata/gi/${giName}?$top=1`;
  console.log(`Role check (canary GI): querying ${giUrl} for user ${username}`);

  let resp: Response;
  try {
    resp = await fetch(giUrl, { headers });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`Role check (canary GI): network failure: ${msg}`);
    return { kind: "misconfigured", reason: `Unable to reach Acumatica: ${msg}` };
  }

  console.log(`Role check (canary GI): HTTP ${resp.status}`);

  if (resp.ok) return { kind: "granted" };
  if (resp.status === 403) return { kind: "denied" };
  if (resp.status === 404) {
    return {
      kind: "misconfigured",
      status: 404,
      reason: `Canary Generic Inquiry '${giName}' is missing or not exposed via OData on tenant '${tenant}'. Create it (SM208000) and assign it to the required role.`,
    };
  }
  // 401 here would mean the just-minted access token is already rejected —
  // treat as misconfig so the user gets a useful message rather than "denied".
  return {
    kind: "misconfigured",
    status: resp.status,
    reason: `Acumatica returned HTTP ${resp.status} when checking role. Verify ACUMATICA_TENANT, the '${giName}' GI is exposed via OData, and the instance is reachable.`,
  };
}

// ── HTML rendering ────────────────────────────────────────────────────────────

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderAccessDeniedPage(displayName: string, roleName: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Access Denied — Acumatica MCP</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 600px; margin: 80px auto; padding: 0 20px; color: #333; }
    .card { background: #fff; border: 1px solid #e0e0e0; border-radius: 8px; padding: 32px; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
    h1 { color: #c0392b; font-size: 1.5rem; margin-top: 0; }
    .role-name { background: #f5f5f5; padding: 2px 8px; border-radius: 4px; font-family: monospace; }
    .action { margin-top: 24px; padding: 16px; background: #f8f9fa; border-radius: 6px; }
    .action h3 { margin-top: 0; font-size: 0.9rem; text-transform: uppercase; color: #666; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Access Denied</h1>
    <p>Hello, <strong>${escapeHtml(displayName)}</strong>. Your Acumatica account does not have the <span class="role-name">${escapeHtml(roleName)}</span> role required to use this AI assistant.</p>
    <div class="action">
      <h3>What to do</h3>
      <p>Ask your Acumatica administrator to assign the <span class="role-name">${escapeHtml(roleName)}</span> role to your user account, then try connecting again.</p>
    </div>
  </div>
</body>
</html>`;
}

function renderRoleCheckErrorPage(roleName: string, detail: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Configuration Error — Acumatica MCP</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 600px; margin: 80px auto; padding: 0 20px; color: #333; }
    .card { background: #fff; border: 1px solid #e0e0e0; border-radius: 8px; padding: 32px; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
    h1 { color: #b45309; font-size: 1.5rem; margin-top: 0; }
    .role-name { background: #f5f5f5; padding: 2px 8px; border-radius: 4px; font-family: monospace; }
    .detail { margin-top: 20px; padding: 16px; background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; font-family: "SF Mono", Menlo, monospace; font-size: 0.85rem; white-space: pre-wrap; }
    .action { margin-top: 24px; padding: 16px; background: #f8f9fa; border-radius: 6px; }
    .action h3 { margin-top: 0; font-size: 0.9rem; text-transform: uppercase; color: #666; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Configuration Error</h1>
    <p>The AI assistant cannot verify your access to the <span class="role-name">${escapeHtml(roleName)}</span> role because Acumatica did not respond as expected.</p>
    <div class="detail">${escapeHtml(detail)}</div>
    <div class="action">
      <h3>What to do</h3>
      <p>This is a server-side configuration problem, not a permissions issue with your account. Ask your Acumatica administrator to check the MCP instance configuration — specifically the tenant name, the canary Generic Inquiry, and OData exposure.</p>
    </div>
  </div>
</body>
</html>`;
}

// Minimal consent page — full content is in Phase 5 Step 3.
function renderConsentPage(consentId: string, displayName: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Allow Access — MCP4Acumatica</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 480px; margin: 80px auto; padding: 0 24px; }
    h1 { font-size: 1.25rem; margin-bottom: 0.5rem; }
    p { color: #555; margin-bottom: 1.5rem; }
    button { padding: 10px 24px; background: #2563eb; color: #fff; border: none; border-radius: 6px; font-size: 1rem; cursor: pointer; }
    button:hover { background: #1d4ed8; }
  </style>
</head>
<body>
  <h1>Allow AI Assistant Access</h1>
  <p>Signed in as <strong>${escapeHtml(displayName)}</strong>.</p>
  <p>The AI assistant will be able to read Acumatica data on your behalf using your role-based permissions.</p>
  <form method="POST" action="/consent">
    <input type="hidden" name="consent_id" value="${escapeHtml(consentId)}">
    <button type="submit">Allow Access</button>
  </form>
</body>
</html>`;
}
