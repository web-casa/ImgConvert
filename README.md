<div align="center">
  <img
    src="assets/brand/icons/128x128.png"
    width="96"
    height="96"
    alt="ImgConvert app icon"
  >
  <h1>ImgConvert</h1>
  <p><strong>A local-first, cross-platform batch image converter, compressor, and PDF rasterizer</strong></p>
  <p>Drag and drop · PDF page export · Batch processing · No file uploads by default</p>
  <p><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>
  <p>
    <a href="https://github.com/web-casa/ImgConvert/releases/latest">
      <img
        alt="Latest release"
        src="https://img.shields.io/github/v/release/web-casa/ImgConvert?label=release"
      >
    </a>
    <a href="https://github.com/web-casa/ImgConvert/actions/workflows/ci.yml">
      <img
        alt="CI status"
        src="https://img.shields.io/github/actions/workflow/status/web-casa/ImgConvert/ci.yml?label=CI"
      >
    </a>
    <a href="LICENSE">
      <img
        alt="Apache-2.0 license"
        src="https://img.shields.io/badge/license-Apache--2.0-blue.svg"
      >
    </a>
    <a href="apps/gpui/README.md">
      <img alt="Rust GPUI 0.4" src="https://img.shields.io/badge/Desktop-Rust%20%2B%20GPUI-CE422B?logo=rust&logoColor=white">
    </a>
    <a href="web-app/README.md">
      <img
        alt="Web & MV3 Extension"
        src="https://img.shields.io/badge/Web%20%26%20Extension-Svelte%205%20%2B%20WASM-FF3E00?logo=svelte&logoColor=white"
      >
    </a>
  </p>
  <p>
    <a href="https://github.com/web-casa/ImgConvert/releases/latest">
      <strong>Download the latest release</strong>
    </a>
    · <a href="docs/ROADMAP.md">Roadmap</a>
    · <a href="docs/ENGINE.md">Architecture</a>
    · <a href="PRIVACY.en.md">Privacy</a>
  </p>
</div>

<p align="center">
  <a href="docs/assets/screenshots/main-workspace.png">
    <img
      src="docs/assets/screenshots/main-workspace.png"
      width="100%"
      alt="ImgConvert batch conversion workspace"
    >
  </a>
</p>
<p align="center">
  <sub>Batch imports, per-file format overrides, compression settings, and progress in one workspace.</sub>
</p>

> [!NOTE]
> The latest GitHub Release is **v0.3.1**, with signed/notarized macOS DMGs,
> checksum-verified unsigned Windows x64/arm64 MSI and NSIS packages, Linux amd64/arm64 direct
> packages, and signed Linux x86_64 updater metadata. Snap Store independently provides Linux amd64
> and arm64 builds on its stable channel.

## Downloads

| Platform            | Package                                                                           | Status                                               |
| ------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------- |
| macOS arm64 / x64   | [DMG][latest-release]                                                             | Signed, notarized, and published                     |
| Windows x64 / arm64 | NSIS EXE, English/Chinese MSI                                                     | Unsigned direct packages; checksum verified          |
| Linux amd64 / arm64 | [GitHub packages][latest-release] / [Snap Store](https://snapcraft.io/imgconvert) | `.deb`, RPM, and AppImage published; Snap stable     |
| Web app             | [imgconvert.web.casa/convert/](https://imgconvert.web.casa/convert/)              | Local in-browser WASM converter (`web-app/`)         |
| Browser extension   | Chrome / Edge MV3 (`browser-extension/`)                                          | Browser-extension Release ZIPs are not yet published |
| Microsoft Store     | MSIX                                                                              | x64 in Partner Center; arm64 pending                 |
| Mac App Store       | MAS package                                                                       | Pending validation and review                        |

> [!WARNING]
> GitHub Release Windows EXE/MSI packages are intentionally not Authenticode-signed
> and may trigger Microsoft Defender SmartScreen. Verify them against the release's
> merged `SHA256SUMS`. Trusted signed Windows distribution is available only through
> Microsoft Store after Store acceptance.

## Interface preview

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/assets/screenshots/format-picker.png">
        <img
          src="docs/assets/screenshots/format-picker.png"
          width="100%"
          alt="Per-file output format picker"
        >
      </a>
    </td>
    <td width="50%" valign="top">
      <a href="docs/assets/screenshots/plugin-diagnostics.png">
        <img
          src="docs/assets/screenshots/plugin-diagnostics.png"
          width="100%"
          alt="HEIC provider and system codec diagnostics"
        >
      </a>
    </td>
  </tr>
  <tr>
    <td align="center"><sub>Override the output format for one file without affecting the rest of the queue.</sub></td>
    <td align="center"><sub>See the active HEIC provider, system capabilities, and licensing boundary.</sub></td>
  </tr>
</table>

## Next version preview (0.4, native GPUI)

<p align="center">
  <a href="docs/assets/screenshots/gpui/workspace-en-US.png">
    <img src="docs/assets/screenshots/gpui/workspace-en-US.png" width="100%" alt="ImgConvert 0.4 GPUI workspace">
  </a>
</p>
<p align="center">
  <sub>The upcoming 0.4 desktop app is rebuilt on native GPUI with nine interface languages. It is not released yet; v0.3.1 remains the current download.</sub>
</p>

## Core capabilities

| Capability          | Details                                                                                                                          |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Conversion          | SVG, static GIF, BMP, AVIF, WebP, JPEG, and PNG input; JPEG/PNG/WebP/AVIF output with true lossless AVIF support                 |
| PDF to images       | One-way PDF input; all pages or ranges such as `1-3,5`, 72–600 DPI, with JPEG/PNG/WebP/AVIF output                               |
| Batch workflow      | Files, folders, recursive and clipboard imports; resize rules, scenario presets, progress, and cancellation                      |
| Performance         | Rust batch conversion, controlled concurrency, memory-aware throttling, and channel-based progress reporting                     |
| Compression         | Target-size JPEG/WebP, optional `skip-if-larger` / generation-loss policies, smallest-candidate selection, and automatic quality |
| Fidelity            | Physical orientation correction and strip-all / color-only / preserve-all metadata profiles                                      |
| Preview             | Exact before/after comparison using the same resize, metadata, color, and encoder workflow as final output                       |
| Color               | Display P3 ICC tests, explicit sRGB conversion, and color pipeline v2                                                            |
| HEIC import         | macOS ImageIO, Windows WIC, Linux helper / Flatpak extension; import only                                                        |
| Privacy             | Images and PDFs stay on the local machine by default; no account or source-file upload required                                  |
| Release engineering | GPUI updater (`latest-v2.json` + minisign), cross-platform packages, and licensing / fuzz / benchmark / CI guardrails            |

## Release and project status

- ✅ **GitHub Release v0.3.1**: provides Linux amd64/arm64 direct packages, signed
  Linux x86_64 updater metadata, and notarized macOS arm64/x64 DMGs. Snap Store stable
  independently serves amd64 and arm64.
- ✅ **Windows direct packages**: native arm64/x64 workflows build intentionally
  unsigned EXE/MSI packages, run install smoke, and publish checksum evidence.
- ✅ **Core product & GPUI 0.4 line**: the pure-Rust GPUI desktop shell (`apps/gpui`,
  9 locales), Rust image engine, batch processing, resize and scenario workflows,
  target-size encoding, privacy metadata profiles, exact comparison preview, local
  WASM Web app (`web-app/`), Chrome/Edge MV3 extension (`browser-extension/`),
  fuzzing, and cross-platform packaging entrypoints are implemented on `0.4.0-alpha.1`.
  Browser-extension Release ZIPs are not yet published on GitHub Releases until the first
  0.4 release ships.
- 🚧 **Real release validation**: the MAS build, sandbox, and signing checks pass;
  App Store Connect setup, upload, and App Review remain. Microsoft Store submission
  is handled by the authorized account owner.
- 🚧 **External validation**: Flathub review, Microsoft Store acceptance, long-running
  fuzzing with a real-image corpus, and Windows benchmark data are still in progress.

See [docs/ROADMAP.md](docs/ROADMAP.md) for the full plan, acceptance evidence, and
remaining work.

## Architecture and stack

| Layer           | Technology and boundary                                                                  |
| --------------- | ---------------------------------------------------------------------------------------- |
| Desktop shell   | Pure Rust + GPUI (`apps/gpui`, `gpui-kit`), zero WebView / zero Tauri runtime            |
| Web & extension | Svelte 5 runes, Vite, WXT MV3 (`web-app/`, `browser-extension/`), in-browser WASM codecs |
| Image core      | Rust, `resvg`, `mozjpeg`, `oxipng`, `webp`, `libavif-sys`, `image`, `hayro` (PDF)        |
| HEIC            | No bundled HEIC codec; system provider or optional helper depending on platform          |
| Toolchain       | Rust 1.100.1, pnpm, Node 24 LTS, CMake, Meson, Ninja, NASM                               |

The image engine combines permissively licensed in-process Rust codecs with platform
HEIC providers. The main application neither distributes x265 nor exports HEIC. See
[docs/ENGINE.md](docs/ENGINE.md) and [docs/LEGAL.md](docs/LEGAL.md) for the design and
licensing boundaries.

SVG, GIF, and BMP are input-only: SVG is rasterized locally at its declared canvas
size, GIF must contain exactly one frame, and all three can be converted or compressed
to JPEG, PNG, WebP, or AVIF.

## Quick start

Install [Rust](https://rustup.rs/) (`1.100.1`), Node 24 LTS, [pnpm](https://pnpm.io/), and the
native build toolchain (CMake, Meson, Ninja, NASM; on Linux also `libxkbcommon-dev`,
`libwayland-dev`, `libfontconfig1-dev`, and `libvulkan-dev`).

```bash
pnpm install
cargo +1.100.1 run --manifest-path apps/gpui/Cargo.toml -p imgconvert-gpui
```

Common checks and build commands:

```bash
pnpm run check
pnpm run test
pnpm run web:app:check
pnpm run extension:check
pnpm run docs:web:dev

pnpm run release:readiness
pnpm run release:readiness:github:ready
pnpm run release:readiness:all
pnpm run release:platform:check
```

> [!TIP]
> On Linux, GPUI runs a Vulkan startup preflight and falls back cleanly when software
> rendering is required. See [apps/gpui/README.md](apps/gpui/README.md) and
> [docs/ENGINE.md](docs/ENGINE.md) for the complete platform toolchain requirements.

## Documentation

- [ROADMAP](docs/ROADMAP.md): roadmap, version status, priorities, and release readiness reports
- [ENGINE](docs/ENGINE.md): image core, system HEIC integration, toolchain, packaging, and signing
- [RELEASE_QA](docs/RELEASE_QA.md): required cross-platform, installer, updater, and store acceptance record
- [LEGAL](docs/LEGAL.md): Apache-2.0, dependency licensing rules, HEVC patents, and distribution boundaries
- [REFERENCES](docs/REFERENCES.md): reference-project research and reusable design decisions
- [PRIVACY](PRIVACY.en.md) / [简体中文](PRIVACY.md): privacy policies in English and Chinese
- [CONTRIBUTING](CONTRIBUTING.md): contribution workflow, DCO, and development conventions

## License

ImgConvert is released under [Apache-2.0](LICENSE), allowing commercial use and app
store distribution. See [docs/LEGAL.md](docs/LEGAL.md) for dependency licensing rules,
the third-party component inventory, and HEVC risk notes.

[latest-release]: https://github.com/web-casa/ImgConvert/releases/latest
