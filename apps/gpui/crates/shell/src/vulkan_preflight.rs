// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

//! Pre-window Linux Vulkan readiness check.
//!
//! Runs before GPUI initializes its windowing stack:
//! - Missing Vulkan loader or zero adapters: reports a readable explanation and
//!   the official Web edition URL (`https://imgconvert.web.casa/`) via stderr
//!   (and a desktop dialog when interactive), then exits with code `71`.
//! - Software-only Vulkan (`VK_PHYSICAL_DEVICE_TYPE_CPU`, e.g. llvmpipe):
//!   emits a one-time non-blocking notice and continues startup normally.
//! - Hardware Vulkan adapter: continues silently.
//! - Headless smoke (`headless_smoke::maybe_run`), perf probes
//!   (`IMGCONVERT_PERF_PROBE`), and explicit opt-out
//!   (`IMGCONVERT_SKIP_VULKAN_PROBE=1`) are never blocked.

use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::Path;
use std::process::{Command, Stdio};

use imgconvert_backend::paths;
use imgconvert_backend::vulkan_probe::{
    VulkanAdapterSummary, VulkanProbeOutcome, probe_linux_vulkan,
};
use imgconvert_gpui_shared::i18n::Locale;

/// Process exit code used when Linux Vulkan is unavailable for GUI startup.
pub const VULKAN_UNAVAILABLE_EXIT_CODE: i32 = 71;

/// Official web edition URL surfaced when native Vulkan acceleration is missing.
pub const WEB_EDITION_URL: &str = "https://imgconvert.web.casa/";

const SOFTWARE_NOTICE_MARKER: &str = "vulkan-software-notice-shown";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DialogKind {
    Info,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreflightAction {
    Continue,
    WarnSoftwareAndContinue {
        stderr_message: String,
        dialog_title: String,
        dialog_body: String,
        show_dialog: bool,
        record_marker: bool,
    },
    AbortUnavailable {
        exit_code: i32,
        stderr_message: String,
        dialog_title: String,
        dialog_body: String,
        show_dialog: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeOnlyMode {
    RunStartupCheck,
    ProbeAndExit,
}

/// Evaluates whether a probe-only environment variable applies on Linux.
/// Non-Linux platforms never honor `IMGCONVERT_VULKAN_PROBE_ONLY` so stale
/// Linux env vars cannot bypass macOS Metal startup checks.
pub fn resolve_probe_only_mode(
    is_linux: bool,
    vulkan_probe_only: bool,
    gpu_probe_only: bool,
) -> ProbeOnlyMode {
    if is_linux && (vulkan_probe_only || gpu_probe_only) {
        ProbeOnlyMode::ProbeAndExit
    } else {
        ProbeOnlyMode::RunStartupCheck
    }
}

/// Evaluates the pre-window Linux Vulkan check.
///
/// Platform env-var contract:
/// - `IMGCONVERT_VULKAN_PROBE_ONLY=1` and `IMGCONVERT_GPU_PROBE_ONLY=1` apply
///   only when `target_os = "linux"` (`0` if usable, `71` if unavailable).
/// - `IMGCONVERT_PERF_PROBE` or `IMGCONVERT_SKIP_VULKAN_PROBE=1` bypasses the
///   blocking GUI startup guard on Linux.
pub fn run_or_exit() {
    if !cfg!(target_os = "linux") {
        return;
    }

    if resolve_probe_only_mode(
        true,
        env_truthy("IMGCONVERT_VULKAN_PROBE_ONLY"),
        env_truthy("IMGCONVERT_GPU_PROBE_ONLY"),
    ) == ProbeOnlyMode::ProbeAndExit
    {
        let outcome = probe_linux_vulkan();
        println!("{}", format_probe_only_line(&outcome));
        if matches!(outcome, VulkanProbeOutcome::Unavailable { .. }) {
            std::process::exit(VULKAN_UNAVAILABLE_EXIT_CODE);
        }
        std::process::exit(0);
    }

    if std::env::var_os("IMGCONVERT_PERF_PROBE").is_some()
        || env_truthy("IMGCONVERT_SKIP_VULKAN_PROBE")
    {
        return;
    }

    let outcome = probe_linux_vulkan();
    let locale = Locale::from_environment();
    let marker_path = paths::app_data_dir().map(|dir| dir.join(SOFTWARE_NOTICE_MARKER));
    let notice_already_shown = marker_path.as_deref().is_some_and(Path::is_file);
    let has_display =
        std::env::var_os("WAYLAND_DISPLAY").is_some() || std::env::var_os("DISPLAY").is_some();
    let is_ci = env_truthy("CI");

    match decide_action(&outcome, locale, notice_already_shown, has_display, is_ci) {
        PreflightAction::Continue => {}
        PreflightAction::WarnSoftwareAndContinue {
            stderr_message,
            dialog_title,
            dialog_body,
            show_dialog,
            record_marker,
        } => {
            eprintln!("{stderr_message}");
            if show_dialog {
                let marker_to_persist = record_marker.then_some(marker_path).flatten();
                spawn_dialog(
                    DialogKind::Info,
                    &dialog_title,
                    &dialog_body,
                    false,
                    marker_to_persist,
                );
            }
        }
        PreflightAction::AbortUnavailable {
            exit_code,
            stderr_message,
            dialog_title,
            dialog_body,
            show_dialog,
        } => {
            eprintln!("{stderr_message}");
            if show_dialog {
                spawn_dialog(DialogKind::Error, &dialog_title, &dialog_body, true, None);
            }
            std::process::exit(exit_code);
        }
    }
}

/// Pure decision function mapping a probe outcome and environment flags to the
/// concrete startup action.
pub fn decide_action(
    outcome: &VulkanProbeOutcome,
    locale: Locale,
    notice_already_shown: bool,
    has_display: bool,
    is_ci: bool,
) -> PreflightAction {
    let interactive = has_display && !is_ci;
    match outcome {
        VulkanProbeOutcome::HardwareAvailable { .. } => PreflightAction::Continue,
        VulkanProbeOutcome::SoftwareOnly { adapters } => {
            if notice_already_shown {
                return PreflightAction::Continue;
            }
            let summary = summarize_adapters(adapters);
            let (dialog_title, dialog_body) = software_notice_copy(locale, &summary);
            PreflightAction::WarnSoftwareAndContinue {
                stderr_message: format!(
                    "imgconvert: hardware Vulkan GPU not detected; continuing with software renderer ({summary})."
                ),
                dialog_title,
                dialog_body,
                show_dialog: interactive,
                record_marker: interactive,
            }
        }
        VulkanProbeOutcome::Unavailable { reason } => {
            let (dialog_title, dialog_body) = unavailable_copy(locale, reason);
            PreflightAction::AbortUnavailable {
                exit_code: VULKAN_UNAVAILABLE_EXIT_CODE,
                stderr_message: format!(
                    "imgconvert: Vulkan GPU acceleration is unavailable ({reason}). Install a Vulkan driver or use the Web edition at {WEB_EDITION_URL}"
                ),
                dialog_title,
                dialog_body,
                show_dialog: interactive,
            }
        }
    }
}

/// Formats a stable single-line diagnostic for `IMGCONVERT_VULKAN_PROBE_ONLY=1`.
pub fn format_probe_only_line(outcome: &VulkanProbeOutcome) -> String {
    match outcome {
        VulkanProbeOutcome::HardwareAvailable {
            adapters,
            has_vulkan_13,
        } => format!(
            "imgconvert vulkan probe: hardware vulkan13={has_vulkan_13} adapters={}",
            summarize_adapters(adapters)
        ),
        VulkanProbeOutcome::SoftwareOnly { adapters } => format!(
            "imgconvert vulkan probe: software adapters={}",
            summarize_adapters(adapters)
        ),
        VulkanProbeOutcome::Unavailable { reason } => {
            format!("imgconvert vulkan probe: unavailable reason={reason}")
        }
    }
}

fn summarize_adapters(adapters: &[VulkanAdapterSummary]) -> String {
    if adapters.is_empty() {
        "none".to_string()
    } else {
        adapters
            .iter()
            .map(VulkanAdapterSummary::display_label)
            .collect::<Vec<_>>()
            .join(", ")
    }
}

fn is_chinese(locale: Locale) -> bool {
    matches!(
        locale,
        Locale::SimplifiedChinese | Locale::TraditionalChinese
    )
}

fn software_notice_copy(locale: Locale, adapter_summary: &str) -> (String, String) {
    if is_chinese(locale) {
        (
            "ImgConvert 图形渲染提示".to_string(),
            format!(
                "未检测到硬件 Vulkan GPU，当前将使用软件渲染（{adapter_summary}）继续运行，界面流畅度可能受限。\n\n如需更轻量体验，也可使用网页版：{WEB_EDITION_URL}"
            ),
        )
    } else {
        (
            "ImgConvert Graphics Notice".to_string(),
            format!(
                "No hardware Vulkan GPU was detected. ImgConvert will continue using software rendering ({adapter_summary}), which may feel slower.\n\nYou can also use the Web edition at {WEB_EDITION_URL}"
            ),
        )
    }
}

fn unavailable_copy(locale: Locale, reason: &str) -> (String, String) {
    if is_chinese(locale) {
        (
            "ImgConvert 需要 Vulkan 图形支持".to_string(),
            format!(
                "当前 Linux 环境未找到可用的 Vulkan 图形驱动或适配器（{reason}），无法启动桌面窗口。\n\n请安装系统 Vulkan 驱动（如 mesa-vulkan-drivers），或直接使用网页版：{WEB_EDITION_URL}"
            ),
        )
    } else {
        (
            "ImgConvert Requires Vulkan Support".to_string(),
            format!(
                "No usable Vulkan driver or adapter was found on this Linux system ({reason}), so the desktop window cannot start.\n\nInstall a Vulkan driver (for example mesa-vulkan-drivers) or use the Web edition directly at {WEB_EDITION_URL}"
            ),
        )
    }
}

fn build_dialog_commands(
    kind: DialogKind,
    title: &str,
    body: &str,
) -> [(&'static str, Vec<String>); 2] {
    let zenity_flag = match kind {
        DialogKind::Info => "--info",
        DialogKind::Error => "--error",
    };
    let kdialog_flag = match kind {
        DialogKind::Info => "--msgbox",
        DialogKind::Error => "--error",
    };
    [
        (
            "zenity",
            vec![
                zenity_flag.to_string(),
                "--no-markup".to_string(),
                "--width=440".to_string(),
                format!("--title={title}"),
                format!("--text={body}"),
            ],
        ),
        (
            "kdialog",
            vec![
                "--title".to_string(),
                title.to_string(),
                kdialog_flag.to_string(),
                body.to_string(),
            ],
        ),
    ]
}

fn spawn_dialog(
    kind: DialogKind,
    title: &str,
    body: &str,
    blocking: bool,
    marker_on_success: Option<std::path::PathBuf>,
) -> bool {
    let commands = build_dialog_commands(kind, title, body);
    spawn_dialog_with_commands(&commands, blocking, marker_on_success)
}

fn spawn_dialog_with_commands(
    commands: &[(&str, Vec<String>)],
    blocking: bool,
    marker_on_success: Option<std::path::PathBuf>,
) -> bool {
    for (program, args) in commands {
        let Ok(mut child) = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        else {
            continue;
        };
        if blocking {
            if child.wait().is_ok_and(|status| status.success())
                && let Some(path) = marker_on_success.as_deref()
            {
                let _ = persist_software_notice_marker(path);
            }
        } else {
            let _ = std::thread::Builder::new()
                .name("vulkan-notice-dialog".to_string())
                .spawn(move || {
                    if child.wait().is_ok_and(|status| status.success())
                        && let Some(path) = marker_on_success.as_deref()
                    {
                        let _ = persist_software_notice_marker(path);
                    }
                });
        }
        return true;
    }
    false
}

fn persist_software_notice_marker(path: &Path) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(path)?;
    file.write_all(b"shown\n")
}

fn env_truthy(name: &str) -> bool {
    std::env::var(name).is_ok_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use imgconvert_backend::vulkan_probe::VulkanDeviceKind;

    fn sample_adapter(name: &str, kind: VulkanDeviceKind) -> VulkanAdapterSummary {
        VulkanAdapterSummary {
            name: name.to_string(),
            kind,
            api_major: 1,
            api_minor: 3,
            api_patch: 281,
        }
    }

    #[test]
    fn probe_only_mode_is_strictly_scoped_to_linux() {
        assert_eq!(
            resolve_probe_only_mode(true, true, false),
            ProbeOnlyMode::ProbeAndExit
        );
        assert_eq!(
            resolve_probe_only_mode(true, false, true),
            ProbeOnlyMode::ProbeAndExit
        );
        assert_eq!(
            resolve_probe_only_mode(true, false, false),
            ProbeOnlyMode::RunStartupCheck
        );
        assert_eq!(
            resolve_probe_only_mode(false, true, true),
            ProbeOnlyMode::RunStartupCheck
        );
    }

    #[test]
    fn hardware_vulkan_continues_silently() {
        let outcome = VulkanProbeOutcome::HardwareAvailable {
            adapters: vec![sample_adapter("AMD RADV", VulkanDeviceKind::Hardware)],
            has_vulkan_13: true,
        };
        assert_eq!(
            decide_action(&outcome, Locale::English, false, true, false),
            PreflightAction::Continue
        );
    }

    #[test]
    fn software_only_warns_once_and_suppresses_dialog_in_ci_or_headless() {
        let outcome = VulkanProbeOutcome::SoftwareOnly {
            adapters: vec![sample_adapter("llvmpipe", VulkanDeviceKind::Software)],
        };

        let first = decide_action(&outcome, Locale::SimplifiedChinese, false, true, false);
        match first {
            PreflightAction::WarnSoftwareAndContinue {
                stderr_message,
                dialog_body,
                show_dialog,
                record_marker,
                ..
            } => {
                assert!(stderr_message.contains("llvmpipe"));
                assert!(dialog_body.contains(WEB_EDITION_URL));
                assert!(show_dialog);
                assert!(record_marker);
            }
            other => panic!("expected WarnSoftwareAndContinue, got {other:?}"),
        }

        // Repeat launch after marker exists stays silent.
        assert_eq!(
            decide_action(&outcome, Locale::SimplifiedChinese, true, true, false),
            PreflightAction::Continue
        );

        // CI or headless suppresses both GUI dialog and marker persistence so a
        // later interactive launch still informs the user once.
        let headless = decide_action(&outcome, Locale::English, false, false, false);
        assert!(matches!(
            headless,
            PreflightAction::WarnSoftwareAndContinue {
                show_dialog: false,
                record_marker: false,
                ..
            }
        ));
        let ci = decide_action(&outcome, Locale::English, false, true, true);
        assert!(matches!(
            ci,
            PreflightAction::WarnSoftwareAndContinue {
                show_dialog: false,
                record_marker: false,
                ..
            }
        ));
    }

    #[test]
    fn unavailable_vulkan_aborts_with_exit_71_and_web_edition_url() {
        let outcome = VulkanProbeOutcome::Unavailable {
            reason: "failed to load libvulkan.so.1".to_string(),
        };
        match decide_action(&outcome, Locale::English, false, true, false) {
            PreflightAction::AbortUnavailable {
                exit_code,
                stderr_message,
                dialog_body,
                show_dialog,
                ..
            } => {
                assert_eq!(exit_code, VULKAN_UNAVAILABLE_EXIT_CODE);
                assert_eq!(exit_code, 71);
                assert!(stderr_message.contains(WEB_EDITION_URL));
                assert!(dialog_body.contains(WEB_EDITION_URL));
                assert!(show_dialog);
            }
            other => panic!("expected AbortUnavailable, got {other:?}"),
        }

        // CI suppresses blocking dialog so automated smoke never hangs.
        assert!(matches!(
            decide_action(&outcome, Locale::SimplifiedChinese, false, true, true),
            PreflightAction::AbortUnavailable {
                exit_code: 71,
                show_dialog: false,
                ..
            }
        ));
    }

    #[test]
    fn dialog_commands_use_safe_argv_without_markup_or_shell() {
        let commands =
            build_dialog_commands(DialogKind::Error, "Title", "Body with $(shell) & <markup>");
        assert_eq!(commands[0].0, "zenity");
        assert!(commands[0].1.iter().any(|arg| arg == "--no-markup"));
        assert!(commands[0].1.iter().any(|arg| arg == "--error"));
        assert_eq!(commands[1].0, "kdialog");
        assert!(commands[1].1.iter().any(|arg| arg == "--error"));
    }

    #[test]
    fn probe_only_line_is_structured_for_all_outcomes() {
        assert!(
            format_probe_only_line(&VulkanProbeOutcome::Unavailable {
                reason: "missing".to_string()
            })
            .starts_with("imgconvert vulkan probe: unavailable ")
        );
        assert!(
            format_probe_only_line(&VulkanProbeOutcome::SoftwareOnly {
                adapters: vec![sample_adapter("llvmpipe", VulkanDeviceKind::Software)]
            })
            .starts_with("imgconvert vulkan probe: software ")
        );
        assert!(
            format_probe_only_line(&VulkanProbeOutcome::HardwareAvailable {
                adapters: vec![sample_adapter("RADV", VulkanDeviceKind::Hardware)],
                has_vulkan_13: true,
            })
            .starts_with("imgconvert vulkan probe: hardware vulkan13=true ")
        );
    }

    #[test]
    fn software_notice_marker_persists_only_when_dialog_helper_succeeds() {
        let dir = std::env::temp_dir().join(format!(
            "imgconvert-vulkan-marker-test-{}",
            std::process::id()
        ));
        let marker = dir.join(SOFTWARE_NOTICE_MARKER);
        let _ = fs::remove_dir_all(&dir);

        // Missing dialog helpers must not write the marker.
        assert!(!spawn_dialog_with_commands(
            &[("imgconvert-nonexistent-dialog-helper", Vec::new())],
            true,
            Some(marker.clone()),
        ));
        assert!(!marker.exists());

        #[cfg(unix)]
        {
            fn pick_unix_helper(candidates: &[&'static str]) -> &'static str {
                candidates
                    .iter()
                    .copied()
                    .find(|path| Path::new(path).is_file())
                    .unwrap_or_else(|| panic!("expected one of {candidates:?} to exist on Unix"))
            }

            let false_bin = pick_unix_helper(&["/bin/false", "/usr/bin/false"]);
            let true_bin = pick_unix_helper(&["/bin/true", "/usr/bin/true"]);

            // A helper that launches and fails must not write the marker.
            assert!(spawn_dialog_with_commands(
                &[(false_bin, Vec::new())],
                true,
                Some(marker.clone()),
            ));
            assert!(!marker.exists());

            // A helper that launches and succeeds writes the marker.
            assert!(spawn_dialog_with_commands(
                &[(true_bin, Vec::new())],
                true,
                Some(marker.clone()),
            ));
            assert!(marker.is_file());
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
