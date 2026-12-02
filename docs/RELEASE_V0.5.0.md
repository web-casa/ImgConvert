<!-- SPDX-License-Identifier: Apache-2.0 -->

# v0.5.0 cross-platform release

`v0.5.0` delivers ImgConvert's complete migration to the pure-Rust GPUI desktop shell (`apps/gpui`), removing the legacy Tauri/WebView runtime across macOS, Linux, and Windows while publishing the Chrome/Edge MV3 browser extension archives alongside the direct desktop installers.

## Windows SmartScreen Notice

Windows direct installers (`MSI` and `NSIS` `.exe` for `x64` and `arm64`) are intentionally **unsigned** and may trigger a **Microsoft Defender SmartScreen** warning on first run. Verify downloaded files against the merged `SHA256SUMS` manifest attached to this release before running them; trusted Microsoft-signed distribution on Windows is provided separately through the Microsoft Store MSIX channel.

## Product and platform changes

- **Pure-Rust GPUI desktop shell**: Converges desktop builds onto GPUI (`gpui-kit 0.12.0`, 9 interface locales) with persisted window state, sleep inhibition during active batches, standard macOS application/edit/window menus, and updated input/output safety checks.
- **macOS (`arm64` and `x64`)**: Adds Developer ID signed, Apple-notarized, stapled DMG installers targeting macOS `12.0+` on both Apple Silicon and Intel `x86_64`, including a pre-window Metal availability guard and ImageIO HEIC read-only import.
- **Windows (`x64` and `arm64`)**: Builds with a static MSVC C runtime (`MultiThreaded`) so direct installers run on clean Windows 11 systems without external `vcruntime140.dll`, ships bilingual (`en-US` and `zh-CN`) MSI plus NSIS installers, and fixes NSIS uninstall `HKCU` cleanup.
- **Linux (`amd64` and `arm64`)**: Ships `.deb`, `.rpm`, and Ubuntu `22.04` (`GLIBC_2.35` baseline) AppImage packages with bundled XKB shared libraries (`libxkbcommon-x11`, `libxcb-xkb`, `libxkbcommon`), dynamic Vulkan preflight (supporting hardware GPUs and `llvmpipe`), and signed `amd64` AppImage `latest-v2.json` updater metadata.
- **Image engine and Web/extension workspaces**: Upgrades Rust toolchain (`1.100.1`), native codecs, and `hayro` PDF rasterization (with tiled rendering past single-pass dimension bounds), and bundles the MV3 browser extension packages (`imgconvert-chrome-mv3-0.3.4.zip` and `imgconvert-edge-mv3-0.3.4.zip`).

## Release policy

- Every public GitHub Release must include verified direct packages for Linux (`amd64`/`arm64`), macOS (`x64`/`arm64`), and Windows (`x64`/`arm64`), both MV3 browser extension archives, Linux `latest-v2.json` updater metadata/signatures, trusted release evidence manifests, and a verified merged `SHA256SUMS`.
- Mac App Store PKG, Microsoft Store MSIX, Snap Store, and Flathub packages are independent distribution channels and do not replace GitHub direct-download installers.
