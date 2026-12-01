<!-- SPDX-License-Identifier: Apache-2.0 -->

# ImgConvert GPUI Desktop Shell

Primary native desktop shell for ImgConvert (`0.4.x`), built in pure Rust on
[GPUI Kit](https://gpui-kit.com) (`gpui-kit = "=0.12.0"`) and the shared
`imgconvert-backend` → `imgconvert-platform` → `imgconvert-core` crates. It is
maintained as a separate Cargo workspace (`apps/gpui/Cargo.toml`) with its own
`Cargo.lock` and `deny.toml` so the root library crates (`imgconvert-core`,
`imgconvert-platform`, `imgconvert-backend`), fuzz targets, and CLI tools never
pull GUI dependencies in.

## Workspace layout (8 crates)

| Crate                              | Role                                                                                                                                                                                                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `crates/shell` (`imgconvert-gpui`) | `main`, native window, menus, key bindings, locale switch, headless smoke/perf-probe drivers, app lifecycle                                                                                                                                                     |
| `crates/shared`                    | Retained models (`QueueModel`, `BatchModel`, `SettingsModel`), service globals, progress bridge, file prompts, i18n strings (9 locales), Liquid Glass theme (`theme`), legal/license text embedding, perf probe                                                 |
| `crates/queue`                     | Import (drag-and-drop, native picker, recursive directory scan, clipboard paste), virtualized queue list, bounded thumbnail loading                                                                                                                             |
| `crates/workflow`                  | Full conversion settings form (`SettingsForm`: format, quality, output, policies, format parameters, presets, PDF import, resize, target size, metadata, appearance), start owner (`WorkflowPanel`), floating `ActionBar` (output folder, status, start/cancel) |
| `crates/preview`                   | Before/after comparison dialog for one queue item (backend preview workflow, reveal slider, stats, warnings)                                                                                                                                                    |
| `crates/diagnostics`               | Plugin & codec diagnostics dialog: HEIC providers, system codecs and external helpers, manifest search, manual helper selection                                                                                                                                 |
| `crates/impact`                    | Storage and environmental scenario dialog for one finished item or the batch (powered by `imgconvert-backend::environmental_impact`, aligned with `@imgconvert/environmental-impact`)                                                                           |
| `crates/app-settings`              | Application settings dialog: language/theme/appearance preferences, direct-channel `latest-v2.json` Linux AppImage updater UI, privacy notice, and embedded `THIRD_PARTY_LICENSES.md` viewer                                                                    |

Feature crates depend on `shared`; nothing depends on `shell`. Every crate
reaches GPUI through `gpui_kit` only. `scripts/check-architecture-guardrails.mjs`
enforces both rules.

## Localization

`crates/shared/locales/` ships **9 locales** (`en`, `zh-CN`, `zh-TW`, `ja`,
`ko`, `de`, `fr`, `es`, `pt-BR`) via `rust-i18n`, sharing one global locale
state across GPUI Kit components and ImgConvert strings.

## Build and test

```bash
cd apps/gpui
cargo +1.100.1 fmt --all --check
cargo +1.100.1 clippy --workspace --all-targets --locked -- -D warnings
cargo +1.100.1 test --workspace --locked -- --test-threads=1
cargo +1.100.1 run --release -p imgconvert-gpui
```

- **Linux build deps**: `libxkbcommon-dev libxkbcommon-x11-dev libwayland-dev libx11-xcb-dev libxcb1-dev libfontconfig1-dev libvulkan-dev` plus the root codec toolchain (`cmake`, `meson`, `ninja`, `nasm`).
- **macOS build deps**: Command Line Tools + codec toolchain; GPUI Kit enables `runtime_shaders`, so a full Xcode Metal toolchain is not required for local builds.
- **Windows build deps**: MSVC Build Tools / `clang-cl` (ARM64) + codec toolchain (`cmake`, `meson`, `ninja`, `nasm`).
- **Store / sandbox builds** (Mac App Store, Microsoft Store MSIX, Flathub, Snap): compile with `--no-default-features` and `IMGCONVERT_DISABLE_EXTERNAL_CODECS=1` + `IMGCONVERT_DISABLE_UPDATER=1`.

## Packaging & distribution

Direct and store packaging all target `apps/gpui` (`imgconvert-gpui`):

- **Linux**: `.deb`, `.rpm`, AppImage (`pnpm run release:linux`), Linux AppImage `latest-v2.json` updater (`pnpm run release:linux:updater`), Flatpak (`packaging/flatpak/`), Snap (`snap/snapcraft.yaml`), AUR (`packaging/aur/`), AppImageHub.
- **macOS**: Developer ID signed & notarized DMG (`gpui-macos-dmg.yml` + `macos-notarization-finalize.yml`) and universal Mac App Store `.pkg` (`gpui-macos-mas.yml`).
- **Windows**: Intentionally unsigned direct MSI/NSIS installers (`pnpm run release:windows`, `windows-release.yml`) and Microsoft Store MSIX (`pnpm run release:windows:msix:pack`, `windows-store-release.yml`).

## Perf probe & headless smokes

The shell implements `IMGCONVERT_PERF_PROBE` (`docs/GPUI_BASELINE.md`),
`IMGCONVERT_PACKAGE_CONVERT_SMOKE=1` (packaged conversion smoke),
`IMGCONVERT_VULKAN_PROBE_ONLY=1` (Linux Vulkan readiness probe), and
`IMGCONVERT_SETTINGS_PATHS_SMOKE=1` (settings-path migration smoke):

```bash
IMGCONVERT_PERF_PROBE=1 \
IMGCONVERT_PERF_PROBE_IMPORT=~/imgconvert-bench/corpus-1k \
IMGCONVERT_PERF_PROBE_SCROLL=1 \
  target/release/imgconvert-gpui
```

```bash
pnpm run bench:desktop:baseline -- --app=apps/gpui/target/release/imgconvert-gpui --label=gpui
```

## Settings & compatibility

`SettingsModel` reads and writes the cross-platform `settings.json` (preserving
backward compatibility with existing `0.3.x` settings files under
`com.ivmm.imgconvert`; see `docs/GPUI_SETTINGS_PATHS.md`). Edits are debounced
(300 ms) and flushed on quit; the first GPUI write preserves a
`settings.json.pre-gpui` backup, and `instance.lock` prevents concurrent writes
between overlapping desktop instances.

## Theme

The shell uses the "Liquid Glass" design system (`crates/shared/themes/imgconvert-glass.json`,
light and dark) with application-owned glass tokens (`shared::theme`) following
the persisted `theme` (`system`/`light`/`dark`) and `reduceMotion` settings.
Feature code never holds raw colors: it reads `cx.theme()` and `cx.glass()`.

## Vendor patches & licenses

- Narrow GPUI / `arboard` source patches are tracked in [`docs/GPUI_PATCHES.md`](../../docs/GPUI_PATCHES.md) and [`vendor/arboard/IMGCONVERT_PATCHES.md`](../../vendor/arboard/IMGCONVERT_PATCHES.md).
- Embedded desktop license attribution is generated and checked via `pnpm run license:gpui` / `pnpm run license:gpui:verify` and documented in [`docs/GPUI_LICENSE_AUDIT.md`](../../docs/GPUI_LICENSE_AUDIT.md).
