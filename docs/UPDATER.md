<!-- SPDX-License-Identifier: Apache-2.0 -->

# GPUI Direct Updater Release (`latest-v2.json`)

Starting with the `0.4.x` GPUI desktop shell (`apps/gpui`), direct-channel
updates use the GPUI `latest-v2.json` manifest hosted on GitHub Releases and
cryptographic `minisign` signatures:

```text
https://github.com/web-casa/ImgConvert/releases/latest/download/latest-v2.json
```

> **Retired legacy channel**: The `0.3.x` Tauri v2 updater (`latest.json` and
> `tauri signer`) has been retired along with `src-tauri/`. `release-updater.yml`
> and `scripts/gpui-updater-manifest.mjs` explicitly refuse to overwrite or emit
> `latest.json` so legacy `0.3.x` installations are never broken by `0.4.x`
> assets.

## Channel scope

- **Linux AppImage (direct channel)**: automatic in-app update via the GPUI
  `updater` Cargo feature (enabled by default in direct builds) using
  `latest-v2.json` and `minisign` verification.
- **macOS direct DMG (`x64`/`arm64`) & Windows direct MSI/NSIS (`x64`/`arm64`)**:
  direct GitHub Release downloads without an in-app auto-updater; the app shows
  manual update guidance where applicable.
- **Store / managed channels (Mac App Store, Microsoft Store MSIX, Flathub,
  Snap Store, AUR)**: updates are managed exclusively by each store/package
  manager. Store and sandbox builds compile with `--no-default-features` and
  `IMGCONVERT_DISABLE_UPDATER=1`, removing updater UI and network calls
  completely.
- **`.deb` / `.rpm`**: manual GitHub Release downloads; never modified in-place
  by the AppImage updater.

## Signing keys and secrets

Generate or manage a `minisign` Ed25519 signing key pair on a trusted offline
machine (the key format is wire-compatible with existing Tauri/Minisign keys):

```bash
minisign -G -p ~/.imgconvert/imgconvert-updater.pub -s ~/.imgconvert/imgconvert-updater.key
```

Repository secrets (preferred `IMGCONVERT_*` names; legacy `TAURI_*` fallbacks
remain accepted by `scripts/release-linux-updater.mjs` when the primary variable
is unset):

- `IMGCONVERT_UPDATER_PUBKEY` (fallback: `TAURI_UPDATER_PUBKEY`): public key
  string embedded at compile time when building updater-enabled AppImages.
- `IMGCONVERT_SIGNING_PRIVATE_KEY` (fallback: `TAURI_SIGNING_PRIVATE_KEY`): raw
  or base64-wrapped Minisign secret key text used only inside the signing build
  job.
- `IMGCONVERT_SIGNING_PRIVATE_KEY_PASSWORD` (fallback:
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`): optional passphrase if the key is
  encrypted.

Never commit private keys into the repository.

## `latest-v2.json` manifest contract

`node scripts/gpui-updater-manifest.mjs <input.json> <output/latest-v2.json>`
writes a new manifest and refuses to overwrite an existing file. It enforces:

- Explicit per-platform `format` (e.g., `"appimage"`)
- OS-keyed `minimum_system_version` map (cannot lower macOS `12` or Windows
  `10.0.18362`; Linux compares the numeric kernel version and separately
  requires a hardware Vulkan 1.3 device)
- Credential-free HTTPS URLs without query strings
- Valid Minisign signature metadata binding timestamp, filename, version,
  target, and format (`timestamp:<ts>\tfile:<name>\tversion=<ver>\ttarget=<target>\tformat=appimage`)

Example payload:

```json
{
  "version": "0.4.0",
  "minimum_system_version": {
    "linux": "5.4",
    "macos": "12",
    "windows": "10.0.18362"
  },
  "platforms": {
    "linux-x86_64": {
      "format": "appimage",
      "url": "https://github.com/web-casa/ImgConvert/releases/download/v0.4.0/ImgConvert-0.4.0-x86_64.AppImage",
      "signature": "<BASE64_MINISIGN_SIGNATURE>"
    }
  }
}
```

## Runtime behavior in GPUI (`apps/gpui`)

Automatic Linux AppImage updating activates only when ALL of the following hold:

1. Built with the `updater` feature enabled and without
   `IMGCONVERT_DISABLE_UPDATER=1`.
2. Both compile-time `IMGCONVERT_UPDATER_ENDPOINT` (HTTPS ending in
   `/latest-v2.json`) and `IMGCONVERT_UPDATER_PUBKEY` are set.
3. Running from an AppImage (`APPIMAGE` / `APPDIR` environment present).

Safety invariants:

- Opening the update UI never starts a network request automatically; check,
  download, and install are explicit user actions.
- Unknown host versions or missing manifest metadata fail closed.
- Downloads are bounded to 512 MiB and cryptographically verified against the
  compiled public key before the Install action appears.
- The signed payload must be a raw type-2 AppImage matching the running
  architecture.
- Installation flushes settings, refuses to proceed while a conversion batch is
  active, writes and `fsync`s a sibling temporary file, and atomically replaces
  the AppImage without force-quitting the app.

## Local signed Linux AppImage build & verification

```bash
export IMGCONVERT_UPDATER_ENDPOINT="https://github.com/web-casa/ImgConvert/releases/latest/download/latest-v2.json"
export IMGCONVERT_UPDATER_PUBKEY="$(cat ~/.imgconvert/imgconvert-updater.pub)"
export IMGCONVERT_SIGNING_PRIVATE_KEY="$(cat ~/.imgconvert/imgconvert-updater.key)"
export IMGCONVERT_SIGNING_PRIVATE_KEY_PASSWORD=""

pnpm run release:linux:updater
pnpm run release:updater:signature:verify
```

`scripts/release-linux-updater.mjs`:

1. Builds and scrubs the GPUI Linux AppImage with the compile-time updater
   endpoint and public key embedded.
2. Signs the final scrubbed AppImage with `minisign` (`0.12`) and writes the
   adjacent `.sig` file and `latest-v2.json`.
3. `pnpm run release:updater:signature:verify` runs
   `tools/updater-signature-verifier` to cryptographically verify every staged
   AppImage against its `.sig`, `latest-v2.json`, and `IMGCONVERT_UPDATER_PUBKEY`.

## GitHub Actions (`release-updater.yml`)

`release-updater.yml` is manual-only (`workflow_dispatch`) and enforces strict
separation of privileges:

- **`linux-updater` job** (`contents: read`, `persist-credentials: false`):
  - Must run from the default branch against an immutable verified release tag
    (`scripts/verify-release-tag.mjs`).
  - Builds, scrubs, and signs the Linux AppImage with `minisign`, runs Vulkan
    probe (`IMGCONVERT_VULKAN_PROBE_ONLY=1`), Xvfb conversion smoke, and AUR
    Docker install smoke (`release:aur:verify:docker -- --install-smoke`).
  - Cryptographically verifies signatures via `pnpm run release:updater:signature:verify`.
  - Never creates or edits a GitHub Release.
- **`publish-release` job** (`if: inputs.publish_release`, `contents: write`,
  no access to `IMGCONVERT_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY`):
  - Shares the per-tag `github-release-assets-<tag>` concurrency group.
  - Re-verifies checksums, asset basename uniqueness, `latest-v2.json`, and the
    staged AppImage signature using `tools/updater-signature-verifier`.
  - Records `imgconvert-release-evidence-updater-<tag>` (90-day retention) via
    `scripts/github-release-evidence.mjs`.
  - Creates the GitHub Release strictly as a **draft**
    (`gh release create ... --draft --verify-tag`) and refreshes merged
    `SHA256SUMS`. It can never flip `--draft=false`; final publication happens
    only through `github-release-publish.yml` once all desktop platforms and
    browser extensions are attached and verified.

## Linux SDK interoperability smoke

Run `node scripts/smoke-gpui-updater-compat.mjs` on native Linux `x86_64` or
`aarch64` (or dispatch `gpui-probe.yml` with `updater_compatibility=true`) to
exercise real ephemeral Minisign keys, a loopback `latest-v2.json` server, and
`tools/gpui-updater-interop` against signed type-2 AppImages. Ephemeral keys are
destroyed immediately and never uploaded.
