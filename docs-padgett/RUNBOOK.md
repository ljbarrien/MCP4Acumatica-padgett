# MCP4Acumatica — Step-by-Step Runbook (v2 — post-audit)

**Purpose:** Hands-on, click-by-click instructions to execute the v2
deployment plan. Complements DEPLOYMENT_PLAN.md (the why) with the exact
what-to-do-next.

**Audience:** Leandro, working solo on his laptop. Phase 0 (security audit)
already complete — see AUDIT.md.

**Status note:** v1 of this runbook assumed a Node/Express/SQLite local
install. The audit revealed that path requires hand-writing the adapter from
the self-hosting guide, which would produce new unaudited code. v2 uses
`wrangler dev` instead — running the audited Cloudflare Worker locally on
your laptop via miniflare. Same security guarantees, much less work.

---

## How to use this document

Work top to bottom. Each section has:
- A **PREREQUISITES** block (what must be true before you start)
- Numbered **DO** steps (the actual work)
- A **VERIFY** step (how to confirm the section is done)
- **PROMPTS** in code blocks when you should paste them into Claude Code

If a VERIFY step fails, stop. Don't proceed until verification passes.

---

# Where you are right now (post-audit)

Already complete:
- ✅ Part A (prerequisites: Node 24 LTS, npm 11, git, Claude Desktop, Claude Code, Socket)
- ✅ Part B (Phase 0 security audit — AUDIT.md exists in the repo)
- ✅ Fork created, cloned, on `padgett` branch
- ✅ Docs in place at `C:\Dev\MCP4Acumatica-padgett\docs-padgett\`

The repo is at `C:\Dev\MCP4Acumatica-padgett` and you're on the `padgett`
branch. Everything from here forward is new (v2) work.

---

# PART C — Phase 1: Apply audit fixes and verify build (REVISED FOR v2)

**Goal of this phase:** Audit-recommended dependency patches applied,
optional Finding B fix applied, build verified, commit and push.

**Approval pattern:** Batched. Step C.2 has a single Claude Code approval
gate for the Finding B fix. Step C.1 (`npm audit fix`) is a mechanical
command you run directly.

**Phase 1 in v2 is much smaller than v1.** No SQLite store. No Node adapter.
No endpoint version patch (the worker doesn't have a hardcoded endpoint
version the way v1 assumed). Just: apply the patches the audit recommended,
verify the build, commit.

---

## C.1 — Apply non-breaking dependency patches

**PREREQUISITES:** Phase 0 complete (AUDIT.md exists, audit passed).

**DO:**

```powershell
cd C:\Dev\MCP4Acumatica-padgett
npm audit fix
npm audit
```

The first command applies non-breaking patches. The second shows what's
left.

**DO NOT use `npm audit fix --force`.** The audit was explicit about this:
`--force` would jump `agents` 0.0.98 → 0.14.1 (breaking change) to patch
code paths this server never executes.

If `npm audit fix` errors out, paste the error into Claude Code with:

```
npm audit fix failed in my MCP4Acumatica repo with this error. Diagnose and
tell me the fix. Do not change any code yet — explain first.

[paste error]
```

**VERIFY:**
- `npm audit fix` completed without errors
- `npm audit` now shows fewer findings than before (both "high"
  findings should be gone)
- Remaining findings are the unreachable transitive ones the audit
  flagged as acceptable (mostly in the `agents → ai → @ai-sdk` chain)

---

## C.2 — Apply Finding B fix (optional but recommended)

**PREREQUISITES:** C.1 complete.

**DO:** Open Claude Code in the repo root:

```powershell
cd C:\Dev\MCP4Acumatica-padgett
claude
```

Paste the following prompt exactly:

```
I'm in Phase 1 of the MCP4Acumatica v2 deployment plan. The security audit
(AUDIT.md in this repo) identified Finding B: a log-redaction gap in
src/lib/acumatica-client.ts.

Specifically, the per-HTTP-call audit log entry records the RAW tool params
object, while the MCP-level log already redacts via redactParamsForLog().
This means if a user's tool call contains, e.g., an SSN-shaped string in a
filter parameter, that SSN-shaped value lands unredacted in the
acumatica_http_call audit log entries.

Plan the fix:
1. Read src/lib/acumatica-client.ts, particularly the logHttpCall section
   the audit identified at lines 85-93
2. Read src/lib/redact.ts to understand the redactValuePatterns function and
   the existing redactParamsForLog wrapper
3. Read src/index.ts around line 396 to see how MCP-level log redaction is
   already applied
4. Propose a minimal fix: apply redactParamsForLog (or equivalent value-
   pattern redaction) to the params object before passing it to logHttpCall
5. Show me the before-and-after diff
6. DO NOT apply the change yet. Wait for my explicit "go" reply.

After I say go:
- Apply the change
- Run `npm run typecheck` to verify it still type-checks
- Report what you did with file paths and line numbers
- Create or update CHANGES.md in the repo root documenting:
  - Fork-specific change: Finding B redaction patch
  - Why (audit recommendation)
  - That this change should be considered for upstream contribution
```

**Review the proposed change.** It should be small (likely a handful of
lines in `src/lib/acumatica-client.ts`). Approve with `go`.

If you'd rather **skip Finding B** for now and come back to it later, just
exit Claude Code (`/exit` or Ctrl+C). The fix is low-severity; the audit log
is local/operator-owned, not third-party. Skipping is acceptable.

**VERIFY:**
- The change is small and limited to `src/lib/acumatica-client.ts` (plus
  possibly a redact.ts re-export)
- `npm run typecheck` succeeds
- `CHANGES.md` exists and documents the patch

---

## C.3 — Install dependencies and verify build

**PREREQUISITES:** C.2 complete (or skipped).

**DO:**

```powershell
cd C:\Dev\MCP4Acumatica-padgett
npm install
npm run typecheck
```

This actually installs node_modules (Phase 0 only did `--package-lock-only`).
Expect a 1-2 minute install. Warnings about peer deps are usually fine;
errors are not.

There is **no `build` script** in this project — the worker compiles on the
fly via wrangler. `npm run typecheck` is the only check needed.

**VERIFY:**
- `node_modules/` exists with hundreds of packages
- `npm install` exits with no errors
- `npm run typecheck` succeeds with no TypeScript errors

---

## C.4 — Commit Phase 1 work

**PREREQUISITES:** C.3 complete.

**DO:**

```powershell
git status
git add -u
git add CHANGES.md
git status
git commit -m "Phase 1: npm audit fix, Finding B redaction patch (if applied)"
git push
```

Read the second `git status` carefully before committing. Confirm:
- No `.dev.vars` is staged
- No `node_modules` is staged
- No `.wrangler/` is staged
- The files staged match what you expect

**VERIFY:**
- GitHub shows the commit on the `padgett` branch
- No credentials or generated files committed

**Phase 1 complete.** Take a break before Phase 2.

---

# PART D — Phase 2: Acumatica-side Configuration (CPS only)

Entirely in the Acumatica web UI. No code changes.

## D.1 — Create Connected Application (SM303010)

**PREREQUISITES:** Phase 1 complete. Admin access to CPS Acumatica.

**DO:**

1. Log into CPS Acumatica as administrator
2. Navigate to: Configuration → Integration → Connected Applications (SM303010)
3. Click "+" to add new
4. Fill in:
   - Client Name: `MCP4Acumatica-Padgett-Local`
   - OAuth Flow: Authorization Code
   - **Redirect URI: `http://localhost:8787/callback`**
     - Port `8787` is wrangler dev's default port
     - Path `/callback` is the OAuth provider's callback route (verify
       against the worker code in `src/auth/acumatica-auth-handler.ts` —
       look for the route the worker registers as its callback)
   - Description: "Local evaluation of MCP4Acumatica via wrangler dev"
5. Save
6. Copy the generated Client ID and Client Secret to a secure scratch
   location — you'll paste them into `.dev.vars` in Phase 3. Do NOT email
   them or commit them.

**VERIFY:**
- Connected Application exists in CPS, status Active
- Credentials saved

---

## D.2 — Create MCPAccess role (SM201005)

**PREREQUISITES:** D.1 complete.

**DO:**

1. Navigate to: Configuration → User Security → User Roles (SM201005)
2. Click "+" to add new
3. Role Name: `MCPAccess`
4. Description: "Marker role required for MCP server access. Does not grant
   data access on its own — data permissions come from other roles assigned
   to the user."
5. Save
6. Assign the role to your user account (leo@cptonline.biz)

**VERIFY:**
- MCPAccess role exists in CPS
- Your user has the role

---

## D.3 — Create MCPAccess Generic Inquiry (SM208000)

**PREREQUISITES:** D.2 complete.

**DO:**

1. Navigate to: Customization → Manage → Generic Inquiry (SM208000)
2. Click "+" to add new
3. Inquiry Title: `MCPAccess`
4. Tables tab: add any small table (e.g., Branch)
5. Results Grid tab: add a single column returning a simple field
6. Entry Point tab: enable "Expose via OData"
7. Access Rights tab: grant access ONLY to the MCPAccess role
8. Save

**VERIFY:**
- MCPAccess GI exists, OData-exposed, MCPAccess-role-restricted
- Test in browser: `https://cps.acumatica.com/odata/CPS/MCPAccess` (after
  authenticating in another tab) returns a result

---

## D.4 — Confirm role/data access

**PREREQUISITES:** D.3 complete.

**DO:**

1. Log into CPS Acumatica normally
2. Confirm you can see all the screens and data you'd expect (Customers,
   Invoices, etc.) — meaning existing role assignments are intact
3. Note your username exactly: `leo@cptonline.biz`

**VERIFY:**
- Normal CPS login works
- MCPAccess role added without removing existing access

**Phase 2 complete.** Take a break before Phase 3.

---

# PART E — Phase 3: First Run with Network Containment

**Goal:** wrangler dev starts, OAuth completes, Claude Desktop connects,
first query succeeds.

## E.1 — Windows Firewall outbound restriction

**PREREQUISITES:** Phase 2 complete. Local administrator on the laptop.

**DO:** Most important security control of the entire deployment. Coordinate
with IT for the cleanest implementation. Recommended approach:

1. Open PowerShell as Administrator
2. Find the relevant executables. Wrangler dev runs as `node.exe`, but also
   spawns `workerd.exe` (Cloudflare's runtime emulator):

   ```powershell
   $nodeExe = (Get-Command node).Source
   $nodeExe
   Get-ChildItem -Path C:\Dev\MCP4Acumatica-padgett\node_modules\@cloudflare\workerd-windows-* -Filter "workerd.exe" -Recurse
   ```

3. Coordinate the actual rule creation with IT. Block outbound for both
   `node.exe` and `workerd.exe` by default, allow outbound to your CPS
   Acumatica URL and localhost, deny everything else.

4. Document the final rules in `docs-padgett/FIREWALL_RULES.md`.

**VERIFY:**
- Firewall rules in place that allow node.exe + workerd.exe to reach
  cps.acumatica.com only
- `FIREWALL_RULES.md` documents the rules
- Test: from PowerShell, attempt a non-Acumatica outbound from a node
  process and confirm it fails

---

## E.2 — Configure .dev.vars

**PREREQUISITES:** E.1 complete. Client ID and Secret from D.1 at hand.

**DO:**

1. Copy the example:

   ```powershell
   cd C:\Dev\MCP4Acumatica-padgett
   Copy-Item .dev.vars.example .dev.vars
   ```

2. Open `.dev.vars` in VS Code or Notepad. Look at `.dev.vars.example` to
   see exactly which variables the worker expects — the names may differ
   slightly from the runbook. Typical fields:

   ```
   ACUMATICA_URL=https://cps.acumatica.com
   ACUMATICA_CLIENT_ID=<paste from D.1>
   ACUMATICA_CLIENT_SECRET=<paste from D.1>
   ACUMATICA_TENANT=CPS
   ACUMATICA_BRANCH=CPS
   COOKIE_ENCRYPTION_KEY=<see below to generate>
   ADMIN_SECRET=<choose a strong password for the admin console>
   ```

3. Generate the `COOKIE_ENCRYPTION_KEY` (32 random bytes, hex encoded):

   ```powershell
   $bytes = New-Object byte[] 32
   [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
   [BitConverter]::ToString($bytes).Replace('-','').ToLower()
   ```

   Paste the output (a 64-character hex string) into the `COOKIE_ENCRYPTION_KEY`
   value.

4. Save the file.

5. Confirm `.dev.vars` is in `.gitignore`:

   ```powershell
   Select-String -Path .gitignore -Pattern "\.dev\.vars"
   ```

   Should return a match. The repo's existing `.gitignore` already excludes
   it, but verify.

6. Confirm `git status` does NOT show `.dev.vars` as a tracked or untracked-
   for-tracking file:

   ```powershell
   git status
   ```

   `.dev.vars` should not appear.

**VERIFY:**
- `.dev.vars` exists with all expected values populated
- `.dev.vars` is in `.gitignore`
- `git status` does NOT show `.dev.vars`

---

## E.3 — Start Process Monitor and Wireshark

**PREREQUISITES:** Process Monitor and Wireshark installed.

**DO:**

1. Start Process Monitor. Filter → Add filter → Process Name → is →
   `node.exe`. Include. Add another filter for `workerd.exe`. Apply.
2. Start Wireshark. Capture on your active network interface. Apply display
   filter: `host cps.acumatica.com or port 8787`
3. Both should now be capturing and ready.

**VERIFY:** Both tools running, both filtered correctly, both showing no
relevant events yet (because wrangler dev isn't started).

---

## E.4 — Start the server

**PREREQUISITES:** E.2 and E.3 complete.

**DO:**

```powershell
cd C:\Dev\MCP4Acumatica-padgett
npm run dev
```

This runs `wrangler dev` per `package.json`'s `dev` script. Watch the
console output. Expected:
- Wrangler banner with version info
- "Your worker has access to the following bindings:" listing KV, R2, DO
- A line indicating the local URL, typically: `Ready on http://localhost:8787`

If errors appear, paste the entire error into Claude Code:

```
The MCP4Acumatica wrangler dev failed to start with this error. Diagnose
and propose a fix. Do not change code yet — explain first.

[paste error]
```

**VERIFY:**
- Console shows wrangler dev listening, ready on localhost:8787
- Process Monitor shows node.exe and workerd.exe activity
- No errors in the console
- Wireshark may show some local traffic; it should not yet show traffic to
  cps.acumatica.com (no real OAuth has happened yet)

---

## E.5 — Complete OAuth flow

**PREREQUISITES:** E.4 complete (wrangler dev running).

**DO:**

1. Open browser to `http://localhost:8787/`
2. The worker shows a landing page or login flow. Find the link/button to
   authenticate against Acumatica.
3. Click through to log in with `leo@cptonline.biz` + your CPS password
4. Approve any consent screens
5. Should redirect back to localhost with a success page

**VERIFY:**
- Browser ends up at a localhost success page
- A `.wrangler/state/v3/kv/` folder now exists in the repo (this is miniflare's
  local KV emulation where the encrypted token is stored)
- Wireshark shows traffic between your laptop and cps.acumatica.com
- Process Monitor shows file activity in `.wrangler/`

---

## E.6 — Configure Claude Desktop for HTTP transport

**PREREQUISITES:** E.5 complete.

**DO:**

1. Open Claude Desktop
2. File → Settings → Developer → "Edit Config"
3. The audited code speaks Streamable HTTP at `/mcp`, NOT stdio. The
   config field syntax varies; check Claude Desktop's current docs for the
   exact HTTP-transport config. A plausible format:

   ```json
   {
     "mcpServers": {
       "acumatica-cps": {
         "url": "http://localhost:8787/mcp",
         "transport": "http"
       }
     }
   }
   ```

   If that doesn't work, alternative formats to try:

   ```json
   {
     "mcpServers": {
       "acumatica-cps": {
         "type": "http",
         "url": "http://localhost:8787/mcp"
       }
     }
   }
   ```

4. Save and close
5. Fully quit Claude Desktop (Tray icon → Quit, not just close window)
6. Reopen Claude Desktop

If the HTTP transport config syntax is unclear, paste this prompt into a
new Claude conversation:

```
What is the correct claude_desktop_config.json syntax for an HTTP-transport
MCP server in the current version of Claude Desktop on Windows? My server
speaks Streamable HTTP at http://localhost:8787/mcp.
```

**VERIFY:**
- In Claude Desktop, start a new conversation
- Type `/` and confirm the tools list includes `acumatica_*` entries
- No error icons or "MCP server failed to connect" warnings

---

## E.7 — First real query

**PREREQUISITES:** E.6 complete.

**DO:** In a new Claude Desktop conversation, paste exactly:

```
List five customers from CPS Acumatica. For each one, include the customer
ID, name, and city.
```

Watch Claude call `acumatica_list_entities` (visible as a tool invocation
in the chat). It should return five real customers.

**VERIFY:**
- Five real CPS customer records returned
- Process Monitor shows corresponding HTTP activity from workerd.exe
- Wireshark shows only cps.acumatica.com traffic (no unexpected
  destinations)
- Claude's response is grounded in the returned data

**Phase 3 complete.** Save your work, take a break.

---

# PART F — Phase 4: Real-world Validation

**Goal:** Determine whether this tool actually helps in real workflow.

## F.1 — Create the evaluation log

**PREREQUISITES:** Phase 3 complete.

**DO:**

```powershell
cd C:\Dev\MCP4Acumatica-padgett
New-Item -ItemType File -Path docs-padgett\EVALUATION.md
```

Open `EVALUATION.md` and add a header:

```
# MCP4Acumatica Evaluation Log

For each query attempted, record:
- Prompt
- Tools Claude called
- Whether the answer was right
- What was missing or wrong
- Time to answer
```

---

## F.2 — Run the test queries

**PREREQUISITES:** F.1 complete.

**DO:** Run each prompt in a fresh Claude Desktop conversation, one at a
time. Document each in EVALUATION.md.

**Query 1 — Discovery layer:**

```
List all the Generic Inquiries that are exposed via OData in CPS Acumatica.
For each one, give me the name and any available description.
```

**Query 2 — Custom GI use:**

```
From CPS Acumatica, using the Leo_IN_Item_prices Generic Inquiry, show me
the top 10 inventory items by retail price. Include the item code, retail
price, cost, and the gross margin percentage at retail.
```

**Query 3 — Recent transactions:**

```
What are the five most recent AR invoices in CPS Acumatica? Include the
invoice number, customer name, invoice date, and amount.
```

**Query 4 — Aggregation:**

```
Look at the CPS Acumatica sales orders from the last 30 days. Which
customer has the highest total order volume by dollar amount? Show me the
top 5 customers with their total order amounts.
```

**Query 5 — Stress test (likely partial failure):**

```
Give me a complete GL trial balance for CPS as of last month-end, grouped
by account type (Asset, Liability, Equity, Revenue, Expense).
```

Document results. Query 5 is expected to fail or be incomplete — this is
the gap analysis.

**VERIFY:** EVALUATION.md has entries for all five test queries.

---

## F.3 — Continue testing with real Padgett workflows

**PREREQUISITES:** F.2 complete.

**DO:** Over the next 1-2 weeks, use the MCP server for real finance work.
Every query that matters: document it. Aim for 20+ entries in
EVALUATION.md.

When you have 20+ entries: schedule the next checkpoint conversation with
Claude (this chat or a new one) to review the evaluation and plan next
steps.

---

# Appendix — Things to remember

- Never commit `.dev.vars`, `.wrangler/`, or any file with credentials
- Always work on the `padgett` branch, never `main`
- The Finding B fix is fork-specific — document any other fork-specific
  changes in CHANGES.md as you make them
- The MCP server inherits Acumatica's role permissions — what you see is
  what your roles allow. The system cannot bypass Acumatica security.
- Wrangler dev is a *development* tool. For light personal evaluation this
  is fine; for production multi-user use the eventual decision is
  Cloudflare Workers deploy, on-prem Node adapter (engineering work), or
  long-running wrangler dev on the VM (workable but unconventional).

---

# Appendix — When to come back to Claude (this chat or a new one)

- After Phase 1 if `npm install` or `npm run typecheck` errors persistently
- After Phase 2 if Acumatica configuration doesn't behave as expected
- After Phase 3 if the first query fails, the OAuth flow breaks, or Claude
  Desktop can't connect
- After Phase 4 with the populated EVALUATION.md, to plan next steps
  (multi-tenant rollout, custom Padgett tools, production deployment
  decision)

For each return visit, bring:
- The relevant log file (AUDIT.md, EVALUATION.md, console output)
- The exact error messages
- What you've already tried

---

# What v2 explicitly does NOT cover (deferred work)

- **Multi-tenant rollout:** spinning up 4 more wrangler dev instances for
  PP, ECI, PRE, PPR on ports 8788-8791. Decision to do this comes after CPS
  evaluation passes.
- **Branch filtering:** for IPCI (within ECI tenant), TPP (within PRE
  tenant), or any branch-aware queries. These need either custom GIs in
  Acumatica or Padgett-specific tool wrappers.
- **Custom Padgett tools:** the GI inventory audit, COMPDATE active-project
  tools, Net Cash Position aggregator, etc.
- **VM deployment:** moving wrangler dev to the Windows Server VM when
  ready.
- **Production architecture:** the choice between long-running wrangler dev
  on VM, Cloudflare Workers deploy, or fork-and-write-Node-adapter.

All deferred. CPS evaluation first.
