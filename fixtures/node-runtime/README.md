# Standard Node application test fixture

This private application owns the npm dependencies used by runtime tests. None of these packages is a PolyRoute runtime dependency or a package-specific integration.

The tests exercise normal Node loading of native addons, Wasm, generated application code, calculated module paths, filesystem access, and network clients. The streaming fixture uses ws directly with a standard Node HTTP server, without a Fastify WebSocket plugin.
