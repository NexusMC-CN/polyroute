# PolyRoute npm Scope Migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the ten existing PolyRoute packages from the unavailable `@nexusmc` publishing scope to `@nexusmc-cn` and prepare ten verified `0.3.0` npm tarballs.

**Architecture:** Keep package suffixes and exports stable while updating the shared scope at every package boundary. Let pnpm regenerate lock metadata from the changed manifests. Preserve historical scope references in frozen implementation records and state the migration in current release documentation.

**Tech Stack:** pnpm workspace, TypeScript, Vitest, npm pack, PowerShell.

---

## Files and responsibilities

- Modify the ten `packages/*/package.json` files to rename packages and workspace dependencies.
- Modify `scripts/packages/verify.mjs` to assert the new exact published names.
- Modify source, test, fixture, CI, benchmark, and install-verification references to the package scope.
- Modify `vitest.config.ts` workspace aliases, `pnpm-lock.yaml`, `AGENTS.md`, README, quickstart, upgrade, current release notes, and current product/Fastify package references.
- Create `docs/superpowers/specs/2026-12-19-polyroute-npm-scope-design.md` and `docs/superpowers/plans/2026-12-19-polyroute-npm-scope.md`.
- Create release tarballs outside the repository under `E:\CodexTrees\polyroute-npm-0.3.0-nexusmc-cn\tarballs`.

## Task 1: Add an exact-scope release check

- [x] Change the expected names in `scripts/packages/verify.mjs` to `@nexusmc-cn/*` without changing manifests.
- [x] Run `pnpm verify:packages` and confirm it fails on the first old manifest name.
- [x] Implement Task 2 and rerun the verifier to confirm all ten exact names and packaged entry points pass.

## Task 2: Migrate package identity and workspace contracts

- [x] Update each manifest name and each internal dependency key from `@nexusmc/` to `@nexusmc-cn/`. Preserve the autoload package's `workspace:0.3.0` range.
- [x] Update `vitest.config.ts`, source and test imports, the CLI init expectation, the CI package filter, fixtures, benchmark support links, and install-verification import paths.
- [x] Update current README, quickstart, upgrade, release notes, and `AGENTS.md`. Add a notice to the original product package table that the later scope migration supersedes its original namespace while retaining the suffixes.
- [x] Leave dated PoC results and implementation plans unchanged.
- [x] Run `pnpm install --lockfile-only` to regenerate the workspace lockfile.
- [x] Confirmed remaining old scope references are limited to dated historical records and the migration plan.

## Task 3: Verify the migrated workspace

- [x] Run `pnpm install --frozen-lockfile`.
- [x] Run `pnpm check:structure`, `pnpm -r build`, and `pnpm -r typecheck`.
- [x] Run `pnpm test`, `pnpm verify:packages`, and `pnpm verify:install`.
- [x] Review `git diff --check`, exact package names, internal dependency ranges, and unchanged user-owned worktree.

## Task 4: Prepare publishable tarballs

- [x] Pack all ten package directories outside the repository in dependency order.
- [x] Inspect each tarball's `package.json` and confirm its name is `@nexusmc-cn/<original-suffix>`, version `0.3.0`, and no internal dependency retains the old scope.
- [x] Run `npm publish --dry-run` on each tarball using the npm public registry.
- [x] Report the artifact directory and publish command. No live npm publish was performed.

## Verification record

`pnpm check:structure`, `pnpm -r build`, `pnpm -r typecheck`, `pnpm test`, `pnpm verify:packages`, and `pnpm verify:install` passed on Windows. The suite reported 909 passed tests and 6 skipped tests. The install verification installed all ten tarballs in a clean directory outside the repository and built/started the application through its public listener. All ten `npm publish --dry-run` invocations passed. CI on Linux and macOS remains to be observed for the scope migration.
