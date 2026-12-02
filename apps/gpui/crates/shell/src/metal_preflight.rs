// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

//! Pre-window macOS Metal readiness check.
//!
//! Runs before GPUI initializes its AppKit/Metal windowing stack:
//! - Missing or non-functional Metal GPU (for example a macOS x86_64 VM without
//!   GPU passthrough or with incomplete iGPU framebuffer initialization): prints
//!   a readable explanation and the official Web edition URL via stderr (and a
//!   bounded CoreFoundation alert when attached to a local GUI session), then
//!   exits with code `71`.
//! - Working Metal GPU (at least one device with `newCommandQueue` succeeding):
//!   continues silently.
//! - Headless smoke (`headless_smoke::maybe_run`), perf probes
//!   (`IMGCONVERT_PERF_PROBE`), and explicit opt-out
//!   (`IMGCONVERT_SKIP_METAL_PROBE=1`) are never blocked.

use imgconvert_backend::metal_probe::{
    MetalDeviceSummary, MetalProbeOutcome, has_macos_gui_session, probe_macos_metal,
    show_macos_stop_alert,
};
use imgconvert_gpui_shared::i18n::Locale;

/// Process exit code used when GPU acceleration is unavailable for GUI startup
/// (shared with Linux Vulkan preflight).
pub const METAL_UNAVAILABLE_EXIT_CODE: i32 = 71;

/// Official web edition URL surfaced when native Metal acceleration is missing.
pub const WEB_EDITION_URL: &str = "https://imgconvert.web.casa/";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MetalPreflightAction {
    Continue,
    AbortUnavailable {
        exit_code: i32,
        stderr_message: String,
        dialog_title: String,
        dialog_body: String,
        show_dialog: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetPlatform {
    Macos,
    Linux,
    Other,
}

impl TargetPlatform {
    const fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::Macos
        } else if cfg!(target_os = "linux") {
            Self::Linux
        } else {
            Self::Other
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeOnlyMode {
    RunStartupCheck,
    ProbeMetalAndExit,
    PrintNonGpuPlatformAndExit,
}

/// Evaluates whether a probe-only environment variable applies on the current
/// platform without interfering with platform-specific startup guards:
/// - macOS: `IMGCONVERT_METAL_PROBE_ONLY=1` or `IMGCONVERT_GPU_PROBE_ONLY=1`
///   runs `probe_macos_metal()` (`0` if usable, `71` if unavailable).
/// - Linux: handled upstream by `vulkan_preflight` (`IMGCONVERT_GPU_PROBE_ONLY=1`
///   and `IMGCONVERT_VULKAN_PROBE_ONLY=1`); `IMGCONVERT_METAL_PROBE_ONLY=1` is ignored.
/// - Other targets (e.g. Windows): `IMGCONVERT_GPU_PROBE_ONLY=1` prints
///   `not-applicable` and exits `0`.
pub fn resolve_probe_only_mode(
    platform: TargetPlatform,
    metal_probe_only: bool,
    gpu_probe_only: bool,
) -> ProbeOnlyMode {
    match platform {
        TargetPlatform::Macos if metal_probe_only || gpu_probe_only => {
            ProbeOnlyMode::ProbeMetalAndExit
        }
        TargetPlatform::Other if gpu_probe_only => ProbeOnlyMode::PrintNonGpuPlatformAndExit,
        _ => ProbeOnlyMode::RunStartupCheck,
    }
}

/// Evaluates the pre-window macOS Metal check. Exits with code `71` when Metal
/// is unavailable for GUI startup, or runs in diagnostic probe-only mode when
/// `IMGCONVERT_METAL_PROBE_ONLY=1` (macOS only) or `IMGCONVERT_GPU_PROBE_ONLY=1`
/// (macOS / non-Linux non-macOS targets) is set.
pub fn run_or_exit() {
    match resolve_probe_only_mode(
        TargetPlatform::current(),
        env_truthy("IMGCONVERT_METAL_PROBE_ONLY"),
        env_truthy("IMGCONVERT_GPU_PROBE_ONLY"),
    ) {
        ProbeOnlyMode::ProbeMetalAndExit => {
            let outcome = probe_macos_metal();
            println!("{}", format_probe_only_line(&outcome));
            if matches!(outcome, MetalProbeOutcome::Unavailable { .. }) {
                std::process::exit(METAL_UNAVAILABLE_EXIT_CODE);
            }
            std::process::exit(0);
        }
        ProbeOnlyMode::PrintNonGpuPlatformAndExit => {
            println!(
                "imgconvert gpu probe: not-applicable platform={}",
                std::env::consts::OS
            );
            std::process::exit(0);
        }
        ProbeOnlyMode::RunStartupCheck => {}
    }

    if !cfg!(target_os = "macos") {
        return;
    }

    if std::env::var_os("IMGCONVERT_PERF_PROBE").is_some()
        || env_truthy("IMGCONVERT_SKIP_METAL_PROBE")
    {
        return;
    }

    let outcome = probe_macos_metal();
    if let Some(warning) = mixed_device_warning(&outcome) {
        eprintln!("{warning}");
    }
    let locale = Locale::from_environment();
    let has_gui_session = has_macos_gui_session();
    let is_ci = env_truthy("CI");

    match decide_action(&outcome, locale, has_gui_session, is_ci) {
        MetalPreflightAction::Continue => {}
        MetalPreflightAction::AbortUnavailable {
            exit_code,
            stderr_message,
            dialog_title,
            dialog_body,
            show_dialog,
        } => {
            eprintln!("{stderr_message}");
            if show_dialog {
                show_macos_stop_alert(&dialog_title, &dialog_body);
            }
            std::process::exit(exit_code);
        }
    }
}

/// Pure decision function mapping a Metal probe outcome and environment flags
/// to the concrete startup action.
pub fn decide_action(
    outcome: &MetalProbeOutcome,
    locale: Locale,
    has_gui_session: bool,
    is_ci: bool,
) -> MetalPreflightAction {
    let interactive = has_gui_session && !is_ci;
    match outcome {
        MetalProbeOutcome::Available { .. } | MetalProbeOutcome::NotApplicable => {
            MetalPreflightAction::Continue
        }
        MetalProbeOutcome::Unavailable { reason } => {
            let (dialog_title, dialog_body) = unavailable_copy(locale, reason);
            MetalPreflightAction::AbortUnavailable {
                exit_code: METAL_UNAVAILABLE_EXIT_CODE,
                stderr_message: format!(
                    "imgconvert: macOS Metal GPU acceleration is unavailable ({reason}). Ensure a Metal-capable GPU (or VM GPU passthrough) is enabled, or use the Web edition at {WEB_EDITION_URL}"
                ),
                dialog_title,
                dialog_body,
                show_dialog: interactive,
            }
        }
    }
}

/// Formats a stable single-line diagnostic for `IMGCONVERT_METAL_PROBE_ONLY=1`
/// and `IMGCONVERT_GPU_PROBE_ONLY=1` on macOS.
pub fn format_probe_only_line(outcome: &MetalProbeOutcome) -> String {
    match outcome {
        MetalProbeOutcome::Available { devices } => format!(
            "imgconvert metal probe: available devices={}",
            summarize_devices(devices)
        ),
        MetalProbeOutcome::Unavailable { reason } => {
            format!("imgconvert metal probe: unavailable reason={reason}")
        }
        MetalProbeOutcome::NotApplicable => "imgconvert metal probe: not-applicable".to_string(),
    }
}

/// Returns a non-blocking warning if at least one usable Metal GPU is present
/// alongside one or more devices whose `newCommandQueue` check failed.
pub fn mixed_device_warning(outcome: &MetalProbeOutcome) -> Option<String> {
    let MetalProbeOutcome::Available { devices } = outcome else {
        return None;
    };
    let failed: Vec<String> = devices
        .iter()
        .filter(|device| !device.command_queue_ok)
        .map(MetalDeviceSummary::display_label)
        .collect();
    if failed.is_empty() {
        None
    } else {
        Some(format!(
            "imgconvert: warning: some enumerated Metal device(s) failed command-queue initialization ({}); continuing with usable Metal device(s).",
            failed.join(", ")
        ))
    }
}

fn summarize_devices(devices: &[MetalDeviceSummary]) -> String {
    if devices.is_empty() {
        "none".to_string()
    } else {
        devices
            .iter()
            .map(MetalDeviceSummary::display_label)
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

fn unavailable_copy(locale: Locale, reason: &str) -> (String, String) {
    if is_chinese(locale) {
        (
            "ImgConvert 需要 Metal 图形支持".to_string(),
            format!(
                "当前 macOS 环境未检测到可用的 Metal 图形设备（{reason}），无法启动桌面窗口。\n\n若在虚拟机中运行，请确认已直通支持 Metal 的显卡/核显并完成驱动配置；或直接使用网页版：{WEB_EDITION_URL}"
            ),
        )
    } else {
        (
            "ImgConvert Requires Metal Graphics Support".to_string(),
            format!(
                "No usable macOS Metal GPU device was detected ({reason}), so the desktop window cannot start.\n\nIf running inside a VM, verify that a Metal-capable GPU/iGPU passthrough device is active, or use the Web edition directly at {WEB_EDITION_URL}"
            ),
        )
    }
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

    fn uhd_p630(command_queue_ok: bool) -> MetalDeviceSummary {
        MetalDeviceSummary {
            name: "Intel(R) UHD Graphics P630".to_string(),
            is_low_power: true,
            has_unified_memory: true,
            is_removable: false,
            is_headless: false,
            command_queue_ok,
        }
    }

    #[test]
    fn probe_only_mode_respects_platform_boundaries() {
        assert_eq!(
            resolve_probe_only_mode(TargetPlatform::Macos, true, false),
            ProbeOnlyMode::ProbeMetalAndExit
        );
        assert_eq!(
            resolve_probe_only_mode(TargetPlatform::Macos, false, true),
            ProbeOnlyMode::ProbeMetalAndExit
        );
        assert_eq!(
            resolve_probe_only_mode(TargetPlatform::Linux, true, false),
            ProbeOnlyMode::RunStartupCheck
        );
        assert_eq!(
            resolve_probe_only_mode(TargetPlatform::Other, true, false),
            ProbeOnlyMode::RunStartupCheck
        );
        assert_eq!(
            resolve_probe_only_mode(TargetPlatform::Other, false, true),
            ProbeOnlyMode::PrintNonGpuPlatformAndExit
        );
    }

    #[test]
    fn mixed_devices_emit_non_blocking_warning_for_failed_subset() {
        let mixed = MetalProbeOutcome::Available {
            devices: vec![uhd_p630(false), uhd_p630(true)],
        };
        let warning = mixed_device_warning(&mixed).expect("mixed devices should warn");
        assert!(warning.contains("command_queue=failed"));

        let clean = MetalProbeOutcome::Available {
            devices: vec![uhd_p630(true)],
        };
        assert_eq!(mixed_device_warning(&clean), None);
    }

    #[test]
    fn available_metal_device_continues_silently() {
        let outcome = MetalProbeOutcome::Available {
            devices: vec![uhd_p630(true)],
        };
        assert_eq!(
            decide_action(&outcome, Locale::English, true, false),
            MetalPreflightAction::Continue
        );
        let line = format_probe_only_line(&outcome);
        assert!(line.starts_with("imgconvert metal probe: available devices="));
        assert!(line.contains("Intel(R) UHD Graphics P630"));
        assert!(line.contains("command_queue=ok"));
    }

    #[test]
    fn not_applicable_continues_silently_and_formats_clearly() {
        assert_eq!(
            decide_action(
                &MetalProbeOutcome::NotApplicable,
                Locale::English,
                true,
                false
            ),
            MetalPreflightAction::Continue
        );
        assert_eq!(
            format_probe_only_line(&MetalProbeOutcome::NotApplicable),
            "imgconvert metal probe: not-applicable"
        );
    }

    #[test]
    fn unavailable_aborts_with_exit_71_and_localizes_copy() {
        let outcome = MetalProbeOutcome::Unavailable {
            reason: "no Metal GPU device was found".to_string(),
        };
        let zh = decide_action(&outcome, Locale::SimplifiedChinese, true, false);
        match zh {
            MetalPreflightAction::AbortUnavailable {
                exit_code,
                stderr_message,
                dialog_title,
                dialog_body,
                show_dialog,
            } => {
                assert_eq!(exit_code, METAL_UNAVAILABLE_EXIT_CODE);
                assert!(show_dialog);
                assert!(stderr_message.contains(WEB_EDITION_URL));
                assert!(dialog_title.contains("Metal"));
                assert!(dialog_body.contains("虚拟机"));
                assert!(dialog_body.contains(WEB_EDITION_URL));
            }
            MetalPreflightAction::Continue => panic!("expected AbortUnavailable, got Continue"),
        }

        let ci = decide_action(&outcome, Locale::English, true, true);
        match ci {
            MetalPreflightAction::AbortUnavailable {
                show_dialog,
                dialog_body,
                ..
            } => {
                assert!(!show_dialog);
                assert!(dialog_body.contains("passthrough"));
            }
            MetalPreflightAction::Continue => panic!("expected AbortUnavailable, got Continue"),
        }

        let ssh = decide_action(&outcome, Locale::English, false, false);
        match ssh {
            MetalPreflightAction::AbortUnavailable { show_dialog, .. } => assert!(!show_dialog),
            MetalPreflightAction::Continue => panic!("expected AbortUnavailable, got Continue"),
        }

        assert_eq!(
            format_probe_only_line(&outcome),
            "imgconvert metal probe: unavailable reason=no Metal GPU device was found"
        );
    }
}
