# PolyRoute npm Scope Migration

Date: 2026-12-19

## Goal

Publish the existing ten PolyRoute packages under the npm organization scope `@nexusmc-cn`, which is owned by npm account `virgil698`.

Keep all ten package suffixes and their public entry points unchanged. Replace only the package scope and update internal package references so installed applications resolve a consistent release. Rebuild the ten `0.3.0` tarballs for the new package names.

The prior `@nexusmc` tarballs cannot be published by an account that owns `@nexusmc-cn`. npm package names are immutable, and package scope is part of the name. None of the PolyRoute `0.3.0` packages was present in either registry scope at the time this design was approved.

## Contract

The packages become `@nexusmc-cn/polyroute`, `@nexusmc-cn/polyroute-core`, `@nexusmc-cn/polyroute-cli`, `@nexusmc-cn/polyroute-node`, `@nexusmc-cn/polyroute-typescript`, `@nexusmc-cn/polyroute-rescript`, `@nexusmc-cn/polyroute-go`, `@nexusmc-cn/polyroute-autoload`, `@nexusmc-cn/polyroute-plugin`, and `@nexusmc-cn/polyroute-shared`.

Each package manifest, workspace dependency, source import, test import, build-tool alias, CI filter, fixture, install verification, benchmark support module, and current installation documentation must resolve those names. Preserve dependency ranges, CLI behavior, package exports, runtime behavior, and release version. Regenerate `pnpm-lock.yaml` from package manifests.

Historical PoC and implementation-plan records keep their original scope to retain the commands and inputs that were used at the time. Add a scope-migration note to the product package table and current release documentation.

This work prepares and verifies release artifacts. It does not publish to npm or create an npm release tag.

## Validation

Run `pnpm install --frozen-lockfile`, `pnpm check:structure`, `pnpm -r build`, `pnpm -r typecheck`, `pnpm test`, `pnpm verify:packages`, and `pnpm verify:install`. Run npm pack dry runs for all ten packages and verify each tarball manifest uses `@nexusmc-cn` with version `0.3.0`, resolved internal dependency ranges, and expected public entries. Keep the release tarballs outside the repository.
