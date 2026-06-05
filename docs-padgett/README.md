# MCP4Acumatica — Padgett Documentation Bundle

This folder holds the planning and runbook documents for evaluating
MCP4Acumatica as a Padgett Acumatica integration.

## Current files (use these)

- **DEPLOYMENT_PLAN.md** — the strategic plan (v2, post-audit). Read this
  first for context.
- **RUNBOOK.md** — the hands-on, step-by-step instructions (v2, post-audit).
- **SECURITY_REVIEW_PROMPT.md** — the security audit prompt for Claude Code.
  Already used in Phase 0; kept as a standalone artifact for reuse on future
  upstream pulls or other third-party MCP server evaluations.

## Reference / archive files

- **AUDIT.md** (in repo root, not this folder) — Phase 0 audit results,
  produced by Claude Code in Cowork. Reference for understanding the
  architectural reality that drove v2.
- **RUNBOOK_v2_pre-audit.md** — v1 runbook, kept for history. Assumed a
  Node/Express/SQLite local install that turned out not to exist in the
  upstream repo. Do not follow this.
- **DEPLOYMENT_PLAN_v1_pre-audit.md** — v1 plan, kept for history. Same
  caveat.

## What changed in v2

The Phase 0 security audit cleared the code as trustworthy but revealed
that the repo only ships a Cloudflare Worker — the Node/Express/SQLite
"self-host locally" path v1 assumed would require hand-writing the adapter
from scratch (with security guarantees weaker than the audited code). v2
uses `wrangler dev` instead — the audited Worker running locally on the
laptop via miniflare. Same security model, much less work.

Specifically:
- **Phase 1 simplified:** no SQLite store to write, no Node adapter, no
  endpoint version patch. Just `npm audit fix` and an optional Finding B
  redaction patch.
- **Phase 2 redirect URI changed:** `localhost:8787/callback` instead of
  `localhost:3000/auth/callback` (8787 is wrangler dev's default port).
- **Phase 3 startup sequence changed:** `npm run dev` runs wrangler dev,
  not a custom Express server. Claude Desktop config uses HTTP transport,
  not stdio.
- **Phase 4 unchanged:** validation queries are the same.

## Recommended reading order

1. DEPLOYMENT_PLAN.md (v2 — the why)
2. RUNBOOK.md, "Where you are right now" section
3. RUNBOOK.md Part C (Phase 1 — apply audit fixes)
4. RUNBOOK.md Part D (Phase 2 — Acumatica config)
5. RUNBOOK.md Part E (Phase 3 — first run)
6. RUNBOOK.md Part F (Phase 4 — week of validation)

## Approval pattern (Option A — batched, unchanged from v1)

Phase 1 uses a single approval gate. Claude Code produces a change plan
covering all proposed modifications for the phase, you review the plan
once, then give a single "go" to execute. This reduces interruptions on
reversible code-modification work without removing eyes-on review.

Phases 0, 2, 3, and 4 retain stricter manual control: the security audit
(Phase 0) was read-only analysis you reviewed yourself; Phase 2 is entirely
manual in the Acumatica UI; Phase 3 involves credentials and production
firewall rules where slow-and-deliberate is the right pace; Phase 4 is your
judgment exercise about whether the tool actually fits Padgett's workflow.

## Approval pattern note for v2

Phase 1 in v2 is so small that the single batched approval is essentially
just the Finding B fix (if you choose to apply it). The `npm audit fix`
command needs no Claude Code involvement at all.

## When to come back to Claude

- After Phase 1 if `npm install` or `npm run typecheck` errors persistently
- After Phase 2 if Acumatica behavior is unexpected
- After Phase 3 if OAuth fails, wrangler dev won't start, or Claude Desktop
  can't connect to the HTTP MCP server
- After Phase 4 with EVALUATION.md to plan next steps

Bring the relevant log file (AUDIT.md, EVALUATION.md, console output), the
exact error messages, and what you've already tried.
