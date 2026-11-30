<div align="center">
  <img
    src="assets/brand/icons/128x128.png"
    width="96"
    height="96"
    alt="ImgConvert 应用图标"
  >
  <h1>ImgConvert</h1>
  <p><strong>本地优先的跨平台图片批量转换、压缩与 PDF 转图片工具</strong></p>
  <p>拖拽即转 · PDF 逐页导出 · 批量处理 · 默认不上传文件</p>
  <p><a href="README.md">English</a> · <strong>简体中文</strong></p>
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
      <strong>下载最新版本</strong>
    </a>
    · <a href="docs/ROADMAP.md">路线图</a>
    · <a href="docs/ENGINE.md">技术架构</a>
    · <a href="PRIVACY.md">隐私政策</a>
  </p>
</div>

<p align="center">
  <a href="docs/assets/screenshots/main-workspace.png">
    <img
      src="docs/assets/screenshots/main-workspace.png"
      width="100%"
      alt="ImgConvert 批量转换主界面"
    >
  </a>
</p>
<p align="center">
  <sub>批量导入、逐文件格式覆盖、全局压缩设置与转换进度集中在一个工作区。</sub>
</p>

> [!NOTE]
> 最新 GitHub Release 为 **v0.3.1**，提供已签名/公证的 macOS DMG、经校验和验证但未
> 签名的 Windows x64/arm64 MSI 与 NSIS 安装包、Linux amd64/arm64 直装包，以及已签名的
> Linux x86_64 updater 元数据。Snap Store 的 stable 渠道也独立提供 Linux amd64 与
> arm64 版本。

## 下载

| 平台                | 安装包                                                                          | 状态                                        |
| ------------------- | ------------------------------------------------------------------------------- | ------------------------------------------- |
| macOS arm64 / x64   | [DMG][latest-release]                                                           | 已签名、公证并发布                          |
| Windows x64 / arm64 | NSIS EXE、中文/英文 MSI                                                         | 未签名直发包，已通过校验和验证              |
| Linux amd64 / arm64 | [GitHub 安装包][latest-release] / [Snap Store](https://snapcraft.io/imgconvert) | `.deb`、RPM 和 AppImage 已发布；Snap stable |
| Web 网页版          | [imgconvert.web.casa/convert/](https://imgconvert.web.casa/convert/)            | 浏览器本地 WASM 转换（`web-app/`）          |
| 浏览器扩展          | Chrome / Edge MV3（`browser-extension/`）                                       | 浏览器扩展尚未发布 ZIP                      |
| Microsoft Store     | MSIX                                                                            | x64 已进 Partner Center，arm64 待提交       |
| Mac App Store       | MAS 包                                                                          | 等待验证与审核                              |

> [!WARNING]
> GitHub Release 提供的 Windows EXE/MSI 直发包按项目策略不做 Authenticode 签名，可能触发
> Microsoft Defender SmartScreen。请务必使用 Release 中合并后的 `SHA256SUMS` 校验下载文件；
> 受信任签名的 Windows 分发仅通过 Microsoft Store 审核接受后的 MSIX 提供。

## 界面预览

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/assets/screenshots/format-picker.png">
        <img
          src="docs/assets/screenshots/format-picker.png"
          width="100%"
          alt="单文件输出格式选择器"
        >
      </a>
    </td>
    <td width="50%" valign="top">
      <a href="docs/assets/screenshots/plugin-diagnostics.png">
        <img
          src="docs/assets/screenshots/plugin-diagnostics.png"
          width="100%"
          alt="HEIC 插件与系统编解码能力诊断"
        >
      </a>
    </td>
  </tr>
  <tr>
    <td align="center"><sub>逐文件覆盖输出格式，不影响其他队列项目。</sub></td>
    <td align="center"><sub>透明展示 HEIC provider、系统能力与许可边界。</sub></td>
  </tr>
</table>

## 下一版本预览（0.4，原生 GPUI）

<p align="center">
  <a href="docs/assets/screenshots/gpui/workspace-zh-CN.png">
    <img src="docs/assets/screenshots/gpui/workspace-zh-CN.png" width="100%" alt="ImgConvert 0.4 GPUI workspace">
  </a>
</p>
<p align="center">
  <sub>即将推出的 0.4 桌面版基于原生 GPUI 重写，支持九种界面语言。尚未发布，当前下载仍为 v0.3.1。</sub>
</p>

## 核心能力

| 能力       | 说明                                                                                           |
| ---------- | ---------------------------------------------------------------------------------------------- |
| 格式转换   | 支持 SVG、静态 GIF、BMP、AVIF、WebP、JPEG、PNG 导入；JPEG/PNG/WebP/AVIF 输出，支持 AVIF 真无损 |
| PDF 转图片 | 单向导入 PDF；支持全部页面或 `1-3,5` 范围、72–600 DPI，并输出 JPEG/PNG/WebP/AVIF               |
| 批量工作流 | 文件、目录、递归与剪贴板导入；尺寸规则、场景预设、进度和取消                                   |
| 性能控制   | Rust 端批量转换、并发控制、内存预算降并发与 Channel 进度上报                                   |
| 压缩策略   | JPEG/WebP 目标体积、可选 `skip-if-larger` / 代际跳过策略、多候选取最小和自动质量               |
| 图像保真   | orientation 真旋正，元数据支持全部移除 / 仅色彩 / 全部保留三种隐私策略                         |
| 对比预览   | 与最终输出共用尺寸、元数据、色彩及编码管线的精确前后对比                                       |
| 色彩管理   | Display P3 ICC 测试、显式转 sRGB 与色彩管线 v2                                                 |
| HEIC 导入  | macOS ImageIO、Windows WIC、Linux helper / Flatpak extension；只读导入                         |
| 本地隐私   | 图片与 PDF 处理默认在本机完成，不需要账号，不上传原始文件                                      |
| 发布工程   | GPUI updater（`latest-v2.json` + minisign）、跨平台安装包、许可 / fuzz / benchmark / CI 护栏   |

## 发布与项目状态

- ✅ **GitHub Release v0.3.1**：提供 Linux amd64/arm64 直装包、已签名的 Linux
  x86_64 updater 元数据，以及已公证的 macOS arm64/x64 DMG。Snap Store stable 独立
  提供 amd64 与 arm64。
- ✅ **Windows 直装包**：arm64/x64 EXE/MSI 按项目策略保持未签名，已纳入安装
  smoke 与合并后的 `SHA256SUMS`；发布说明会明确提示 SmartScreen 风险。受信任签名分发由
  Microsoft Store 接受后的 MSIX 提供。
- ✅ **核心能力与 GPUI 0.4 主线**：纯 Rust 原生 GPUI 桌面壳（`apps/gpui`，支持九种界面语言）、
  Rust 引擎、批处理、尺寸/场景工作流、目标体积、隐私元数据、精确对比预览、本地 WASM 网页版
  （`web-app/`）、Chrome/Edge MV3 浏览器扩展（`browser-extension/`）、fuzz 与跨平台打包入口
  均已在 `0.4.0-alpha.1` 落地。浏览器扩展尚未发布 ZIP 到 GitHub Releases，将随 0.4 首个正式版一并发布。
- 🚧 **真实发布验收**：MAS 已完成构建、沙盒与签名检查，仍需 App Store Connect
  建档、上传和 App Review；Microsoft Store 提交由授权账户负责人完成。
- 🚧 **外部验收**：Flathub 审核、Microsoft Store 接受、真实图片 corpus 长跑 fuzz
  与 Windows benchmark 数据继续推进。

完整计划、验收证据和后续事项见 [docs/ROADMAP.md](docs/ROADMAP.md)。

## 架构与技术栈

| 层级       | 技术与边界                                                                              |
| ---------- | --------------------------------------------------------------------------------------- |
| 桌面壳     | 纯 Rust + GPUI（`apps/gpui`、`gpui-kit`），零 WebView / 零 Tauri 运行时                 |
| 网页与扩展 | Svelte 5 runes、Vite、WXT MV3（`web-app/`、`browser-extension/`）、浏览器本地 WASM 编码 |
| 图像核心   | Rust、`resvg`、`mozjpeg`、`oxipng`、`webp`、`libavif-sys`、`image`、`hayro`（PDF）      |
| HEIC       | 主程序不内置 HEIC codec；按平台使用系统 provider 或可选 helper                          |
| 工具链     | Rust 1.100.1、pnpm、Node 24 LTS、CMake、Meson、Ninja、NASM                              |

图像引擎采用“进程内宽松许可 Rust 编解码器 + 平台系统 HEIC”的混合架构。
主程序不分发 x265，也不输出 HEIC。具体设计与许可边界见
[docs/ENGINE.md](docs/ENGINE.md) 和 [docs/LEGAL.md](docs/LEGAL.md)。

SVG、GIF、BMP 仅作为输入：SVG 会按声明画布在本地栅格化，GIF 必须恰好一帧；三者均可转换或压缩为 JPEG、PNG、WebP、AVIF。

## 快速开始

需要 [Rust](https://rustup.rs/)（`1.100.1`）、Node 24 LTS、[pnpm](https://pnpm.io/) 与原生图像
构建工具链（CMake、Meson、Ninja、NASM；Linux 另需 `libxkbcommon-dev`、`libwayland-dev`、
`libfontconfig1-dev` 和 `libvulkan-dev`）。

```bash
pnpm install
cargo +1.100.1 run --manifest-path apps/gpui/Cargo.toml -p imgconvert-gpui
```

常用检查与构建命令：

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
> Linux 端启动时会自动执行 Vulkan 运行时预检，必要时安全回退软件渲染。完整平台工具链说明见
> [apps/gpui/README.md](apps/gpui/README.md) 与 [docs/ENGINE.md](docs/ENGINE.md)。

## 文档

- [ROADMAP](docs/ROADMAP.md)：路线图、版本状态、开发优先级与发布 readiness 报告
- [ENGINE](docs/ENGINE.md)：图像核心、系统 HEIC、工具链与打包签名
- [RELEASE_QA](docs/RELEASE_QA.md)：跨平台、安装包、更新与商店发布的必做验收记录
- [LEGAL](docs/LEGAL.md)：Apache-2.0、依赖许可红线、HEVC 专利与分发边界
- [REFERENCES](docs/REFERENCES.md)：参考项目调研与可复用设计
- [PRIVACY](PRIVACY.md) / [English](PRIVACY.en.md)：中英文隐私政策
- [CONTRIBUTING](CONTRIBUTING.md)：贡献流程、DCO 与开发约定

## 许可证

ImgConvert 以 [Apache-2.0](LICENSE) 发布，可商用并允许应用商店分发。依赖许可
红线、第三方组件清单与 HEVC 风险说明见 [docs/LEGAL.md](docs/LEGAL.md)。

[latest-release]: https://github.com/web-casa/ImgConvert/releases/latest
