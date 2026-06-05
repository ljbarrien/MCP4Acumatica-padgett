# Security Review Prompt for Claude Code

This is the prompt to paste into Claude Code in Phase 0, Step B.6 of the
runbook. It is referenced by RUNBOOK.md and kept as a standalone file so it
can be reused for future audits (upstream version bumps, new third-party MCP
servers, etc).

---

## How to use

1. Open Claude Code in the repo root (`C:\Dev\MCP4Acumatica`)
2. Paste the prompt below exactly as-is
3. Wait for Claude Code to finish (5-15 minutes typical)
4. Review AUDIT.md
5. Use the FOLLOW-UP PROMPT (further down this file) for any concerning findings

---

## The Prompt

```
I'm evaluating this MCP server (MCP4Acumatica) before installing it. It will
eventually connect Claude to production financial data for seven companies in
the Padgett Group portfolio. Before I run npm install, I need a thorough
security review.

Read the entire src/ directory and the package.json. Do not skip files. Report
on each of the following concerns, with file paths and line numbers for every
finding:

1. OUTBOUND NETWORK CALLS: List every URL, domain, or endpoint the code reaches
out to. Flag anything that is not (a) an Acumatica endpoint, (b) localhost, or
(c) Cloudflare KV/OAuth endpoints in the Cloudflare-specific entry point.

2. CREDENTIAL HANDLING: Trace how OAuth tokens, client_secret values, and user
credentials flow. Confirm they are never logged, transmitted to third parties,
or stored in plaintext outside the documented token store.

3. DYNAMIC CODE EXECUTION: Find any use of eval(), Function() constructor,
vm.runInThisContext, or dynamic require()/import(). Each occurrence must be
justified or flagged.

4. OBFUSCATION: Find any base64-decoded strings, hex-encoded values, or URLs
constructed via string concatenation that could hide a destination.

5. THE REDACTION LAYER: Locate the redaction module. Confirm it actually
redacts the patterns it claims to (SSN, bank, salary). Confirm it is invoked
before any external output. Flag if redaction is a placebo (claims to redact
but is a no-op or easily bypassed).

6. AUDIT LOG: Locate the audit logging code. Confirm it writes locally (file
or KV) and is not transmitted to a third-party service.

7. INSTALL SCRIPTS: Review package.json for preinstall, postinstall, and any
referenced setup scripts. These run with full user privileges.

8. UNUSUAL DEPENDENCIES: List direct dependencies in package.json that look
unusual: very new, single-maintainer, very few downloads, or have install
hooks of their own.

For each finding, give: file path, line number, code snippet, your assessment
(safe / suspicious / concerning), and reasoning. Default to skepticism. Do not
characterize anything as "normal" without justification.

When you are done, write your full report to AUDIT.md in the repo root.
```

---

## Follow-up prompt for concerning findings

Use this for any finding marked "suspicious" or "concerning" in AUDIT.md:

```
You flagged [PASTE THE SPECIFIC FINDING FROM AUDIT.md]. Explain in plain
language what this code does, why it is suspicious, and what an attacker could
do with it. Then assess whether this is a true positive (real risk) or a false
positive (legitimate code that pattern-matches as suspicious). If it is a true
positive, suggest the safest path forward: a code patch I can apply, a config
mitigation, or walking away from this project.
```

---

## When to walk away

If the audit produces a finding that meets any of these criteria, do not
install:

- Outbound calls to a domain that is not Acumatica, GitHub (comments only),
  npm (comments only), Cloudflare (only in the Cloudflare entry), or localhost
- Credentials or tokens transmitted anywhere other than Acumatica
- Dynamic code execution that takes user input or remote content as input
- Obfuscation that hides what code is doing
- Redaction that is a placebo
- Install scripts that fetch and execute remote content
- Single-maintainer dependencies with high privilege (network, filesystem,
  child process) and no community vetting

In any of these cases:
1. Open an issue on the upstream repo (hallboys/MCP4Acumatica) documenting
   the concern
2. Do not proceed with installation
3. Return to the deployment plan with a different option (custom Python MCP,
   CData reconsideration, or wait for an alternative)
