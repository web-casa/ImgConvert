# 许可证与合规

本项目以 **Apache-2.0** 发布（宽松许可）。本文件汇总许可证策略、上架合规、HEVC 专利规避，以及桌面端（GPUI 0.4）、Web 端与浏览器扩展的第三方组件处理。

> ⚠️ 以下为工程视角整理，**不替代法律意见**；正式发布/上架前建议对最终依赖树做一次法律审阅。

> **历史**：本项目曾计划采用 AGPL-3.0。2026-06-29 因转向进程内静态编解码架构并以 **Mac App Store / Microsoft Store / Flathub / Snap Store** 为目标，改为 **Apache-2.0**；0.4.x 起桌面端进一步迁移为纯 Rust + GPUI（`apps/gpui`），移除 Tauri 与系统 WebKitGTK/WebView2 运行时依赖。

## Apache-2.0

- **宽松许可**：允许商用、闭源衍生、上架各应用商店；保留版权与许可声明即可。
- **专利授权条款**：相比 MIT 多了显式专利授权（对图像编解码领域更稳），含专利报复终止条款。
- **NOTICE 要求**：分发时须保留本仓库 `NOTICE` 及所依赖 Apache-2.0 组件的 NOTICE 内容。
- **SPDX 标识默认统一为 `Apache-2.0`**（`Cargo.toml` / `package.json` license 字段与各源文件头一致）。例外：`packaging/flatpak/io.github.yeagoo.imgconvert.metainfo.xml` 的 AppStream 元数据按 Flatpak 工具链要求使用 `metadata_license=CC0-1.0`；项目/应用许可证仍是 `Apache-2.0`。
- **贡献**：inbound = outbound（同 Apache-2.0）+ DCO，不要求 CLA，见 [../CONTRIBUTING.md](../CONTRIBUTING.md)。Apache-2.0 §5 已含贡献条款。

## 上架可行性

- Apache-2.0 是宽松许可，**与 Mac App Store / Microsoft Store / Flathub / Snap Store 均兼容**。
- **桌面端运行形态（GPUI 0.4）**：核心编解码器构建期静态链接进单一原生可执行文件 `imgconvert-gpui`，不再依赖 WebKitGTK（Linux）或 WebView2（Windows）；Linux 仅动态链接标准系统显示/图形/字体/Vulkan 库（`libc`/`libxcb`/`libxkbcommon`/`libwayland`/`libfontconfig`/`libvulkan` 等系统运行时）。AppImage / Flatpak / Snap 打包仍严格禁止携带任何 GPL/AGPL/LGPL 编解码库。
- 真正的合规风险不在本项目许可证，而在**依赖树是否混入 copyleft**（见下）。

## ⚠️ 依赖许可红线（宽松 + 上架的硬约束）

| 许可证 | 处理 | 原因 |
|---|---|---|
| MIT / BSD-2-Clause / BSD-3-Clause / Apache-2.0 / ISC / Zlib / MPL-2.0 / 0BSD / CC0-1.0 / Unlicense / BSL-1.0 / Unicode-3.0 / CDLA-Permissive-2.0 / bzip2-1.0.6 | ✅ 允许 | 宽松许可，可静态链接、可商用上架（MPL 文件级 copyleft，修改其源码需公开但可链接） |
| IJG / NCSA / Apache-2.0 WITH LLVM-exception | ✅ 允许 | 宽松许可或宽松例外；由 `mozjpeg` / `rav1e` 传递依赖 / `target-lexicon` 等引入，需在 `NOTICE` 与 `THIRD_PARTY_LICENSES` 中完整归属 |
| **GPL-2.0 / GPL-3.0 / AGPL** | ⛔ **禁止** | 静态链接会传染整个二进制；与商店分发/闭源不兼容 |
| **LGPL（任意版本）** | ⛔ **主程序禁止**（含 `libheif`） | LGPL 要求可重新链接，与静态链接 + 商店不兼容。**主程序不内置 HEIC**，规则不破例。 |

> 例外边界：可以另做**独立分发、独立进程**的 HEIC 插件/helper，该插件可用 LGPL 许可并动态使用系统 `libheif`/`libde265`。主程序不能链接该库，不能把插件作为默认内置 codec 混进主依赖树，也不能把 LGPL/GPL 组件计入 `imgconvert` 主包的“开箱即用”能力。

**具体被排除的库**（参考项目用过、我们不能用）：
- **`imagequant` / libimagequant（GPL-3.0）**——有损 PNG 量化 → 改用 `color_quant`（MIT，NeuQuant）或 `image` 内置量化，或只做 `oxipng` 无损。
- **`dssim` / dssim-core（AGPL）**——视觉差异 → 改用 `ssimulacra2`（BSD-2-Clause）。
- **`libvips`（LGPL）/ `libheif`（LGPL）/ `x265`（GPL）**——旧引擎链 → 已整体放弃。

## 复用上游代码的规则

- ✅ **只能直接复用宽松许可（MIT / BSD / Apache-2.0 / MPL-2.0）的源码**，并保留其许可证 + 版权声明，在 `THIRD_PARTY_LICENSES` / `NOTICE` 列出来源（仓库 + commit/tag），保持文件级 SPDX 头。
- ⛔ **不能直接复制 GPL/AGPL 源码**（与 Apache-2.0 不兼容）：
  - **vert（AGPL）**、**Hando（AGPL）**、**springbok 引擎（经 imageoptimize 含 GPL/AGPL）** → **只借鉴思路、自行重写**，不得拷贝代码。
- ✅ 可直接借鉴/移植代码的宽松参考：**slimg（MIT）**、**DropWebP（MIT）**、**tavif（MIT）**、**compressor_tauri（Apache-2.0）**——仍需保留各自版权与许可声明。

## HEVC / HEIC

- HEIC = **HEIF 容器 + 常用 HEVC 编码**，受**多个专利池**（MPEG LA / Access Advance / Via LA 等）覆盖，**无 AV1 那种干净 RF 授权**。**不随包分发任何 HEVC 编码器（如 x265）**。
- **按平台处理**：
  - **Linux 主包：不内置 HEIC**（避免 `libheif`/LGPL + `x265`/GPL + 专利）。可选插件只作为用户显式安装后的外部 helper，decode-only。
  - **macOS：ImageIO read-only 已接入**（进程内 `ImageIO.framework`，不 shell `sips`，不链接 `libheif`/`x265`）。只把 HEIC/HEIF 作为导入能力，不启用 HEIC 输出。
  - **Windows：WIC read-only 已接入**——查看 HEIC 常需系统安装 **HEIF Image Extensions + HEVC Video Extensions**（后者部分地区付费）；运行时探测 WIC 是否注册 HEIF/HEVC 编解码，缺失则引导安装。**仅解码，不承诺开箱即用**。
  - **Windows 可选免费插件**：主程序支持独立 `imgconvert-heic-helper.exe` 外部 helper（仅批准安装根），第一版 decode-only。不要直接整包带现成 MSYS2 `libheif` 发行物（可能含 `x265`/GPL）。
- ⚠️ **「调用系统编解码器 = 专利免责」不成立**：平台（Apple / Microsoft）为其系统 API 已向池方付费，这是**事实上的安全垫**，**非法律免责**。营销/文案**勿平铺「支持 HEIC」**，按平台能力如实写；商用/收费版上线前应咨询 IP 律师。

## 可选 HEIC 插件合规规则

- 插件仓库/包名建议：`imgconvert-heic-plugin`。许可证可用 `LGPL-3.0-or-later` 或与所用 `libheif`/`libde265` 组合兼容的 LGPL 版本。
- 分发形态：独立 installer / 压缩包 / 系统包；主程序只发现 manifest 与调用 helper。不能把 helper 当作主程序内置依赖，不能让 `cargo deny` 主依赖树出现 LGPL/GPL。
- 商店形态：App Store / Microsoft Store / Flathub / Snap 构建默认设置 `IMGCONVERT_DISABLE_EXTERNAL_CODECS=1` 禁用宿主外部 helper；Flatpak 例外是单独 addon：`io.github.yeagoo.imgconvert.Codecs.Heic` 作为独立 LGPL extension 安装在 `/app/extensions/codecs`，主包只读取该 extension manifest，不链接 LGPL 库。
- 功能范围：只声明 `readable: ["heic","heif","hif"]`；`writable` 为空。
- LGPL 义务：插件必须提供许可证全文、NOTICE/版权、对应源码或源码获取方式，并允许用户替换 LGPL 组件。
- 安全义务：主程序不得执行来自图片目录的同名 helper。用户显式选择仅表示配置意图，helper 仍必须位于受信任安装目录（Linux 目录及祖先、文件均不可 group/world-writable；Windows 为批准的安装根）才会执行；调用通过 argv 传参，避免 shell 拼接。

## AV1 / AVIF 专利

- AVIF（经 `libavif` + `rav1e`/`libaom`）基于 AV1，**AOMedia 提供免版税专利授权（AOM Patent License 1.0）**，含**防御性终止**条款。
- 文案表述：「AVIF 基于 AV1，采用开放生态编码器；不捆绑 HEVC 编码器」，**避免**写「无专利风险 / patent-free」。

## 应用内归属（NOTICE）义务

- Apache-2.0 §4(d) 要求保留 NOTICE；BSD 类要求二进制分发保留版权与免责声明；**`mozjpeg` 的 IJG 许可含命名条款**（不得以 IJG 名义背书）。
- 桌面端在应用内「开源许可」视图中完整内嵌 `apps/gpui/THIRD_PARTY_LICENSES.md` 全文（非外链），覆盖所有静态链接编解码器（`libwebp` / `libavif` / `rav1e` / `libaom` / `dav1d` / `libyuv` / `mozjpeg` / `lcms2`）、GPUI 依赖与图标归属；原生库及图标的人工复核记录见 [GPUI_LICENSE_AUDIT.md](GPUI_LICENSE_AUDIT.md)。

## 核心第三方组件（宽松许可）

- **Rust 图像与文档引擎（根 workspace）**：`image`（MIT/Apache-2.0）、`mozjpeg`（IJG/BSD + MIT/Apache-2.0）、`oxipng`（MIT）、`webp` / `libwebp`（MIT/Apache-2.0 / BSD-3-Clause）、`libavif-sys` + `libavif` / `rav1e` / `libaom` / `dav1d`（BSD-2-Clause / BSD-3-Clause）、`lcms2` / `lcms2-sys`（MIT）、`fast_image_resize`（MIT/Apache-2.0）、`ssimulacra2`（BSD-2-Clause）、`color_quant`（MIT）、`blake3`（CC0-1.0 OR Apache-2.0 OR Apache-2.0 WITH LLVM-exception）、`hayro`（Apache-2.0 OR MIT，纯 Rust PDF 单向导入，无 PDFium/Poppler/GPL）。
- **GPUI 桌面壳（`apps/gpui`）**：`gpui-kit = "=0.7.1"`（及受控源码补丁 `vendor/gpui-pre`、`vendor/gpui-pre-macos`、`vendor/gpui-base`，见 [GPUI_PATCHES.md](GPUI_PATCHES.md)）、`rust-i18n`、`arboard`（`vendor/arboard`）。
- **Web 端 / 浏览器扩展 / 官网与文档站（pnpm workspace）**：Svelte 5、Vite 8、Astro（`docs-site`）、WXT（`browser-extension`）、`@jsquash/*` WASM 编解码器、`pdfjs-dist`（Apache-2.0，经受控 Red Titanium 补丁）、`@lucide/svelte`（ISC）等，均经 `license:npm` 扫描拦截 copyleft。

## 合规自动化与审计范围

- **双 Cargo workspace `cargo-deny` 守门**：
  - 根 workspace 使用 [`deny.toml`](../deny.toml)（覆盖 `imgconvert-core`、`imgconvert-platform`、`imgconvert-backend`、`fuzz` 与 `tools/*`）。
  - GPUI 桌面壳使用 [`apps/gpui/deny.toml`](../apps/gpui/deny.toml)，共享相同的宽松许可红线，并将 GPUI 专属的 unmaintained-only 公告局部隔离在该 workspace 内，不污染核心库与工具链。
  - `pnpm run license:rust` 同时对两个 workspace 运行 `cargo deny check licenses`；`pnpm run quality:security` 额外执行 `bans` 与 `sources` 校验。
- **RustSec 漏洞审计（`pnpm run audit:rust`）**：
  - `scripts/audit-rust-advisories.mjs` 对根 `Cargo.lock`、`apps/gpui/Cargo.lock`、`fuzz/Cargo.lock`、`tools/updater-signature-verifier/Cargo.lock` 与 `tools/gpui-updater-interop/Cargo.lock` 逐一执行 `cargo audit`，且忽略列表必须与根 `deny.toml` 和 `apps/gpui/deny.toml` 严格同步。
  - 当前策略**零漏洞豁免**，仅允许暂无上游替代版本的 **unmaintained-only** 公告：
    - 根 workspace（1 项）：`RUSTSEC-2024-0436`（`paste`，由 `libavif`/`rav1e` 构建链传递）。
    - `apps/gpui` workspace（9 项，在根之上追加 8 项）：`RUSTSEC-2024-0384`（`instant`）、`RUSTSEC-2025-0134`（`rustls-pemfile`）、`RUSTSEC-2026-0192`（`rustybuzz`）、`RUSTSEC-2026-0206`（`ttf-parser`）、`RUSTSEC-2026-0370` / `0371` / `0372`（Linux D-Bus/ashpd 栈 `zbus_names` / `zvariant` / `zvariant_derive`）、`RUSTSEC-2026-0543`（`chrono`，由 `gpui-pre 0.3.8` 传递）。上述列表随 `gpui-kit` 升级批次复核清理。
- **第三方许可清单生成与校验**：
  - GPUI 桌面端：`pnpm run license:gpui` / `pnpm run license:gpui:verify` 生成并校验 `apps/gpui/THIRD_PARTY_LICENSES.md`（使用 `apps/gpui/about.toml`）。
  - 根 Rust + pnpm workspace（含 `packages/*`、`web-app`、`browser-extension`、`website`、`docs-site`）：`pnpm run license:third-party` / `pnpm run license:verify` 结合 `cargo-about`（根目录 `about.toml`）与 `pnpm licenses list --json`（读取各 npm 包真实 `LICENSE` / `NOTICE` / `COPYING` 全文）生成并校验根目录 `THIRD_PARTY_LICENSES.md`。
- **npm 许可与安全扫描**：`pnpm run license:npm`（`scripts/check-npm-licenses.mjs`）拒绝 GPL/AGPL/LGPL 等禁止许可；`pnpm run audit:npm` 执行 `pnpm audit --prod`。
- **架构护栏**：`pnpm run architecture:check` 静态检查核心依赖名、关键 crate feature、HEIC read-only/主包不内置、store build 禁用外部 helper、Flatpak 主包不捆绑 `libheif`/`x265`/helper、无遗留 `src-tauri/` 耦合等硬约束。
- ⚠️ `cargo-deny` **不覆盖** npm 包与系统框架调用（`ImageIO` / `WIC` 是系统能力，不随包分发，无许可负担）。
