<!-- SPDX-License-Identifier: Apache-2.0 -->

# GitHub Actions Cost Policy

The repository is public, so the standard GitHub-hosted runners used by these
workflows are free. The policy is to use only those free standard labels:

- `ubuntu-24.04` (x86_64)
- `ubuntu-24.04-arm` (arm64)
- `ubuntu-22.04` (x86_64 release compatibility baseline)
- `ubuntu-22.04-arm` (arm64 release compatibility baseline)
- `windows-latest`
- `windows-11-arm`
- `macos-15`
- `macos-15-intel`

Larger runners are not allowed. `pnpm run ci:cost:check` verifies that every
workflow is dispatchable, never schedules recurring jobs, never uses larger
runner labels, pins every GitHub Action to a full 40-character commit SHA, and
keeps the workflows below in their expected shape.

## Default behavior

- **`CI` (`ci.yml`)** runs automatically on `main` pushes and pull requests:
  - `changes` (`ubuntu-24.04`): path-scope detection so macOS pixel regression
    only runs when GPUI/rendering paths change (or on manual dispatch with
    `platform_checks=true`).
  - `frontend` (`ubuntu-24.04`): runs `pnpm run quality:frontend` (root TS
    tooling, `packages/*`, `web-app` + PWA verify, `website`, `browser-extension`,
    assembled static web release verification, `docs-site` i18n, ESLint,
    Prettier, Knip, and Vitest).
  - `rust-core` (`ubuntu-24.04`): format, Clippy, tests, Xvfb clipboard smoke,
    and vendored `arboard` URI regression tests for the root Rust workspace
    (`imgconvert-core`, `imgconvert-platform`, `imgconvert-backend`).
  - `rust-gpui` (`ubuntu-24.04`): checks the separate `apps/gpui` workspace
    (format, Clippy with `--locked`, headless Kit UI tests, updater interop
    tests) with a commit-pinned `Swatinem/rust-cache` (`ubuntu-gpui-shell`).
  - `gpui-pixels-macos` (`macos-15`): path-filtered macOS visual/pixel
    regression check for `apps/gpui`, cached under `macos-gpui-pixels`.
  - `fuzz-corpus` (`ubuntu-24.04`): deterministically compiles and replays all
    six fuzz targets (`imgconvert-core` decode/convert/metadata plus
    `imgconvert-backend` external codec manifest, import scanner, and PDF
    document targets) via `pnpm run fuzz:ci`, cached under
    `ubuntu-fuzz-corpus`.
  - `backend-windows-heic` (`windows-latest`): runs on `main` pushes or when
    dispatched with `platform_checks=true`.
  - `security` (`ubuntu-24.04`): runs `docs:check`, `architecture:check`,
    `ci:cost:check`, `release:linux:markets:check`, `release:flatpak:verify`,
    `release:platform:check`, `cargo deny check bans sources advisories licenses`
    for both the root workspace and `apps/gpui`, and `audit:rust`.
- **`GPUI Probe` (`gpui-probe.yml`)** is manual-only: builds `apps/gpui` on the
  six free standard runners (Ubuntu x86_64/arm64, macOS arm64/Intel, Windows
  x64/ARM64), launches each binary with the perf probe, requires the `ready`
  mark, scans macOS binaries for private symbols, and optionally runs
  `updater_compatibility=true` Linux updater SDK interop checks.
- **`Linux Release` (`release-linux.yml`)** builds GPUI `.deb`, `.rpm`, and
  AppImage on `ubuntu-22.04` and `ubuntu-22.04-arm` automatically on `v*` tag
  pushes (keeping `GLIBC_2.35` AppImageHub compatibility). Docker install/runtime
  smoke is opt-in on manual dispatch (`docker_smoke=false` by default) and
  required on tag builds.
- **`Linux Release Assets Finalize` (`linux-release-assets-finalize.yml`)** is a
  manual-only `ubuntu-22.04` job run from the default branch. It downloads the
  verified `release-linux.yml` tag-build artifacts, validates checksums and
  provenance, writes `imgconvert-release-evidence-linux-*` (90-day retention),
  and attaches assets to the existing draft Release via
  `scripts/append-github-release-assets.mjs`.
- **`Windows Release` (`windows-release.yml`)** builds intentionally unsigned
  GPUI MSI and NSIS installers on `windows-latest` (`x64`) and `windows-11-arm`
  (`arm64`) on `v*` tag pushes (or manual dispatch), executes real install/launch
  conversion smoke (`pnpm run release:windows:install-smoke`), and uploads
  per-architecture release bundles + checksums.
- **`Windows Release Assets Finalize` (`windows-release-assets-finalize.yml`)**
  is a manual-only `ubuntu-22.04` job run from the default branch. It verifies
  the tag-triggered `windows-release.yml` x64/arm64 artifacts, generates
  `imgconvert-release-evidence-windows-*` (90-day retention), and appends the
  installers and refreshed `SHA256SUMS` to the draft Release.
- **`Windows Smoke` (`windows-smoke.yml`)** is a manual-only `x64`/`arm64`
  matrix on `windows-latest` and `windows-11-arm` for unsigned direct installer
  builds and install smokes.
- **`Windows Store Release` (`windows-store-release.yml`)** is a manual-only
  `x64`/`arm64` production MSIX submission matrix using exact release tags,
  Partner Center identity defaults, `IMGCONVERT_DISABLE_EXTERNAL_CODECS=1`, and
  `IMGCONVERT_DISABLE_UPDATER=1`, verified through elevated sideload smoke and
  retaining the untouched `*.msix` artifact for 14 days.
- **`GPUI macOS DMG` (`gpui-macos-dmg.yml`)**, **`GPUI macOS MAS`
  (`gpui-macos-mas.yml`)**, and **`GPUI macOS GUI Smoke`
  (`gpui-macos-gui-smoke.yml`)** are manual-only workflows on `macos-15` and
  `macos-15-intel`. Direct DMG builds sign and submit asynchronously to Apple
  notarization, saving pending DMGs + receipts without holding runners open.
- **`macOS Notarization Finalize` (`macos-notarization-finalize.yml`)** is a
  manual-only `macos-15` / `macos-15-intel` job run from the default branch. It
  verifies Apple acceptance, staples and runs install smoke on the notarized
  DMG, records `imgconvert-release-evidence-macos-*` (90-day retention), and
  attaches it to the draft Release.
- **`Browser Extension Release Assets Finalize`
  (`browser-extension-release-assets-finalize.yml`)** is a manual-only
  `ubuntu-22.04` job run from the default branch. It checks out the immutable
  release tag in a detached worktree, runs `extension:check` and
  `extension:zip`, builds `imgconvert-chrome-mv3-<extVersion>.zip` and
  `imgconvert-edge-mv3-<extVersion>.zip`, records
  `imgconvert-release-evidence-extensions-*` (90-day retention), and appends
  them to the draft Release.
- **`Updater Release` (`release-updater.yml`)** is manual-only. Its read-only
  build job signs the GPUI Linux AppImage with `minisign`, runs Vulkan/X11 and
  AUR Docker smokes, and generates `latest-v2.json` (never overwriting legacy
  `latest.json`). A separate `publish-release` job creates the **draft**
  GitHub Release (never `--draft=false`) and records
  `imgconvert-release-evidence-updater-*` (90-day retention).
- **`GitHub Release Publish` (`github-release-publish.yml`)** is the single
  manual-only workflow allowed to flip a draft Release to published
  (`--draft=false`). It runs from the default branch, defaults to
  `dry_run=true`, verifies all five evidence groups (Linux, macOS, Windows,
  Updater, Browser Extensions), checks the complete asset set and merged
  `SHA256SUMS` via `scripts/verify-github-release-publication.mjs`, and re-checks
  the draft snapshot immediately before `gh release edit`.
- **`Snap Store Release` (`snap-store-release.yml`)** and **`Snap Store
  Metadata` (`snap-store-metadata.yml`)** are manual-only on `ubuntu-24.04` /
  `ubuntu-24.04-arm`, building strict `core24` snaps with GPU/Mesa conversion
  smoke and publishing only when `publish_snap=true` and `SNAP_STORE_LOGIN` are
  configured.
- **`Publish Privacy Policy` (`pages.yml`)** runs on `pages/**` updates (only
  when GitHub Pages is enabled) or manual dispatch.

## Ubuntu native dependency bootstrap

All Ubuntu CI and release jobs that need native build packages (`ci.yml`,
`release-linux.yml`, `release-updater.yml`, and `snap-store-metadata.yml`) use
the shared `scripts/ci-install-apt-packages.sh` bootstrap. Its `apt-get update`
work is bounded to three 180-second attempts with a short backoff, and package
install is bounded to ten minutes. When `GITHUB_ACTIONS=true` and
`RUNNER_ENVIRONMENT=github-hosted`, if the hosted Ubuntu image's
`apt-mirrors.txt` points to the unavailable Azure archive host, the bootstrap
temporarily switches to `archive.ubuntu.com` for that invocation and restores
the original file on exit (failing if restoration fails).

## Local checks

Run the static guardrail after changing workflows:

```bash
pnpm run ci:cost:check
```

Use [`RELEASE_QA.md`](RELEASE_QA.md) with these workflows for the actual
architecture, installation, image-corpus, updater, and store-device acceptance
record. A green hosted-runner job alone is not release approval.

Before deciding whether to run packaging or publishing jobs, run the read-only
release readiness report:

```bash
pnpm run release:readiness
```

Before publishing a GitHub Release, run the stricter local gate:

```bash
pnpm run release:readiness:github:ready
```
