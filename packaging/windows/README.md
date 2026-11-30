<!-- SPDX-License-Identifier: Apache-2.0 -->

# Windows Packaging

This directory defines the pure-GPUI (`0.4.0+`) Windows distribution surface for
both GitHub direct installers and Microsoft Store MSIX submissions.

## Direct Distribution (GitHub Release — Unsigned MSI + NSIS)

- Direct installers are built from `apps/gpui` (`imgconvert-gpui.exe` staged as
  `ImgConvert.exe`) via `scripts/package-windows-gpui.mjs` using pinned
  `cargo-packager 0.11.8`, SHA-256-verified WiX Toolset `3.14.1` (required for
  native `arm64` MSI), SHA-256-verified NSIS `3.09` + plugins, and our custom
  WiX v3 template [`main.wxs`](./main.wxs) (with a seamless native WiX 3.14.1
  `candle.exe`/`light.exe` fallback).
- Explicit direct-installer guardrails:
  - **Locked `v0.3.1` MSI `UpgradeCode`**:
    `ba075ad0-d952-596d-89cd-74db50d2c403` and `InstallScope="perMachine"`
    (`ALLUSERS=1`) so `v0.3.1` → `0.4.x` performs a clean in-place MajorUpgrade
    with zero duplicate Add/Remove Programs entries while preserving user
    `settings.json` and writing `settings.json.pre-gpui`.
  - **Downgrade protection**: `<MajorUpgrade AllowDowngrades="no" ... />`
    explicitly blocks downgrading over a newer installation.
  - **Pure GPUI (zero WebView2)**: no Edge WebView2 runtime bootstrapper or
    registry custom actions.
  - **Bilingual matrix**: WiX builds separate `en-US` and `zh-CN` MSI packages
    using [`wix/en-US.wxl`](./wix/en-US.wxl) and
    [`wix/zh-CN.wxl`](./wix/zh-CN.wxl); NSIS builds one current-user (`HKCU`)
    LZMA installer containing `English` and `SimpChinese` with
    `displayLanguageSelector: false`.
  - **Unsigned direct channel**: GitHub Release MSI/NSIS installers are
    intentionally unsigned (`AuthenticodeStatus = NotSigned`). They must pass
    MSI Property table checks (`scripts/check-windows-msi-properties.mjs`),
    real install & conversion smoke (`scripts/smoke-windows-installers.mjs`),
    be covered by the merged `SHA256SUMS`, and carry a visible SmartScreen
    warning. Trusted Windows signing is provided only by Microsoft Store for
    accepted MSIX submissions; the repository does not store Partner Center
    credentials.

Local preflight from any host:

```bash
pnpm run release:windows:direct:check
pnpm run release:windows:check
pnpm run release:windows:smoke -- --allow-non-windows --skip-convert-smoke
node scripts/package-windows-gpui.mjs --allow-non-windows --arch=x64
node scripts/package-windows-gpui.mjs --allow-non-windows --arch=arm64
```

Runtime smoke and direct installer build on Windows:

```powershell
pnpm run release:windows:smoke
pnpm run release:windows
pnpm run release:windows:verify
pnpm run release:windows:install-smoke
```

In-place upgrade smoke from a baseline `v0.3.1` MSI:

```powershell
node scripts/smoke-windows-installers.mjs --profile=release --bundles=msi --upgrade-from-msi=path\to\ImgConvert_0.3.1_x64_en-US.msi
```

## GitHub Actions Direct Release Workflows

- **`.github/workflows/windows-release.yml`**: tag-triggered (`v*`) and manually
  dispatchable on free standard `windows-latest` (`x64`) and `windows-11-arm`
  (`arm64`) runners. Builds GPUI unsigned MSI + NSIS installers, validates the
  bilingual matrix (`scripts/windows-release-assets.mjs`) and MSI Property
  table (`scripts/check-windows-msi-properties.mjs`), runs real install +
  conversion + settings-path smoke (`scripts/smoke-windows-installers.mjs`),
  generates per-arch `SHA256SUMS`, and uploads
  `imgconvert-windows-<arch>-release`.
- **`.github/workflows/windows-release-assets-finalize.yml`**: manual
  default-branch finalizer sharing `github-release-assets-<tag>` concurrency.
  Validates a completed tag-push `Windows Release` run, verifies per-arch
  `SHA256SUMS` and the 6-file bilingual matrix, records independent `windows`
  release evidence (`scripts/github-release-evidence.mjs`, 90-day artifact),
  and appends verified installers to the draft GitHub Release via
  `scripts/append-github-release-assets.mjs`.
- **`.github/workflows/windows-smoke.yml`**: manual-only pre-release smoke
  matrix on `windows-latest` and `windows-11-arm`. Supports `build_direct`,
  `install_smoke`, and `store_msix` (`ImgConvert.DevSmoke`). It does not expose
  any direct-signing input.

## Microsoft Store Channel (MSIX)

Microsoft Store is the only trusted signed Windows channel. The Store package
uses [`msix/AppxManifest.xml.template`](./msix/AppxManifest.xml.template) with:

- `TargetDeviceFamily Name="Windows.Desktop" MinVersion="10.0.18362.0" MaxVersionTested="10.0.26100.0"`
  (aligned with the GPUI Direct3D 11/12 OS floor).
- Multilingual `<Resource Language="..." />` entries matching all 9 GPUI
  locales, compiled into a monolithic `resources.pri` via `makepri.exe` using
  [`msix/strings.json`](./msix/strings.json).
- Restricted capability `runFullTrust`. Partner Center identity defaults are
  committed in `scripts/prepare-windows-msix-release.mjs`
  (`53660AlanM.ImgConvert`, `CN=84AC3716-04E0-4D67-8951-0D3E51674CA0`, `AlanM.`,
  Store ID `9P1BWD965DBX`).

Store candidate builds must compile with `IMGCONVERT_DISABLE_EXTERNAL_CODECS=1`,
`IMGCONVERT_DISABLE_UPDATER=1`, and `--no-default-features` so external codec
discovery and the in-app updater are compiled out:

```powershell
$env:IMGCONVERT_DISABLE_EXTERNAL_CODECS = "1"
$env:IMGCONVERT_DISABLE_UPDATER = "1"
$env:WINDOWS_STORE_VERSION = "1.0.0.0"
pnpm run release:windows:store:check
pnpm run release:windows:msix:prepare
pnpm run release:windows:msix
pnpm run release:windows:msix:smoke
```

`release:windows:msix:smoke` signs only a temporary copy with an ephemeral
self-signed certificate matching the package publisher, sideloads it, runs the
4-format conversion smoke, and runs packaged `Invoke-CommandInDesktopPackage`
virtualization path verification (`IMGCONVERT_SETTINGS_PATHS_SMOKE=1`) to confirm
that `settings.json`, `settings.json.pre-gpui`, `instance.lock`, and
`pending-writes/` (`write_journal`) stay in one consistent storage domain
(`LocalCache\Roaming` under AppX VFS) with zero split-brain. See
[`docs/GPUI_SETTINGS_PATHS.md`](../../docs/GPUI_SETTINGS_PATHS.md).

Windows HEIC remains decode-only by product policy via WIC runtime detection of
Microsoft HEIF/HEVC Image Extensions (`system-wic`). Optional free HEIC helpers
remain separately distributed and are never bundled into the main Store MSIX.
