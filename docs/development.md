# Development Structure

This repository is a pnpm workspace. Packages live under `packages/<domain>/<package>`; the root contains workspace configuration and shared commands.

## Package boundaries

- `src/`: runtime source code.
- `src/client/`: browser/client code only; keep server-only modules out of this tree.
- `test/`: automated tests and test fixtures.
- `scripts/`: development and release helpers.
- `data/`: runtime data shipped with the package.
- `locale/`: localization resources shipped with the package.
- `lib/`: generated build output; never edit manually.
- `docs/design/`: design notes and implementation proposals.

## Required checks

Run the package checks before publishing changes:

```sh
pnpm typecheck
pnpm test
pnpm build
```

Client bundle changes must also pass `test/client-bundle.test.ts`. Client code must not import server-only configuration modules such as `config.ts`.

## Host compatibility declarations

`engines.dsh` is the only field DSH's admission check reads (`@deepseek-ai/dsh-app-boot/src/plugin-compatibility.ts`): when it is present, `peerDependencies` is ignored; when it is missing, every `@deepseek-ai/dsh-*` peer range is checked instead. The check is all-or-nothing — an unsatisfied range skips the whole bundle, so the plugin does not appear in the UI at all.

Rules:

1. **Declare a floor only.** `engines.dsh` is `>=0.2.0-rc.2` and must stay without an upper bound. A ceiling turns "possibly half-compatible" into "definitely unusable".
2. **Keep peer ranges identical to the floor.** They do not participate while `engines.dsh` exists, but they take over the moment it is removed — differing ranges there are a trap, not a safety net.
3. **Never use `workspace:*`, an empty string, or a non-string** in `engines.dsh`: DSH does not translate `workspace:` ranges and treats the other two as unsatisfied, so any of them means a permanent refusal.
4. **Prove compatibility with evidence, not semver.** A host upgrade is a contract question: diff the packages this plugin imports, run a live smoke, and record the result in the README table. See [the 0.3.0 strategy note](design/2026-12-13-dsh-compat-strategy.zh.md).
