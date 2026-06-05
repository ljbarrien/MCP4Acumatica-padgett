# MCP4Acumatica — Padgett Local Deployment Plan (v2 — post-audit)

**Owner:** Leandro Barrientos, Director of Finance, Padgett Group
**Target environment:** Local laptop (Windows), single-user evaluation against CPS only
**Eventual target:** Windows Server VM (provisioned separately by admin partner)
**Date drafted:** June 2026 (v1 pre-audit) — June 2026 (v2 post-audit)

---

## Why v2 exists

The Phase 0 security audit (see AUDIT.md) cleared the code as trustworthy, but
surfaced a critical architectural reality:

**The repo only ships the Cloudflare Worker implementation. The Node + Express
+ SQLite localhost server that v1 of this plan assumed does not exist in the
codebase.** The `docs/self-hosting-guide.md` is documentation describing what
you would need to write yourself — that adapter is not shipped code, and the
guide's example `callTool` drops the audit logging and param-redaction the
audit validated.

v2 of the plan reflects the actual deployment model and uses the audited code
directly.

---

## What is `wrangler dev`?

`wrangler dev` is Cloudflare's local Workers emulator. It runs the worker code
on your laptop (via miniflare, an open-source local Workers runtime), with
local emulation of KV (token storage), R2 (audit logs), and Durable Objects.
**No data leaves your machine** during local development.

A Cloudflare account is **not required** for local `wrangler dev` mode. The
runtime is just a `node.exe` process running on a local port (8787 by default),
which Windows Firewall can contain like any other Node service.

This is the path the audit blessed: the security guarantees (encryption,
redaction, audit log, role gate, CSRF, anti-SSRF) all live in the Cloudflare
Worker code, and they all run intact under wrangler dev.

---

## Scope and constraints

**In scope:**
- Local install on Leandro's laptop
- Single-user, single-tenant (CPS only)
- Read-only Acumatica access via wrangler dev (localhost:8787)
- Local KV via miniflare (tokens, schema cache)
- Local R2 via miniflare (audit logs)
- Windows Firewall outbound restriction
- Validation against real CPS queries for ~1 week

**Out of scope (deferred):**
- Multi-tenant expansion to PP, ECI, PRE, PPR
- Branch-aware filtering for IPCI within ECI, TPP within PRE
- Deployment to the Windows Server VM
- Multi-user access
- Cloudflare Workers production deployment
- Custom Padgett-specific tool development
- Retirement decision for the custom Python MCP server at C:\Dev\acumatica-mcp

---

## The five phases (revised)

1. **Phase 0 — Pre-install security audit** ✅ COMPLETE (see AUDIT.md)
2. **Phase 1 — Apply audit fixes and verify build** (~45 minutes)
3. **Phase 2 — Acumatica-side configuration, CPS only** (~45 minutes)
4. **Phase 3 — First run with network containment** (~1-2 hours)
5. **Phase 4 — Real-world validation against CPS** (~2-3 hours, split across
   days during the evaluation week)

Total: 5-7 hours of hands-on work, spread across 2-3 sittings.

Compared to v1, Phase 1 is dramatically simpler: no SQLite store to write, no
Node adapter, no Express server, no hand-written OAuth flow. The audited
Cloudflare Worker code runs unchanged via wrangler dev.

---

## After Phase 4 — decision points

Three things will be known that aren't known today:

1. Whether MCP4Acumatica's tool coverage fits Padgett finance workflows
2. Which Padgett GIs to surface, rename for AI clarity, or expose via OData
3. What to show the boss and the AI Adoption Committee

Then the production-shaped decisions become concrete:

- **Multi-tenant expansion:** five wrangler dev instances locally (or on the
  VM), or five worker deployments to Cloudflare
- **Production hosting:** wrangler dev on the VM (workable for light use),
  real Cloudflare Workers deploy (cleanest, third-party), or fork to write a
  Node adapter (real engineering)
- **Custom Padgett tools:** branch-aware filters, COMPDATE active-project
  filters, Net Cash Position aggregator, GI inventory audit

All deferred until there's evidence the base tool actually pays off.

---

## Files this plan produces

Committed to the fork:
- `AUDIT.md` ✅ — security review findings (already committed)
- `CHANGES.md` — fork-specific patches (Finding B fix, any Padgett tools)
- `docs-padgett/FIREWALL_RULES.md` — exact rules and rationale
- `docs-padgett/EVALUATION.md` — running log of test queries and results

Never committed (in .gitignore):
- `.dev.vars` — credentials
- `.wrangler/` — miniflare state (KV/R2 emulation)

---

## What v2 explicitly does not address

- Multi-tenant routing (5 Acumatica tenants)
- Branch-aware filtering (IPCI/TPP/PPR special cases)
- Multi-user OAuth (worker supports it; using single-user during eval)
- Production deployment architecture
- Backup/monitoring/upgrade strategy

All real, all deferred so evaluation has zero scope creep.
