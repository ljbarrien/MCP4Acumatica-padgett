# Phase 1 — Finding B Fix Prompt for Claude Code

This is the prompt to paste into Claude Code in Phase 1, Step C.2 of the
v2 runbook. It implements the audit's Finding B recommendation: applying
param redaction to the per-HTTP-call audit log entries in
`src/lib/acumatica-client.ts`.

This is the only Claude Code involvement in Phase 1. If you choose to skip
Finding B for now (it's low severity), you can skip this step entirely.

---

## How to use

1. Open Claude Code in the repo root (`C:\Dev\MCP4Acumatica-padgett`)
2. Paste the prompt below exactly
3. Review the proposed change
4. Reply `go` to authorize, or describe changes you want first
5. After CC completes, verify the result per the runbook's C.2 VERIFY block

---

## The prompt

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

---

## Why this is the only fix worth applying in Phase 1

The audit identified seven findings total. Triage:

- **Finding A** (architectural mismatch) — addressed by the v2 plan
  switching to wrangler dev. No code fix needed.
- **Finding B** (raw params in HTTP-call log) — this fix.
- **Finding C** (name-based redaction only for bank/salary) — known
  limitation, not actionable as a code fix. Defense-in-depth, not a
  guarantee.
- **Finding D** (install.sh clones upstream) — solved by installing from
  the fork directly. No code fix needed.
- **Finding E** (16 npm vulnerabilities) — fixed by `npm audit fix` (no
  Claude Code involvement).
- **Finding F** (pre-1.0 dependencies) — informational. Dependabot already
  enabled. No fix needed today.
- **Finding G** (CSP allows unsafe-inline) — minor defense-in-depth. Worth
  considering for upstream contribution but not needed for evaluation.

Finding B is the one fix that meaningfully improves the codebase's actual
behavior in your deployment, and is small/clean enough to apply without
risk.

---

## If you skip this step

Acceptable. Finding B is low-severity:
- The audit log is local/operator-owned (`.wrangler/state` for dev,
  R2 bucket in your own account for production), not third-party
- The MCP-level log already redacts, so the output to Claude is still
  redacted
- Impact is limited to the audit trail, not the data delivered to the
  model

You can come back and apply this fix later by re-running this prompt at
any point.
