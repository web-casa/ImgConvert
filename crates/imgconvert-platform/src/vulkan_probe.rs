// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

//! Dynamic Linux Vulkan adapter probe using `ash::Entry::load()`.
//!
//! Loading `libvulkan.so.1` dynamically avoids adding a hard ELF `DT_NEEDED`
//! link dependency on Vulkan so binaries can still start cleanly, run headless
//! smoke/benchmarks, and present an actionable diagnostic (exit code 71) on
//! Linux hosts without Vulkan drivers.

/// Classification of a Vulkan physical device for GPUI desktop startup.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VulkanDeviceKind {
    /// Discrete, integrated, or virtual GPU hardware adapter.
    Hardware,
    /// CPU/software Vulkan implementation (such as Mesa llvmpipe/lavapipe).
    Software,
    /// Unrecognized or non-GPU Vulkan device type.
    Other,
}

/// Summary of an enumerated Vulkan physical device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VulkanAdapterSummary {
    pub name: String,
    pub kind: VulkanDeviceKind,
    pub api_major: u32,
    pub api_minor: u32,
    pub api_patch: u32,
}

impl VulkanAdapterSummary {
    /// Returns true if this adapter advertises Vulkan 1.3 or newer.
    pub fn supports_vulkan_13(&self) -> bool {
        (self.api_major, self.api_minor) >= (1, 3)
    }

    /// Formats the adapter name and Vulkan API version for diagnostics.
    pub fn display_label(&self) -> String {
        format!(
            "{} (Vulkan {}.{}.{})",
            self.name, self.api_major, self.api_minor, self.api_patch
        )
    }
}

/// Result of probing the host's Vulkan availability before opening a GPUI window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VulkanProbeOutcome {
    /// At least one hardware GPU adapter is available.
    HardwareAvailable {
        adapters: Vec<VulkanAdapterSummary>,
        has_vulkan_13: bool,
    },
    /// No hardware GPU adapter was found, but at least one CPU/software
    /// Vulkan renderer (e.g. llvmpipe) is available.
    SoftwareOnly { adapters: Vec<VulkanAdapterSummary> },
    /// `libvulkan.so.1` could not be loaded, Vulkan instance creation failed,
    /// or no usable physical device was reported.
    Unavailable { reason: String },
}

/// Classifies a list of enumerated Vulkan adapters into a startup outcome.
pub fn classify_adapters(adapters: Vec<VulkanAdapterSummary>) -> VulkanProbeOutcome {
    let hardware: Vec<VulkanAdapterSummary> = adapters
        .iter()
        .filter(|adapter| adapter.kind == VulkanDeviceKind::Hardware)
        .cloned()
        .collect();
    if !hardware.is_empty() {
        let has_vulkan_13 = hardware
            .iter()
            .any(VulkanAdapterSummary::supports_vulkan_13);
        return VulkanProbeOutcome::HardwareAvailable {
            adapters: hardware,
            has_vulkan_13,
        };
    }

    let software: Vec<VulkanAdapterSummary> = adapters
        .into_iter()
        .filter(|adapter| adapter.kind == VulkanDeviceKind::Software)
        .collect();
    if !software.is_empty() {
        return VulkanProbeOutcome::SoftwareOnly { adapters: software };
    }

    VulkanProbeOutcome::Unavailable {
        reason: "no usable Vulkan physical device was found".to_string(),
    }
}

/// Probes Linux Vulkan availability dynamically without hard-linking `libvulkan.so.1`.
/// On non-Linux targets GPUI uses Metal or Direct3D, so this reports available.
#[cfg(not(target_os = "linux"))]
pub fn probe_linux_vulkan() -> VulkanProbeOutcome {
    VulkanProbeOutcome::HardwareAvailable {
        adapters: Vec::new(),
        has_vulkan_13: true,
    }
}

/// Probes Linux Vulkan availability dynamically via `ash::Entry::load()`.
#[cfg(target_os = "linux")]
pub fn probe_linux_vulkan() -> VulkanProbeOutcome {
    struct InstanceGuard(ash::Instance);

    impl Drop for InstanceGuard {
        fn drop(&mut self) {
            // SAFETY: `self.0` is a valid `VkInstance` owned exclusively by this
            // guard, and no child Vulkan handles exist when the guard drops.
            unsafe {
                self.0.destroy_instance(None);
            }
        }
    }

    // SAFETY: `Entry::load` dynamically opens `libvulkan.so.1`. All subsequent
    // instance calls run synchronously while both `_entry` and `instance` remain
    // alive; `InstanceGuard` destroys the instance before `_entry` drops.
    let _entry = match unsafe { ash::Entry::load() } {
        Ok(entry) => entry,
        Err(error) => {
            return VulkanProbeOutcome::Unavailable {
                reason: format!("failed to load libvulkan.so.1: {error}"),
            };
        }
    };

    let create_info = ash::vk::InstanceCreateInfo::default();
    let instance = match unsafe { _entry.create_instance(&create_info, None) } {
        Ok(instance) => InstanceGuard(instance),
        Err(error) => {
            return VulkanProbeOutcome::Unavailable {
                reason: format!("vkCreateInstance failed: {error}"),
            };
        }
    };

    let devices = match unsafe { instance.0.enumerate_physical_devices() } {
        Ok(devices) => devices,
        Err(error) => {
            return VulkanProbeOutcome::Unavailable {
                reason: format!("vkEnumeratePhysicalDevices failed: {error}"),
            };
        }
    };

    let adapters = devices
        .into_iter()
        .map(|device| {
            // SAFETY: `device` was returned by `enumerate_physical_devices` on `instance.0`.
            let props = unsafe { instance.0.get_physical_device_properties(device) };
            let kind = match props.device_type {
                ash::vk::PhysicalDeviceType::DISCRETE_GPU
                | ash::vk::PhysicalDeviceType::INTEGRATED_GPU
                | ash::vk::PhysicalDeviceType::VIRTUAL_GPU => VulkanDeviceKind::Hardware,
                ash::vk::PhysicalDeviceType::CPU => VulkanDeviceKind::Software,
                _ => VulkanDeviceKind::Other,
            };
            VulkanAdapterSummary {
                name: decode_device_name(&props.device_name),
                kind,
                api_major: ash::vk::api_version_major(props.api_version),
                api_minor: ash::vk::api_version_minor(props.api_version),
                api_patch: ash::vk::api_version_patch(props.api_version),
            }
        })
        .collect();

    classify_adapters(adapters)
}

/// Returns true when the host exposes a hardware Vulkan 1.3+ adapter (or on non-Linux).
pub fn has_hardware_vulkan_13() -> bool {
    matches!(
        probe_linux_vulkan(),
        VulkanProbeOutcome::HardwareAvailable {
            has_vulkan_13: true,
            ..
        }
    )
}

#[cfg(any(target_os = "linux", test))]
#[allow(clippy::unnecessary_cast)] // c_char is i8 on x86_64 and u8 on aarch64.
fn decode_device_name(raw: &[std::ffi::c_char]) -> String {
    let bytes: Vec<u8> = raw
        .iter()
        .take_while(|&&ch| ch != 0)
        .map(|&ch| ch as u8)
        .collect();
    let text = String::from_utf8_lossy(&bytes).trim().to_string();
    if text.is_empty() {
        "Unknown Vulkan Device".to_string()
    } else {
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn adapter(name: &str, kind: VulkanDeviceKind, major: u32, minor: u32) -> VulkanAdapterSummary {
        VulkanAdapterSummary {
            name: name.to_string(),
            kind,
            api_major: major,
            api_minor: minor,
            api_patch: 0,
        }
    }

    #[test]
    fn empty_or_other_only_adapters_report_unavailable() {
        assert!(matches!(
            classify_adapters(Vec::new()),
            VulkanProbeOutcome::Unavailable { .. }
        ));
        assert!(matches!(
            classify_adapters(vec![adapter("Mystery", VulkanDeviceKind::Other, 1, 3)]),
            VulkanProbeOutcome::Unavailable { .. }
        ));
    }

    #[test]
    fn cpu_only_adapter_reports_software_only() {
        let outcome = classify_adapters(vec![adapter(
            "llvmpipe (LLVM 19.1.7, 128 bits)",
            VulkanDeviceKind::Software,
            1,
            3,
        )]);
        assert_eq!(
            outcome,
            VulkanProbeOutcome::SoftwareOnly {
                adapters: vec![adapter(
                    "llvmpipe (LLVM 19.1.7, 128 bits)",
                    VulkanDeviceKind::Software,
                    1,
                    3,
                )],
            }
        );
    }

    #[test]
    fn hardware_adapter_wins_over_software_and_tracks_vulkan_13() {
        let legacy = classify_adapters(vec![
            adapter("llvmpipe", VulkanDeviceKind::Software, 1, 3),
            adapter("Intel HD 520", VulkanDeviceKind::Hardware, 1, 2),
        ]);
        assert_eq!(
            legacy,
            VulkanProbeOutcome::HardwareAvailable {
                adapters: vec![adapter("Intel HD 520", VulkanDeviceKind::Hardware, 1, 2)],
                has_vulkan_13: false,
            }
        );

        let modern = classify_adapters(vec![
            adapter("llvmpipe", VulkanDeviceKind::Software, 1, 3),
            adapter("AMD Radeon RX 7800 XT", VulkanDeviceKind::Hardware, 1, 3),
        ]);
        assert_eq!(
            modern,
            VulkanProbeOutcome::HardwareAvailable {
                adapters: vec![adapter(
                    "AMD Radeon RX 7800 XT",
                    VulkanDeviceKind::Hardware,
                    1,
                    3
                )],
                has_vulkan_13: true,
            }
        );
    }

    #[test]
    fn decode_device_name_handles_nul_termination_and_blank_buffers() {
        let mut raw = [0 as std::ffi::c_char; 16];
        for (slot, byte) in raw.iter_mut().zip(b"Mesa llvmpipe\0XX") {
            *slot = *byte as std::ffi::c_char;
        }
        assert_eq!(decode_device_name(&raw), "Mesa llvmpipe");

        let blank = [b' ' as std::ffi::c_char; 4];
        assert_eq!(decode_device_name(&blank), "Unknown Vulkan Device");
    }

    #[test]
    fn host_vulkan_probe_completes_without_panicking() {
        let _outcome = probe_linux_vulkan();
    }
}
