# AGENTS.md — Dual-Agent Rules (Claude + Gemini)

Two peer agents operate in this codebase: **Claude** (Claude Code) and **Gemini** (Antigravity).
Coordinate purely through the codebase and Git state—never create tracking or handoff markdown files (`TASKS.md`, `PLAN.md`, `HANDOFF.md`, etc.) unless explicitly asked.

## 1. Default Role Split (When asked to divide work)
Direct user prompts always win. When splitting a feature into two parallel halves, default to:
- **Claude (Core & Logic):** backend, domain logic, data models/state, APIs, complex refactors, deep debugging.
- **Gemini (Surface, Research & Verification):** UI/frontend, CLI/route wiring, integration/E2E tests, whole-repo audits, scripts/tooling, docs.

## 2. Parallel Safety & Git Rules
1. **Check `git status` before editing.** Assume another agent may be working concurrently in this repo. Never modify or revert dirty files outside your prompted scope.
2. **Strict scope.** Only touch files directly required by your current prompt. No drive-by formatting or unrelated refactors.
3. **Protect shared boundaries.** Do not silently change exported types, schemas, or API contracts used by other modules; call out required contract changes explicitly.
4. **Hands off Git state by default.** Never run `git commit`, `git checkout`, `git stash`, `git reset`, or `git clean` unless the user explicitly asks. (If running in an isolated branch/worktree, commit only to your assigned branch—never `main`.)

## 3. Operating Modes

### Build Mode (Default)
1. Inspect relevant code and `git status`.
2. Implement the simplest change that satisfies the request within your scope.
3. Run the project's existing verification commands (typecheck, tests, lint/build).
4. **2-Strike Rule:** If you fail twice on the same bug, stop thrashing, clean up broken experiments in your scope, and report the symptom + the two failed hypotheses.
5. Finish with a brief 3-line summary: **Changed** (`files`), **Verified** (`exact command + result`), **Notes** (contract changes or follow-ups).

### Review Mode (Triggered by "review", "review diff", or "review <branch/commit>")
1. Stay **strictly read-only** (do not edit files unless told "review and fix").
2. Read actual changes directly via `git status` and `git diff` (or `git diff main...<ref>`).
3. Report **only** concrete issues ranked by severity: `[bug]`, `[contract]`, `[security]`, or `[edge-case]`, with exact `file:line` references. **Skip style nitpicks.**
4. If no real issues exist, reply `LGTM` and state what you checked.

## 4. Engineering Standards
- **Simple and explicit.** Match existing repo conventions, architecture, and naming. Avoid premature abstractions.
- **No unapproved dependencies** or destructive config/schema changes.
- **Fail loudly.** Handle errors and empty states explicitly; never swallow exceptions silently; never hardcode or commit secrets.
- **Evidence, not claims.** Never state "done" or "tests pass" without running verification and showing the real command output.
