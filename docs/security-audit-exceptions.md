# Dependency audit exceptions

## Scope

The full development audit is not clean. This document records a specific residual risk; it does not suppress `pnpm audit`, alter lint rules, or accept unrelated future findings.

Development uses `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` 1.1.0. The extension requires the corresponding 1.x host APIs from 1.1.0. Run `pnpm audit --json` after dependency changes and reassess the actual dependency paths.

## Braces stack-exhaustion denial of service

- **Advisory:** [GHSA-vfj7-8cjw-p6xm](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm).
- **Affected installed package:** `braces@3.0.3`.
- **Severity:** high.
- **Published patch:** none at the time of review. The registry's latest release is also 3.0.3.
- **Reviewed:** 2026-10-08.
- **Review due:** 2026-11-08, or earlier if the conditions below change.
- **Owner:** repository maintainer.

### Dependency paths

1. `@factory/eslint-plugin@0.1.0` → `eslint-config-next@15.2.3` → `@next/eslint-plugin-next@15.2.3` → `fast-glob@3.3.1` → `micromatch@4.0.8` → `braces@3.0.3`.
2. `jscpd@4.3.0` → `@jscpd/finder@4.3.0` → `fast-glob@3.3.3` → `micromatch@4.0.8` → `braces@3.0.3`.

### Risk and decision

Deeply nested brace patterns can exhaust the Node.js stack and terminate the process. The package is in development lint/duplicate-check tooling, not the extension's direct production dependency set. Inspected project commands and configuration use repository-controlled patterns, rather than serving a public interface that accepts arbitrary glob expressions.

Keep the existing lint and duplicate checks. Accept this narrow residual risk while no patched dependency is available. Do not replace the dependency with an incompatible override or remove checks merely to clear the audit.

This is not a claim that the vulnerable code is unreachable. Untrusted repository configuration or changes made by automation can change the patterns processed by tools. Do not treat this exception as permission to execute untrusted repository code or patterns with host credentials or additional privileges. Retain the project's existing isolated workflow for autonomous changes.

### Reassessment triggers

- A patched `braces` release or compatible parent-tool update becomes available.
- A tool accepts externally supplied glob patterns.
- Automation changes how repository-controlled patterns are trusted or isolated.
- The package enters the installed extension's production dependency set.
- The review date is reached.

If exposure changes before a patch is available, assess replacing the affected parent tool while preserving its lint/duplicate-detection contracts. Removal or weakening of lint rules requires separate approval.

### Verification

- `pnpm audit --json` must continue to report this advisory until remediation is available; there is no ignore list.
- Confirm the package version and dependency paths with `pnpm why braces`.
- Confirm ordinary project behavior with `pnpm run check`.
- Audit the Pi-managed extension separately with `npm audit --omit=dev` in its installed checkout. A clean extension audit does not certify the Pi host's own dependency tree.

## Previously reviewed exceptions that no longer apply

The tooling refresh removed the reported Windows Esbuild development-server finding. It is not retained as an exception. The SDK migration removed the old-scope Pi, ZIP-extraction, and FTP findings from the project audit. Any recurrence requires new triage rather than reuse of this exception.
