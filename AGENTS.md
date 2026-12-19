# PolyRoute Repository Instructions

## Product Scope

- PolyRoute 0.3.0 supports TypeScript, ReScript, and Go routes in one application. The release number does not imply native TLS support or additional platform verification.
- Since 0.2.0-preview.0, a framework-only stable Go ingress owns the public listener. Go handlers are compiled into a private application Gateway process. Healthy Go replacements switch ingress targets before retiring the old application process.
- TypeScript and ReScript share one Fastify Node Runtime child process.
- Preserve the ten `polyroute*` package suffixes and public entrypoints. All published PolyRoute packages use the npm organization scope `@nexusmc-cn`.

## Architecture Invariants

- Follow Fastify’s design philosophy: “Make the simple things simple, and the complex things possible.” Keep common application paths idiomatic and low ceremony; make advanced behavior composable using established runtime interfaces. Avoid speculative APIs. Place cross-cutting behavior at the runtime boundary that owns it.
- `@nexusmc-cn/polyroute-core` owns route descriptor and runtime Manifest schemas, path normalization, route identity, and conflict rules.
- Build-time `RouteBuildDescriptor` and runtime `RouteManifest` are separate contracts.
- Runtime manifests identify `generationId`, `gatewayArtifactId`, `nodeArtifactId`, and `goRegistryId`. A Go route resolves through its compile-time `handlerKey`; a runtime manifest never loads a Go package artifact dynamically.
- Node-only updates may replace the Node Runtime and reload a compatible Manifest, but must not rebuild/restart the application Go Gateway or stable ingress.
- Go source changes prepare a private candidate while the old application Gateway/Node continue serving. Switch the stable ingress only after readiness/identity checks; restore the old target before cleaning up a candidate whose switch acknowledgement was lost. Keep prior immutable artifacts available for rollback. Legacy 0.1.0-preview.1 generations and ingress-binary upgrades do not have the same continuous-listener guarantee.
- Go generated package paths must be valid paths inside the owning Go module. Never put `.polyroute` in a Go Import Path or concatenate a user Route ID into a path; derive a validated `goPackageKey`.
- Do not rewrite a user's `go.mod` or `go.work`. Map a complete route package, preserve build constraints and embed resources, and check `internal` visibility before publishing a generation.
- ReScript duplicate `route.res`, imports, relative resources, project configuration, cache reuse, and source diagnostics remain a verification gate. Enforce only behavior demonstrated by the recorded PoC.
- The application Go Gateway matches only Go routes. Unmatched requests are sent to the Node Runtime, where Fastify selects Node, application, and frozen discovered plugin routes. Node requests do not carry a Gateway-selected Route ID or params.
- For CLI-managed generations using the stable ingress architecture, the framework ingress transparently forwards to that application Gateway; it does not select application routes. Authenticate the private Runtime boundary before restoring trusted client-address metadata, and strip public attempts to supply private metadata. Keep ingress, application control, Node proxy, and Bridge credentials distinct.
- The independent ingress executable and artifact ID live in generation metadata, and its identity participates in Core generation identity. Do not dynamically load application Go packages into the stable process. Honor native cgo/toolchain configuration and fingerprint native package sources and flags; do not modify third-party packages or application module files.
- Cross-Runtime route overlap must have an unambiguous owner; a more-specific Node route cannot be shadowed by a Go route. A Node wildcard fallback may coexist with more-specific Go routes. Node 404/handler failures never fall back to Go.
- CLI control reload uses a loopback-only control listener and a random token distinct from the Node proxy token.
- Reject route collisions at build time. Static segments precede single-segment params; Fastify wildcard plugin routes are delegated to Fastify. Autoload-style dynamic directories use _name and map to :name; legacy [name] folders remain accepted.
- TS/ReScript file routes may use ordinary filenames and are discovered by public HTTP method exports. Preserve helper skipping and legacy explicit-entry diagnostics. Go filesystem routes support a final named [...name] catch-all; keep its catchAllParam frozen in the Descriptor, Manifest, Gateway identity, and compiled registry. Static > single param > catch-all; Node-only reuse must preserve capture names.
- Scan and validate mappings before writing; stage immutable build generations; publish only after all required artifacts validate. Any failure keeps the active generation serving.
- Managed plugin discovery runs only in a private child against snapshotted inputs. Freeze and validate actual routes before constructing the final immutable Manifest; ordinary start and rollback must match that catalog. Never rewrite an existing generation after boot.
- Go bridge credentials, control credentials, and Node proxy credentials are distinct. Keep private bridge handlers outside the public registry; Node clients bind the actual Gateway artifact and may reconnect only to that artifact.

## Required Development Workflows

- Before changing behavior, use `brainstorming` for any material design decision and `writing-plans` when work spans multiple implementation tasks.
- Start implementation in an isolated Git worktree. The initial repository must be initialized before a worktree is created.
- Use `test-driven-development`: write a focused failing behavior test, confirm the expected failure, then implement the smallest change and rerun it.
- For independent plan tasks, use `subagent-driven-development` with specification and code-quality review.
- Before reporting a change complete, use `verification-before-completion` and report commands and observed results.
- Read the matching global skill instructions before applying a workflow; do not duplicate general workflows in new project skills.

## Code Layout

- Organize package implementation under feature folders inside src, such as route, build, generation, runtime, and command. Only index.ts and cli.ts package entrypoints belong directly under src.
- Use short filenames without hyphens. Express the feature in the directory path: generation/pointer.ts rather than current-generation.ts. Preserve semantic language conventions such as Go platform suffixes and ReScript module names.
- Organize test files by feature under test, mirroring source features where useful. Put shared fixtures and helpers under test/support; keep acceptance PoCs under test/poc.
- Organize repository scripts by function under scripts. Run pnpm check:structure before committing.
- When moving files, update imports, mocks, child-process entrypoints, fixture and template URLs, package verification, and documentation. Keep the ten package names and public package entrypoints stable.
- Keep project documentation under docs/. Store task briefs, progress ledgers, and implementation/review reports under docs/superpowers/sdd/<plan-name>/. Reserve .superpowers/ for ignored local scratch only.
- Acceptance fixtures retain their required route layout and compiler naming conventions. Avoid hyphens in handwritten code filenames there as well.

## Source Documents

- Current usage and tutorial index: docs/index.md
- Current release scope and verification limits: docs/releases/0.3.0.md
- Upgrade and deployment boundaries: docs/upgrade.md and docs/deployment.md

- Freely named Node file routes: docs/superpowers/specs/2026-12-13-free-route-names-design.md
- Named Go filesystem catch-all: docs/superpowers/specs/2026-12-13-go-catchall-design.md

- Unified filesystem/programmatic routing and native Go registration: docs/superpowers/specs/2026-12-12-unified-routing-design.md

- Active routing and plugin contract: docs/superpowers/specs/2026-12-11-fastify-native-routing-design.md
- Active routing and plugin implementation plan: docs/superpowers/plans/2026-12-11-fastify-routing-plugins.md
- Active Go bridge and native extension contract: docs/superpowers/specs/2026-12-11-go-bridge-fastify-extensions-design.md
- Route discovery implementation and compatibility evidence: docs/superpowers/plans/2026-12-12-fastify-discovery-compatibility.md and docs/superpowers/specs/2026-12-12-fastify-compatibility-results.md

- Product architecture: `docs/superpowers/specs/2026-12-10-polyroute-preview-design.md`
- ReScript and Go acceptance: `docs/superpowers/specs/2026-12-10-polyroute-preview-poc-matrix.md`
- Implementation sequence: `docs/superpowers/plans/2026-12-10-polyroute-preview.md`
