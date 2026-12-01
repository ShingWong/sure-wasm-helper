# AGENTS.md — working on sure-wasm-helper

This repository is a **generic runtime helper**. It must stay free of domain
logic. A change that mentions a product protocol, a product name, a product
manifest URL, or a product-specific filesystem path does not belong here.

## Non-negotiable rules

1. **No domain logic.** No protocol, account or message-format concepts. Effects,
   feeds and adapters are opaque JSON. Product applications depend on this
   package; this package never depends on a product.
2. **MIT only.** Every source, script, test and fixture carries
   `// SPDX-License-Identifier: MIT` (WAT uses `;; SPDX-License-Identifier: MIT`).
   No dependency with a non-permissive licence.
3. **Docs are part of the contract.** A change under `src/` or to
   `package.json` requires a matching update to `docs/design.md`,
   `docs/abi.md` or `docs/errors.md` as appropriate. `npm run verify:docs`
   enforces the link graph and, with `--base <ref>`, that rule.
4. **Tests before commit.** `npm run verify` must pass. Never leave a skipped
   test or a fake success path; if a gate is flaky, make it deterministic
   instead of loosening it.
5. **No TODOs in shipped code.** Either implement it or document the honest
   limit in `docs/design.md`.
6. **Keep the published surface honest.** `package.json` `exports` is the
   public API. Adding an export is a documented decision.
7. **Session state.** Update `./session-state` after every milestone: phase,
   decisions, tests run, open risks.

## Layout

```
src/            TypeScript implementation (compiled to dist/)
test/           node --test suites, run against dist/
scripts/        build and documentation gates (built-ins only where stated)
fixtures/       synthetic WASM cores and a tiny packaged application
docs/           public contract: index, design ADRs, errors, ABI
bin/            thin CLI wrappers over dist/
githooks/       pre-commit checks
```

## Conventions

- ESM, Node 22, strict TypeScript, no runtime dependency except `ws`.
- Errors thrown across the public API carry a stable `.code` beginning `E_`;
  every code is listed in `docs/errors.md`.
- Host I/O stays in the host modules. The WASM loader never assumes Node:
  it uses `TextEncoder`/`TextDecoder` and the `WebAssembly` API.
- Loopback servers default to `127.0.0.1`. Binding elsewhere is an explicit
  caller decision and must be documented as a risk.

## Commands

```bash
npm install
npm run build
npm test
npm run verify:docs
npm run verify
npm run build:fixtures
git config core.hooksPath githooks
```
