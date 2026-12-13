# dsh-sub2api-sync

[![Release](https://github.com/Shuai-S/dsh-sub2api-sync/actions/workflows/release.yml/badge.svg)](https://github.com/Shuai-S/dsh-sub2api-sync/actions/workflows/release.yml)
[![npm (canonical)](https://img.shields.io/npm/v/%40mangoc/dsh-sub2api-sync?label=npm%40mangoc)](https://www.npmjs.com/package/@mangoc/dsh-sub2api-sync)
[![npm (alias)](https://img.shields.io/npm/v/dsh-sub2api-sync?label=npm%20alias)](https://www.npmjs.com/package/dsh-sub2api-sync)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

**中文说明：[README.zh.md](README.zh.md)**

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin that syncs one [sub2api](https://github.com/Wei-Shaw/sub2api) instance's groups, relay keys, and models into `dsh-llm-pi-ai` provider routes — log in once, integrate automatically, keep syncing.

## Highlights

- **Panel-driven login** — panel email/password (+TOTP); the web OAuth + PKCE channel lands once sub2api deploys its OAuth endpoints.
- **Keys-driven sync** — tick one or many relay keys from the panel's Keys card (cross-group); **one key becomes one provider** under a stable route name `sub2api-<10-hex>` that leaks no key ordering.
- **Model experience** — model catalog from instance discovery, enriched from the models.dev directory (display names, context windows, image input, reasoning efforts) with a bundled offline snapshot fallback.
- **Secrets stay secret** — panel tokens, passwords, and relay keys live only in the harness credential store; never in settings, logs, or sessions.
- **Bilingual UI** — full zh/en settings card and plugin config card.
- **Coexists cleanly** — the community plugin `GodD6366/dsh-sub2api` can stay installed; route names and credential references do not collide.

**Requirements**: DSH ≥ 0.2.0-rc.2 (declared as `engines.dsh: >=0.2.0-rc.2` — **deliberately without an upper bound**, so no future host release can make the plugin vanish just by bumping its version) · Node ≥ 22.19 · a sub2api panel account that can read relay key plaintext (admin).

**Host compatibility** — built and typechecked against DSH **0.2.2-rc.5**; the same build runs on **0.2.1-rc.4** and **0.3.0-rc.1**:

| DSH host | evidence |
|---|---|
| 0.2.0-rc.2 – 0.2.1-rc.5 | build + typecheck + 365 tests green (0.2.1-rc.4 verified byte-identical `lib/` output) |
| 0.2.3-alpha.4 | ✅ the version this host runs: smoke `status` → 200; the OAuth callback lands on the plugin's own loopback listener (200 `Authorization complete`, `oauth/status` reports `signedIn`), while the same request to the Host route still answers 403 |
| 0.2.2-rc.1 | green apart from host removals this release no longer relies on |
| 0.2.2-rc.2 – 0.2.2-rc.5 | ✅ since 0.4.1: the host dropped `useAnchoredPosition`, so panel placement is now plugin-owned |
| 0.3.0-rc.1 | ✅ since 0.5.0: host API surface is unchanged (12 packages with byte-identical `src`, all 9 primitives exports present, all 7 slot names unchanged, identical frontend loader bundle); live smoke — bundle loads, `/plugins/dsh-sub2api-sync/status` → 200 |
| 0.3.0 final & later 0.3.x | admitted by `engines.dsh` (floor only, no ceiling). No live smoke yet — 0.3.0 final is not published. The CI host matrix that should catch a future contract regression is still pending (P2 in [the 0.3.0 strategy note](docs/design/2026-12-13-dsh-compat-strategy.zh.md)) |

Why no upper bound: DSH's own admission check is all-or-nothing — an unsatisfied `engines.dsh` skips the whole bundle and the plugin silently disappears from the UI. A range ceiling therefore turns "maybe half-compatible" into "definitely unusable". The floor is what the plugin actually needs; anything above it is a contract question, answered by evidence rather than by semver.

## Install

Four equivalent channels — all ship the built `lib/`, no local build needed.

**npm** — two names, same code, same version (scoped canonical + unscoped alias):

```sh
dsh plugin --profile web add @mangoc/dsh-sub2api-sync
# or
dsh plugin --profile web add dsh-sub2api-sync
```

**GitHub Releases** — a stable-name tarball that always points to the latest release:

```sh
dsh plugin --profile web add https://github.com/Shuai-S/dsh-sub2api-sync/releases/latest/download/dsh-sub2api-sync.tgz
```

**From source** — pnpm runs the `prepare` build on git dependencies (needs a local toolchain):

```sh
dsh plugin --profile web add github:Shuai-S/dsh-sub2api-sync#path:packages/llm/sub2api-sync
```

After installing, restart the app or toggle the plugin off/on; failed entries are not retried automatically.

## Usage

1. Click **Connect panel** in the settings card (or the detail page's connect card), enter the instance URL (e.g. `https://cn.api.nexarelay.com`) plus panel credentials (TOTP supported; the password is stored in the credential store).
2. The **Keys** card lists the instance's relay keys — tick one or many (cross-group), or create a new key inline.
3. Hit **Sync selected (N)** — the engine builds **one provider per key**, discovers models, and writes routes into `llm-pi-ai.providers`.
4. Models become selectable on the next request; the sync report supports per-entry removal (local routes and credentials only, the panel is never called).

Full manual: [packages/llm/sub2api-sync/README.zh.md](packages/llm/sub2api-sync/README.zh.md) · [English](packages/llm/sub2api-sync/README.md)

## Repository layout

| Path | Contents |
|---|---|
| `packages/llm/sub2api-sync/` | The plugin package: server half (`src/`), client UI (`src/client/`), tests, locale, offline model snapshot |
| `docs/design/` | Design notes: Phase 1 sync engine, client UI rev.5, OAuth provider |
| `.github/workflows/release.yml` | Tag-driven dual-channel release (GitHub Release + npm dual publish) |

## Development

```sh
pnpm install   # installs deps and runs the prepare build
pnpm check     # typecheck + tests + build
dsh plugin --profile web add ./packages/llm/sub2api-sync
```

`dsh plugin add` only symlinks local directories — build first (`pnpm build`), or the plugin never activates.

## Release (maintainers)

1. Bump `version` in `packages/llm/sub2api-sync/package.json`.
2. Commit, then `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. CI runs checks, packs **both published names** (scoped canonical + unscoped alias — the plugin identity is injected per variant), attaches the stable-name tarball to the GitHub Release, and publishes to npm.

> The first publish of a brand-new package name parks in npm's **Staged Packages** queue — confirm it once on npmjs.com; later releases go straight through.

Manual dual publish: [packages/llm/sub2api-sync/README.md](packages/llm/sub2api-sync/README.md).

## License

[MIT](LICENSE)
