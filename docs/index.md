# Documentation index

Public contract and design record for `@shing.wong/sure-wasm-helper`.

- [README](../README.md) — what the package is, install and examples.
- [Design and decisions](design.md) — ADR-001…ADR-006: ABI adapter, loopback
  host, packager, updater, WASI socket adapter, documentation gate.
- [Error codes](errors.md) — every `E_*` code, which module emits it and what
  the process does next.
- [WASM ABI v1 and adapter contract](abi.md) — the `sure_*` exports, effect
  shape, memory rules and `CoreAbiAdapter`.
- [Session state](../session-state) — current phase, decisions, tests run.

The package contains no product or domain logic; see `AGENTS.md` at the
repository root for the rule that keeps it that way.

## Support policy

- Node.js `>=22`.
- One runtime dependency: `ws` (WebSocket server/client).
- Everything else is Node built-ins or dev-only tooling.
- MIT licensed; all first-party files carry an SPDX header.
