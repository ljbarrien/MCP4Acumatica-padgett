# MCP4Acumatica — Pre-Install Security Audit

**Target:** `C:\Dev\MCP4Acumatica-padgett` (fork of `hallboys/MCP4Acumatica`), version `0.32.0`
**Reviewer:** Claude Code (Opus 4.8), at Leandro Barrientos' request
**Date:** 2026-06-04
**Scope:** Full read of `src/` (all 23 files), `package.json`, `package-lock.json`, `install.sh`, `setup.sh`, `wrangler.jsonc`, `.dev.vars.example`, `.gitignore`, `audit-npm-findings.txt`, plus the Padgett deployment docs for context.
**Method:** Every source file was read in full (not sampled). Cross-cut greps were run for network calls, dynamic execution, obfuscation/base64 blobs, credential references, every `console.*`, and supply-chain provenance. Default posture: skeptical — nothing is called "normal" without a stated reason.

---

## Bottom line

**No malicious code, no unexpected outbound destinations, no credential exfiltration, no dynamic code execution, and no obfuscation were found.** The codebase is unusually security-conscious: encrypted refresh tokens, constant-time comparisons, CSRF protection, login throttling, an anti-SSRF runtime flag, a real (centrally-enforced) redaction layer, a role gate, and explicit code comments showing the authors deliberately avoided logging secrets.

Against the project's own "when to walk away" criteria (`docs-padgett/SECURITY_REVIEW_PROMPT.md`), **zero are triggered.** This code passes the security review.

**However, the single most important finding is not a vulnerability — it is an architecture mismatch (Finding A below).** The code you reviewed is a **Cloudflare Worker**. The Padgett deployment plan (`docs-padgett/DEPLOYMENT_PLAN.md`) intends to run a **local Node.js/Express/SQLite server behind Windows Firewall** — and that code **does not exist in this repository.** Concern #9's framing ("single-user localhost behind Windows Firewall") does not describe how this code runs out of the box. Read Finding A before installing.

### Findings summary

| # | Finding | Severity | Concern |
|---|---------|----------|---------|
| A | Deployment-model mismatch: reviewed code is a Cloudflare Worker; the planned Node/localhost adapter is not shipped (must be hand-written) | **High (process, not code)** | 1, 5, 6, 9 |
| B | Per-HTTP-call audit log records **raw** tool params; only the MCP-level log redacts them | Low | 2, 5, 6 |
| C | Redaction is **name-based** for bank/salary (only SSN + card have value-shape matching) — innocuously-named fields can slip through | Low / informational | 5 |
| D | `install.sh` clones **upstream** `hallboys/MCP4Acumatica`, not your audited fork, and is delivered via `curl … hallboys.com \| bash` | Informational | 1, 7 |
| E | 16 npm-audit findings — almost all dev-only or unused code paths; 2 "high" are not attacker-reachable here | Low (in context) | 9 |
| F | Pre-1.0 direct deps (`agents@0.0.98`, `@cloudflare/workers-oauth-provider@0.3.2`); `agents` bundles the entire Vercel AI SDK (source of most transitive CVEs) but only `agents/mcp` is used | Informational | 8 |
| G | CSP allows `script-src 'unsafe-inline'` | Minor / defense-in-depth | — |

Nothing here meets your walk-away bar. A, B, C are worth acting on; D, E, F, G are worth knowing.

---

## Finding A — Deployment-model mismatch (read this first)

**This is the highest-value finding and it is about process, not malware.**

The reviewed repository contains **only the Cloudflare Workers implementation**:

- The sole entry point is `src/index.ts:526` → `export default new OAuthProvider(oauthProviderOptions)` — a Cloudflare Worker, wrapped in a Durable Object (`AcumaticaMcpServer extends McpAgent`).
- The only storage adapter present is `src/platform/cloudflare-kv-store.ts` (wraps a Cloudflare `KVNamespace`).
- `package.json:5-9` defines **only** `dev` (`wrangler dev`), `deploy` (`wrangler deploy`), and `typecheck`. There is **no `build` script.**
- `wrangler.jsonc` wires Durable Objects, R2, KV, and `workers_dev: true` / `preview_urls: true` — i.e. a **public** `*.workers.dev` deployment.

Your `docs-padgett/DEPLOYMENT_PLAN.md` instead assumes a **Node.js + Express + SQLite localhost** model:

- Phase 1.4: *"use the Node.js + Express path (not the Cloudflare Worker entry point). Find the file (likely `src/server.ts` or `src/node-entry.ts`)."* — **No such file exists.** A grep for `createServer`, `app.listen`, `process.stdin`, `StreamableHTTPServerTransport` returns nothing in `src/`.
- Phase 1.3 / 3.6: `npm run build` and `node dist/server.js`. — **No `build` script, no `dist/server.js`.** `npm run dev` runs `wrangler dev` (the miniflare Workers emulator on localhost:8787), not an Express server on :3000.
- Phase 3.6 Claude Desktop config uses `command: node … server.js` (stdio). — This server speaks **Streamable HTTP at `/mcp`**, not stdio; that config cannot launch it.

`docs/self-hosting-guide.md` confirms it: the Node/Express/SQLite path is presented as **copy-this-yourself documentation**, not shipped code. It says *"New entry point using @modelcontextprotocol/sdk Server"* and *"Your own IKeyValueStore implementation"* — and `@modelcontextprotocol/sdk`, `express`, and `better-sqlite3` **are not in `package.json` dependencies.**

**Why this matters for security (not just setup):**

1. **The redaction + audit-log guarantees you care about (concerns #5 and #6) live in the Cloudflare `callTool()` wrapper in `src/index.ts:385-498`.** The self-hosting guide's example `callTool` (`docs/self-hosting-guide.md:383-396`) **drops the audit logging entirely and omits `redactParamsForLog`** — it keeps only `redactFields` on the output. If you build the Node adapter by copying the guide, you would be running *new, unaudited code* that is **weaker** than what this report validated. Anything you hand-write is outside the scope of this audit.

2. **The Windows Firewall containment model assumes a local `node.exe` whose egress you can pin to Acumatica.** That model is sound *if* you run something locally. Running `wrangler dev` (miniflare) does run locally and the firewall model still applies to that process — but it pulls in the full `wrangler/miniflare/workerd/ws` toolchain (Finding E). Running `wrangler deploy` puts the server on **Cloudflare's public edge**, where Windows Firewall protects nothing and the only gates are the OAuth layer + Acumatica role + `ADMIN_SECRET`.

**Recommendation:** Decide the deployment target *before* installing, and re-scope accordingly:
- If **Cloudflare Worker** (what the code is): the audit below applies directly; treat it as a public internet-facing service, not a firewalled localhost one.
- If **local Node self-host** (what the plan says): you must write the adapter + entry point + auth yourself, then **submit that new code for its own review** — and make sure your `callTool` preserves the param-redaction and audit logging from `src/index.ts`, which the guide's snippet omits.

---

## 1. Outbound network calls

**Every programmatic `fetch()` in the codebase targets a URL derived from the configured `ACUMATICA_URL` (or `acumaticaUrl` input). No third-party destinations exist. Assessment: SAFE.**

Complete inventory:

| File:line | Target | Assessment |
|-----------|--------|------------|
| `src/auth/acumatica-oauth.ts:95` | `${env.ACUMATICA_URL}/identity/connect/token` (token refresh) | SAFE — Acumatica |
| `src/auth/acumatica-auth-handler.ts:161` | `${ACUMATICA_URL}/identity/connect/token` (code→token) | SAFE — Acumatica |
| `src/auth/acumatica-auth-handler.ts:219` | `${ACUMATICA_URL}/identity/connect/userinfo` (OIDC) | SAFE — Acumatica |
| `src/auth/acumatica-auth-handler.ts:243` | `${ACUMATICA_URL}/entity/auth/.../UserSecurityInfo` | SAFE — Acumatica |
| `src/auth/acumatica-auth-handler.ts:482` | `${acumaticaUrl}/t/{tenant}/api/odata/gi/MCPAccess` (role gate) | SAFE — Acumatica |
| `src/lib/acumatica-client.ts:199` | `this.baseUrl = ${ACUMATICA_URL}/entity/Default/...` or odata path | SAFE — Acumatica |
| `src/lib/preflight.ts:63` | only ever called with `${input.acumaticaUrl}`-derived URLs | SAFE — Acumatica |
| `src/admin/admin-handler.ts:591,601,612,734,867` | `fetch('/docs/admin/...')` | SAFE — **client-side JS, same-origin** (relative path), calls the worker itself |
| `src/docs/docs-handler.ts:237` | `<a href="https://github.com/hallboys/MCP4Acumatica">` | SAFE — static hyperlink in HTML, **not a programmatic call** |

**Host cannot be overridden by tool input.** URL construction is either `new URL(base)` + `searchParams.set(...)` (`acumatica-client.ts:28-34`, `buildQueryUrl`) or string concatenation where the host segment is always the `ACUMATICA_URL` prefix (`acumatica-client.ts:55,120,162`, `buildUrl:194-196`). Because the authority is fixed at the front of the string, an attacker-supplied `path` (e.g. `@evil.com/x`) lands in the URL *path*, not the host. Entity names are additionally validated: no `/` allowed, length-capped, and denylisted (`entity-list.ts:44-77`). Query *values* go through `searchParams.set`, which percent-encodes them.

**Defense in depth:** `wrangler.jsonc:23-26` sets `compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"]`. **`global_fetch_strictly_public` is an anti-SSRF control** — it blocks the Worker's `fetch()` from reaching Cloudflare-internal, loopback, or private RFC-1918 addresses, so even a hypothetical URL-injection bug could not pivot to internal services.

The two URLs your own `audit-urls.txt` flagged (`acumatica-auth-handler.ts:425` curl-comment, `docs-handler.ts:237` GitHub link) are both benign and accounted for above.

---

## 2. Credential handling

**OAuth tokens, `client_secret`, and `COOKIE_ENCRYPTION_KEY`/`ADMIN_SECRET` are never logged, never sent to any third party, and refresh tokens are encrypted at rest. Assessment: SAFE, with one low-severity logging gap (Finding B).**

**Where secrets flow:**

- `client_secret` appears **only** in POST bodies to Acumatica's `/identity/connect/token` (`acumatica-oauth.ts:101`, `acumatica-auth-handler.ts:170`, `preflight.ts:153`). Nowhere else.
- `access_token` is sent only as `Authorization: Bearer` to Acumatica (`acumatica-client.ts:202`, `acumatica-auth-handler.ts:221,245`). Stored in KV in plaintext **but** it is short-lived and the code documents this (`acumatica-auth-handler.ts:355-356`).
- `refresh_token` is **AES-256-GCM encrypted** before being written to KV (`acumatica-oauth.ts:137`, `acumatica-auth-handler.ts:360-363`), and decrypted only to send to Acumatica's token endpoint (`acumatica-oauth.ts:76`). Encryption uses `COOKIE_ENCRYPTION_KEY` via Web Crypto (`crypto.ts:91-117`).
- `COOKIE_ENCRYPTION_KEY` is used only as crypto key material (AES + HMAC). `ADMIN_SECRET` is only compared in constant time at login (`admin-handler.ts:463-470`) and presence-checked by preflight. Neither is ever logged or transmitted.

**Deliberate anti-leak engineering (notable):** Both token-exchange error handlers read **only the `error` field** of the response body, with explicit comments that IdentityServer error bodies can echo the submitted form *including `client_secret`*:
- `acumatica-oauth.ts:106-118` — *"Read ONLY the `error` field — IdentityServer error bodies can echo the submitted form, which includes client_secret."*
- `acumatica-auth-handler.ts:176-188` — *"Do NOT log or echo the full response body…"*
- The OIDC handler also avoids logging identity attributes: `acumatica-auth-handler.ts:232-238` logs `"resolved username"` **without** the value.

**Every `console.*` was enumerated (18 call sites).** None emit a token, secret, password, or key. They log HTTP status codes, error `.message` strings, Acumatica URLs, and structured audit entries with no secret fields (`logger.ts` `HttpCallEntry` has no token field).

**No secrets are committed.** Only `.dev.vars.example` (placeholders) exists on disk; `.gitignore:2` excludes `.dev.vars`. 41 tracked files, none secret-like. Secrets are injected via `wrangler secret put` (Cloudflare-encrypted), not stored in `wrangler.jsonc`.

---

## 3. Dynamic code execution

**None. Assessment: SAFE.**

A grep for `eval(`, `new Function(`, `Function(`, `vm.runInThisContext`, `child_process`, `.exec(`, `execSync`, `spawn`, and dynamic `import()/require()` across `src/` returns **one** match: `src/types/acumatica.ts:1088`:

```ts
store: import("../lib/kv-store").IKeyValueStore;
```

This is a **TypeScript type-only import** (a type annotation), erased at compile time. It executes nothing. There is no runtime dynamic code loading anywhere in the codebase.

---

## 4. Obfuscation

**None. The one `atob()` is a standard, legitimate base64 helper. Assessment: SAFE.**

The `atob()` you pre-flagged at `src/lib/crypto.ts:23` is the decode half of a documented base64 helper pair:

```ts
function b64encode(bytes: Uint8Array): string { return btoa(String.fromCharCode(...bytes)); }   // :19
function b64decode(s: string): Uint8Array { const bin = atob(s); /* … */ }                      // :22-27
```

It is used to (de)serialize the IV and ciphertext of the AES-256-GCM token encryption and the HMAC signature — i.e. it decodes the `v1:<iv_b64>:<ct_b64>` format produced by `encryptString` (`crypto.ts:99`). It decodes **the server's own ciphertext**, never a remote payload. This is ordinary cryptographic plumbing, not concealment.

**No hidden payloads.** A repo-wide grep for long base64-like blobs (`[A-Za-z0-9+/]{60,}={0,2}`) found **zero** matches outside `package-lock.json` (where they are dependency integrity hashes). No hex-encoded strings build URLs; no destination is assembled from concatenated fragments to hide it.

---

## 5. The redaction layer

**Located at `src/lib/redact.ts`. It is real, centrally enforced, and invoked before output — NOT a placebo. Assessment: WORKS, with documented blind spots (Finding C).**

**It genuinely redacts:**
- **Name-based** (`redact.ts:15-35`): a case-insensitive regex over field names matching `SSN`, `SocialSecurity`, `TaxID`, `BankAccount`, `RoutingNumber`, `IBAN`, `SWIFT`, `CreditCard`, `CardNumber`, `Password`, `Secret`, `Salary`, `PayRate`, `HourlyRate`, `AnnualRate`, `BirthDate`, `DOB`, etc. → replaced with `[REDACTED]` (`walkAndRedact:188-192`).
- **Value-shape** (`redact.ts:104-126`): every string leaf is scanned for **SSN** shape (`\b\d{3}[- ]?\d{2}[- ]?\d{4}\b`) and **credit cards** (13–19 digits **gated by a Luhn check**, `luhnValid:89-102`) → `[REDACTED_SSN]` / `[REDACTED_CARD]`. The Luhn gate is a thoughtful touch that avoids false-positives on GL codes / PO numbers.

**It is invoked before anything leaves the server.** Every one of the 44 tools routes through the single `callTool()` wrapper in `src/index.ts`, which:
- `index.ts:402-406` runs `redactFields(result, …)` on the tool output, and `index.ts:446` serializes the **redacted** `data` (not the raw `result`) into the MCP response. So the model never sees un-redacted output.
- `index.ts:396` runs `redactParamsForLog(params)` before logging tool params.

Because redaction lives in the shared wrapper, **no individual tool can bypass it.**

**Honest limitations (Finding C):**
- **Bank accounts and salary are name-based only** — there is no value-shape detector for them (they look like ordinary numbers/strings). A bank account or salary stored under an innocuously-named field (e.g. `Notes`, a custom field) **would not be redacted.** Your plan's `REDACT_PATTERNS=ssn,bank_account,salary` only adds *field-name* patterns; it does not add value-shape detection.
- The SSN regex requires word boundaries, so a 9-digit SSN embedded inside a longer digit run (e.g. a 10-digit ID) is not matched — conservative by design, but a gap.
- This is **defense-in-depth, not a guarantee.** The consent page (`acumatica-auth-handler.ts:647`) tells users sensitive fields are "automatically redacted"; that claim is true for the documented patterns but should not be read as "all PII is guaranteed scrubbed."

---

## 6. Audit log

**Located in `src/lib/logger.ts` + the buffering logic in `src/index.ts`. It writes locally (Cloudflare Worker logs) and to the operator's own R2 bucket. It is NOT transmitted to any third party. Assessment: SAFE, with the param caveat in Finding B.**

- `logger.ts:20-71` — `logHttpCall`, `logError`, `logAuthEvent`, `logRedaction` all emit via `console.log/error(JSON.stringify(...))`. In Cloudflare Workers, that goes to **your** Workers Logs / Logpush — your account, not a vendor.
- `logger.ts:82-108` — `writeLogsToR2` writes NDJSON to `env.mcp4acumatica_logs`, an **R2 bucket in your Cloudflare account** (`wrangler.jsonc:119-125`). `index.ts:294-347` buffers entries and flushes to that bucket on a threshold/alarm.
- The admin Logs viewer (`admin-handler.ts:1051-1148`) reads those R2 objects back; it does not forward them anywhere.
- **No third-party logging/telemetry SDK** (no Datadog, Sentry, Logtail, Axiom, etc.) exists anywhere in the dependency tree or code.

**Finding B (Low):** The two log paths are inconsistent about param redaction:
- `index.ts:435` logs the MCP-level `tool_invocation` with **redacted** `toolParams` — good.
- `acumatica-client.ts:85-93` (`logHttpCall`) logs the per-HTTP-call entry with the **raw** `params` object, **not** run through `redactValuePatterns`. So if the model issues a filter like `substringof('123-45-6789', Notes)`, that SSN-shaped needle lands **unredacted** in the `acumatica_http_call` audit entries.
- Impact is bounded: these logs are local/operator-owned (not third-party), and the *output* to the model is still redacted. But it contradicts the stated intent at `redact.ts:133-140` ("scrub tool-call parameter records before they land in the audit log"). **Recommendation:** apply `redactParamsForLog` to `params` inside `AcumaticaClient.get/getOData` before calling `logHttpCall`, or have `logHttpCall` redact internally.

---

## 7. Install scripts

**`package.json` has NO `preinstall`/`postinstall` hooks. `install.sh` and `setup.sh` are clean. Assessment: SAFE, with a provenance note (Finding D).**

- **`package.json:5-9`** — scripts are only `dev`, `deploy`, `typecheck`. **No install lifecycle hooks.** Nothing in this package runs automatically on `npm install` (the only install-time code execution comes from *dependencies'* native build scripts — see Finding E / concern #8).
- **`setup.sh`** — `set -euo pipefail`; validates inputs with `reject_unsafe` (rejects quotes/backslashes/whitespace before any JSON substitution, `:139-148`); requires `ACUMATICA_URL` to be `http(s)://` (`:152-155`); generates `COOKIE_ENCRYPTION_KEY` via `openssl rand -hex 32` (`:175`); pipes secrets to `wrangler secret put` **via stdin so they never hit shell history or `ps`** (`:271-276`). All network actions are `npx wrangler` (your Cloudflare account) or `curl` to **your own just-deployed worker** for preflight (`:309-315`). The inline `node -e` block (`:318-340`) only parses your worker's preflight JSON — it does **not** eval remote content. No external script is downloaded or executed.
- **`install.sh`** — `set -euo pipefail`; checks for `git/node/npm/bash`; clones, runs `npm install`, then `exec ./setup.sh`. No hidden behavior.

**Finding D (Informational):**
- `install.sh:16` clones **`https://github.com/hallboys/MCP4Acumatica.git`** — the **upstream**, not your audited fork. And `install.sh:8` documents the `curl -fsSL https://mcp4acumatica.hallboys.com/install.sh | bash` pattern. **If you install via curl|bash you are trusting (a) whatever that domain serves at run time and (b) upstream `main` — not the code in this report.** Your own `SECURITY_REVIEW_PROMPT.md:121` already says not to curl-to-bash without reading the script first; good instinct. Since you have an audited local fork, **install from the fork directly** (`npm install` in `C:\Dev\MCP4Acumatica-padgett`) and skip `install.sh` entirely.

---

## 8. Unusual dependencies

**Direct deps are few and reputable. Two are pre-1.0 (Finding F). All resolve from `registry.npmjs.org` with integrity hashes. Install hooks belong to four well-known dev-only packages. Assessment: SAFE with notes.**

**Direct dependencies (`package.json:10-20`):**

| Package | Version | Notes |
|---------|---------|-------|
| `@cloudflare/workers-oauth-provider` | ^0.3.2 | Official Cloudflare. **Pre-1.0** — young/fast-moving, but first-party. |
| `@cloudflare/workers-types` | ^4.x | Official Cloudflare types (dev-time). |
| `agents` | ^0.0.98 | Official Cloudflare Agents SDK. **Pre-1.0 (0.0.x).** **Bundles the entire Vercel `ai` SDK** → source of most transitive CVEs in concern #9, yet only `agents/mcp` (`McpAgent`) is used (`index.ts:5`). |
| `hono` | ^4.12.9 | Widely used web framework. Used only for basic routing + manual `Response` building. |
| `marked` | ^18.0.0 | Widely used markdown parser. **Only ever fed build-time-static docs** (see concern #9). |
| `typescript`, `wrangler` (dev) | — | Standard toolchain. `wrangler` pulls the large `miniflare/workerd/ws/esbuild` tree. |

- **No typosquats, no obscure single-maintainer runtime packages, no git/tarball/alternate-registry sources.** A grep of `package-lock.json` for any `resolved` URL **not** on `registry.npmjs.org` returned **zero** matches.
- **Packages with `hasInstallScript: true`:** `esbuild`, `fsevents`, `sharp`, `workerd` — **all marked `"dev": true`.** They run native-binary build steps on *your machine* during `npm install` but **never ship to the deployed Worker**. All four are ubiquitous, official packages (esbuild = bundler; fsevents = macOS file-watch; sharp = libvips imaging; workerd = Cloudflare's runtime). This is standard npm tooling behavior, not a package-specific red flag — but be aware `npm install` *will* execute these four scripts.
- **Caveat (Finding F):** the two pre-1.0 Cloudflare packages move fast and may ship breaking changes between minor versions; pin them and review on upgrade. The `agents → ai → @ai-sdk/*` chain pulls a lot of code you don't use; if you self-host with the MCP SDK directly (per the guide), you can drop `agents` entirely and shed that whole subtree.

> Note: your `DEPLOYMENT_PLAN.md` rightly says `npm install` pulls "200+ dependencies." The *direct* set is small and clean; the size comes almost entirely from `wrangler` (dev) and `agents` (which embeds the Vercel AI SDK). Socket.dev (Phase 0.4 of your plan) is a good complementary check for the transitive tree.

---

## 9. Dependency vulnerabilities (`audit-npm-findings.txt`)

**16 findings (3 low, 11 moderate, 2 high). In context, the overwhelming majority are dev-only or sit in code paths this server never executes. Both "high" findings are not attacker-reachable here. Assessment: LOW real risk; fixable with the non-breaking `npm audit fix`.**

> **Important context first:** the audit framed this as "single-user localhost behind Windows Firewall." Per Finding A, the *code* is a Cloudflare Worker. Whichever way you deploy, the **dev/build-only** dependencies below never run in the served runtime — they execute on your laptop during `wrangler dev`/`deploy`, not in production.

Per-finding triage:

| Package | Sev | Where it comes from | Reachable in this app? |
|---------|-----|---------------------|------------------------|
| `marked` 18.0.0–18.0.1 (OOM DoS via recursion) | **high** | direct runtime dep | **No (not attacker-triggerable).** `docs-handler.ts:10-15,278,292` feeds `marked` **only build-time-static bundled docs** (README/`docs/*.md`), never user input. Patch anyway. |
| `fast-uri` ≤3.1.1 (path traversal / host confusion) | **high** | transitive (build tooling) | **No.** This server parses URLs with the native `new URL()`, not `fast-uri`. It's in the dev/build tree. |
| `hono` ≤4.12.20 (≈15 advisories) | moderate | direct runtime dep | **Mostly no.** The vulnerable features — `hono/jsx` SSR, `serveStatic`, `toSSG`, JWT middleware, cache middleware, `ipRestriction`, `getCookie/setCookie` helpers, `bodyLimit` — are **not used.** This code uses Hono for plain routing + manual `Response`/HTML strings + its **own** cookie parser (`crypto.ts:121`). Patch anyway (non-breaking). |
| `ws` 8.x (memory disclosure) → `miniflare` → `wrangler` | moderate | **dev only** | No — `wrangler`/`miniflare` are devDependencies; `ws` never ships to the Worker. |
| `@ai-sdk/*`, `ai`, `jsondiffpatch` (resource consumption / XSS in HtmlFormatter) | moderate | transitive via `agents` | **No.** These are the Vercel AI SDK's React/UI + provider-response paths; this server uses only `agents/mcp` and never invokes them. |
| `@hono/node-server` <1.19.13 (serveStatic bypass) | moderate | transitive | No — Node adapter / `serveStatic` not used on Workers. |
| `ip-address` → `express-rate-limit` (XSS in Address6) | moderate | transitive | No — Express stack not used. |
| `qs` 6.11–6.15 (stringify DoS) | moderate | transitive (tooling) | No — Workers use `URLSearchParams`. |

**Recommended fix strategy:**

1. **Run `npm audit fix` (NON-breaking) first.** This patches `marked`, `hono`, `fast-uri`, `qs`, `ws`, `ip-address`, `@hono/node-server` to fixed versions with no API changes — clearing **both "high" findings** and the bulk of the moderates. Then re-run `npm audit`.
2. **Do NOT run `npm audit fix --force`.** The report itself warns it would install `agents@0.14.1` — a major jump from `0.0.98` and an explicit **breaking change**. Since the `agents → ai → @ai-sdk → jsondiffpatch` code paths are never executed here, the breakage risk isn't worth it for a non-reachable vuln.
3. **Track the residual `agents`/AI-SDK chain** as "transitive, code path not invoked." Upgrade `agents` deliberately (and test the MCP server) when a stable line is available — or, if you self-host via `@modelcontextprotocol/sdk` per the guide, **drop `agents` entirely** and the whole subtree disappears.
4. **Enable Dependabot + Socket.dev** (already in your Phase 0.3/0.4) so new advisories surface continuously rather than at install time.

In a single-user deployment (localhost miniflare *or* a private Cloudflare Worker gated by OAuth + role + admin secret), the unpatched-but-unreachable findings present minimal real exposure. Patch the easy non-breaking set, accept-with-tracking the rest, and don't force the breaking upgrade.

---

## Positive security controls observed

Worth recording, because they raise confidence that the security posture is intentional rather than accidental:

- **Anti-SSRF runtime flag** `global_fetch_strictly_public` (`wrangler.jsonc:25`).
- **Refresh tokens encrypted at rest** with AES-256-GCM (`crypto.ts:91-117`, `acumatica-oauth.ts:137`).
- **Constant-time comparisons** for admin password (`admin-handler.ts:463-470`) and HMAC/CSRF tokens (`crypto.ts:40-47`, `admin-handler.ts:160-161`).
- **Admin console hardening:** KV-backed HMAC-signed sessions (HttpOnly/Secure/SameSite=Strict), double-submit CSRF (`admin-handler.ts:151-163`), per-IP login throttling with a timing floor (`admin-handler.ts:447-485`), explicit XSS-escaping of all log-derived values with a security comment (`admin-handler.ts:881-890`).
- **Role gate** via a canary GI before any data access (`acumatica-auth-handler.ts:464-507`); a consent interstitial warning users their data goes to an AI (`:634-660`).
- **Attack-surface minimization:** `DENY_ENTITIES` blocks `User`/`Role`/`UserSecurityInfo` enumeration with canonicalization to defeat bypass (`entity-list.ts:14-30,64-68`); nested `$expand` traversal is blocked (`entity-list.ts:73-77`); all string args are length-capped (`config.ts:102-111`).
- **OAuth state binding** via HttpOnly cookie + single-use KV record to prevent login-CSRF (`acumatica-auth-handler.ts:80-101,124-151`).
- **CSP** with `connect-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'` (`docs-handler.ts:256-274`) — even an XSS could not exfiltrate cross-origin (Finding G: `script-src 'unsafe-inline'` is the one soft spot, acknowledged in-code and mitigated by `connect-src`).
- **No secrets committed; clean supply-chain provenance** (all deps from `registry.npmjs.org` with integrity hashes).

---

## Prioritized recommendations

1. **Resolve the deployment model (Finding A) before `npm install`.** If self-hosting on Node per the plan, budget to *write* the adapter/entry point/auth, and have that new code reviewed — ensuring your `callTool` preserves param-redaction + audit logging that the guide's snippet drops. If deploying to Cloudflare, treat it as a public service (not firewalled).
2. **Patch dependencies with `npm audit fix` (non-breaking).** Do not `--force`.
3. **Close the log-redaction gap (Finding B):** redact `params` before `logHttpCall` in `acumatica-client.ts`.
4. **Understand the redaction blind spots (Finding C):** name-based only for bank/salary. If un-named-field PII is a real concern for CPS data, add value-shape patterns or rely on Acumatica-side field permissions for the read-only role.
5. **Install from your audited fork, not `install.sh`/curl-to-bash (Finding D).**
6. **Keep Dependabot + Socket.dev on (Finding F)** for the large transitive tree, especially the pre-1.0 Cloudflare packages.

---

## Appendix — files reviewed in full

`src/index.ts`, `src/admin/admin-handler.ts`, `src/auth/acumatica-auth-handler.ts`, `src/auth/acumatica-oauth.ts`, `src/docs/docs-handler.ts`, `src/docs/markdown.d.ts`, `src/lib/acumatica-client.ts`, `src/lib/config.ts`, `src/lib/crypto.ts`, `src/lib/kv-store.ts`, `src/lib/logger.ts`, `src/lib/metadata-cache.ts`, `src/lib/preflight.ts`, `src/lib/rate-limiter.ts`, `src/lib/redact.ts`, `src/platform/cloudflare-kv-store.ts`, `src/tools/clear-cache.ts`, `src/tools/entity-list.ts`, `src/tools/entity-schema.ts`, `src/tools/generic-inquiries.ts`, `src/tools/generic-inquiry-discovery.ts`, `src/tools/getter-registry.ts`, `src/types/acumatica.ts` (all 23), plus `package.json`, `package-lock.json` (greped), `install.sh`, `setup.sh`, `wrangler.jsonc`, `.dev.vars.example`, `.gitignore`, `audit-npm-findings.txt`, `audit-urls.txt`, and `docs/self-hosting-guide.md` + `docs-padgett/DEPLOYMENT_PLAN.md` + `docs-padgett/SECURITY_REVIEW_PROMPT.md` for context.

*This audit covers the code as committed at version 0.32.0. Any code you write for a self-hosted adapter, and any upstream changes pulled later, fall outside this review and should be re-audited.*
