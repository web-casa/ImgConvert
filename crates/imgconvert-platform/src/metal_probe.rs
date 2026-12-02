// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

//! Dynamic macOS Metal GPU availability probe.
//!
//! Loading `Metal.framework` dynamically via `dlopen` avoids adding any new
//! crate dependency or changing `Cargo.lock`, while allowing pre-window checks
//! to detect missing or non-functional Metal devices (for example on macOS
//! x86_64 VMs without GPU passthrough or with incomplete iGPU framebuffer
//! setup) before GPUI attempts to open a window.

/// Summary of an enumerated macOS Metal device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MetalDeviceSummary {
    pub name: String,
    pub is_low_power: bool,
    pub has_unified_memory: bool,
    pub is_removable: bool,
    pub is_headless: bool,
    pub command_queue_ok: bool,
}

impl MetalDeviceSummary {
    /// Formats device name and key capability flags for single-line diagnostics.
    pub fn display_label(&self) -> String {
        let name = if self.name.trim().is_empty() {
            "<unnamed>"
        } else {
            self.name.trim()
        };
        format!(
            "{name} (low_power={}, unified_memory={}, removable={}, headless={}, command_queue={})",
            self.is_low_power,
            self.has_unified_memory,
            self.is_removable,
            self.is_headless,
            if self.command_queue_ok {
                "ok"
            } else {
                "failed"
            }
        )
    }
}

/// Result of probing the host's macOS Metal availability before opening a GPUI window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MetalProbeOutcome {
    /// At least one Metal device can create a command queue.
    Available { devices: Vec<MetalDeviceSummary> },
    /// Metal could not be loaded, no device was found, or no device could create
    /// a usable command queue.
    Unavailable { reason: String },
    /// Not running on macOS; Metal probing does not apply to this platform.
    NotApplicable,
}

/// Classifies enumerated macOS Metal devices into a startup outcome.
///
/// Guarantees that [`MetalProbeOutcome::Available`] always carries at least one
/// device whose `newCommandQueue` probe succeeded.
pub fn classify_devices(devices: Vec<MetalDeviceSummary>) -> MetalProbeOutcome {
    if devices.is_empty() {
        return MetalProbeOutcome::Unavailable {
            reason: "no Metal GPU device was found".to_string(),
        };
    }

    if devices.iter().any(|device| device.command_queue_ok) {
        return MetalProbeOutcome::Available { devices };
    }

    let summary = devices
        .iter()
        .map(MetalDeviceSummary::display_label)
        .collect::<Vec<_>>()
        .join(", ");
    MetalProbeOutcome::Unavailable {
        reason: format!("enumerated Metal device(s) could not create a command queue ({summary})"),
    }
}

/// Probes macOS Metal availability dynamically.
/// On non-macOS targets Metal is not used, so this reports [`MetalProbeOutcome::NotApplicable`].
#[cfg(not(target_os = "macos"))]
pub fn probe_macos_metal() -> MetalProbeOutcome {
    MetalProbeOutcome::NotApplicable
}

/// Probes macOS Metal availability dynamically without adding external crates.
#[cfg(target_os = "macos")]
pub fn probe_macos_metal() -> MetalProbeOutcome {
    macos::probe()
}

/// Returns whether the current process is attached to an interactive local
/// macOS WindowServer GUI session (excluding SSH sessions).
/// On non-macOS targets this always returns `false`.
pub fn has_macos_gui_session() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::has_gui_session()
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// Displays a bounded-timeout CoreFoundation stop alert on macOS when Metal
/// graphics acceleration is unavailable. No-op on non-macOS targets.
pub fn show_macos_stop_alert(title: &str, body: &str) {
    #[cfg(target_os = "macos")]
    {
        macos::show_stop_alert(title, body);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (title, body);
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::{c_char, c_void, CStr};
    use std::ptr;

    use super::{classify_devices, MetalDeviceSummary, MetalProbeOutcome};

    const METAL_FRAMEWORK_PATH: &[u8] = b"/System/Library/Frameworks/Metal.framework/Metal\0";
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_USER_NOTIFICATION_STOP_ALERT_LEVEL: usize = 0;
    const ALERT_TIMEOUT_SECONDS: f64 = 15.0;

    type MsgSendRespondsFn = unsafe extern "C" fn(*mut c_void, *const c_void, *const c_void) -> i8;
    type MsgSendBoolFn = unsafe extern "C" fn(*mut c_void, *const c_void) -> i8;
    type MsgSendPtrFn = unsafe extern "C" fn(*mut c_void, *const c_void) -> *mut c_void;
    type MsgSendCStrFn = unsafe extern "C" fn(*mut c_void, *const c_void) -> *const c_char;
    type MsgSendVoidFn = unsafe extern "C" fn(*mut c_void, *const c_void);
    type MtlCopyAllDevicesFn = unsafe extern "C" fn() -> *const c_void;
    type MtlCreateSystemDefaultDeviceFn = unsafe extern "C" fn() -> *mut c_void;

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFArrayGetCount(the_array: *const c_void) -> isize;
        fn CFArrayGetValueAtIndex(the_array: *const c_void, idx: isize) -> *const c_void;
        fn CFStringCreateWithBytes(
            alloc: *const c_void,
            bytes: *const u8,
            num_bytes: isize,
            encoding: u32,
            is_external_representation: u8,
        ) -> *const c_void;
        fn CFUserNotificationDisplayAlert(
            timeout: f64,
            flags: usize,
            icon_url: *const c_void,
            sound_url: *const c_void,
            localization_url: *const c_void,
            alert_header: *const c_void,
            alert_message: *const c_void,
            default_button_title: *const c_void,
            alternate_button_title: *const c_void,
            other_button_title: *const c_void,
            response_flags: *mut usize,
        ) -> i32;
        fn CFRelease(cf: *const c_void);
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGMainDisplayID() -> u32;
    }

    #[link(name = "objc")]
    extern "C" {
        fn objc_autoreleasePoolPush() -> *mut c_void;
        fn objc_autoreleasePoolPop(pool: *mut c_void);
        fn sel_registerName(name: *const c_char) -> *const c_void;
        fn objc_msgSend();
    }

    struct AutoreleasePool(*mut c_void);

    impl AutoreleasePool {
        fn push() -> Self {
            // SAFETY: Objective-C runtime autorelease pool push on the current thread.
            Self(unsafe { objc_autoreleasePoolPush() })
        }
    }

    impl Drop for AutoreleasePool {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: Matches `objc_autoreleasePoolPush` in LIFO order on the same thread.
                unsafe { objc_autoreleasePoolPop(self.0) };
            }
        }
    }

    struct DynamicLibrary(*mut c_void);

    impl DynamicLibrary {
        fn open(path_nul: &[u8]) -> Option<Self> {
            // SAFETY: `path_nul` is a static NUL-terminated C string.
            let handle = unsafe { libc::dlopen(path_nul.as_ptr().cast(), libc::RTLD_LAZY) };
            if handle.is_null() {
                None
            } else {
                Some(Self(handle))
            }
        }

        fn symbol(&self, name_nul: &[u8]) -> Option<*mut c_void> {
            // SAFETY: `self.0` is a valid dlopen handle and `name_nul` is NUL-terminated.
            let sym = unsafe { libc::dlsym(self.0, name_nul.as_ptr().cast()) };
            if sym.is_null() {
                None
            } else {
                Some(sym)
            }
        }
    }

    impl Drop for DynamicLibrary {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` was opened by `dlopen`.
                unsafe {
                    libc::dlclose(self.0);
                }
            }
        }
    }

    struct CfOwned(*const c_void);

    impl CfOwned {
        fn from_utf8(text: &str) -> Option<Self> {
            let bytes = text.as_bytes();
            let len = isize::try_from(bytes.len()).ok()?;
            // SAFETY: `bytes` points to valid UTF-8 for `len` bytes.
            let raw = unsafe {
                CFStringCreateWithBytes(
                    ptr::null(),
                    bytes.as_ptr(),
                    len,
                    K_CF_STRING_ENCODING_UTF8,
                    0,
                )
            };
            if raw.is_null() {
                None
            } else {
                Some(Self(raw))
            }
        }
    }

    impl Drop for CfOwned {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: `self.0` is a retained CoreFoundation/Objective-C object.
                unsafe { CFRelease(self.0) };
            }
        }
    }

    unsafe fn sel(name_nul: &[u8]) -> *const c_void {
        sel_registerName(name_nul.as_ptr().cast())
    }

    unsafe fn responds_to_selector(obj: *mut c_void, selector: *const c_void) -> bool {
        let f = std::mem::transmute::<*const (), MsgSendRespondsFn>(objc_msgSend as *const ());
        f(obj, sel(b"respondsToSelector:\0"), selector) != 0
    }

    unsafe fn msg_send_bool(obj: *mut c_void, selector_nul: &[u8]) -> bool {
        let selector = sel(selector_nul);
        if !responds_to_selector(obj, selector) {
            return false;
        }
        let f = std::mem::transmute::<*const (), MsgSendBoolFn>(objc_msgSend as *const ());
        f(obj, selector) != 0
    }

    unsafe fn msg_send_ptr(obj: *mut c_void, selector_nul: &[u8]) -> *mut c_void {
        let selector = sel(selector_nul);
        if !responds_to_selector(obj, selector) {
            return ptr::null_mut();
        }
        let f = std::mem::transmute::<*const (), MsgSendPtrFn>(objc_msgSend as *const ());
        f(obj, selector)
    }

    unsafe fn msg_send_cstr(obj: *mut c_void, selector_nul: &[u8]) -> *const c_char {
        let selector = sel(selector_nul);
        if !responds_to_selector(obj, selector) {
            return ptr::null();
        }
        let f = std::mem::transmute::<*const (), MsgSendCStrFn>(objc_msgSend as *const ());
        f(obj, selector)
    }

    unsafe fn msg_send_release(obj: *mut c_void) {
        if obj.is_null() {
            return;
        }
        let f = std::mem::transmute::<*const (), MsgSendVoidFn>(objc_msgSend as *const ());
        f(obj, sel(b"release\0"));
    }

    unsafe fn inspect_device(device: *mut c_void) -> MetalDeviceSummary {
        let name_ns = msg_send_ptr(device, b"name\0");
        let name = if name_ns.is_null() {
            "<unnamed>".to_string()
        } else {
            let utf8 = msg_send_cstr(name_ns, b"UTF8String\0");
            if utf8.is_null() {
                "<unnamed>".to_string()
            } else {
                let raw = CStr::from_ptr(utf8).to_string_lossy().trim().to_string();
                if raw.is_empty() {
                    "<unnamed>".to_string()
                } else {
                    raw
                }
            }
        };

        let is_low_power = msg_send_bool(device, b"isLowPower\0");
        let has_unified_memory = msg_send_bool(device, b"hasUnifiedMemory\0");
        let is_removable = msg_send_bool(device, b"isRemovable\0");
        let is_headless = msg_send_bool(device, b"isHeadless\0");

        let queue = msg_send_ptr(device, b"newCommandQueue\0");
        let command_queue_ok = !queue.is_null();
        if !queue.is_null() {
            msg_send_release(queue);
        }

        MetalDeviceSummary {
            name,
            is_low_power,
            has_unified_memory,
            is_removable,
            is_headless,
            command_queue_ok,
        }
    }

    pub(super) fn has_gui_session() -> bool {
        if std::env::var_os("SSH_CONNECTION").is_some() || std::env::var_os("SSH_TTY").is_some() {
            return false;
        }
        // SAFETY: `CGMainDisplayID` is a public CoreGraphics query returning 0
        // (`kCGNullDirectDisplay`) when no WindowServer display session is attached.
        unsafe { CGMainDisplayID() != 0 }
    }

    pub(super) fn show_stop_alert(title: &str, body: &str) {
        let Some(header) = CfOwned::from_utf8(title) else {
            return;
        };
        let Some(message) = CfOwned::from_utf8(body) else {
            return;
        };
        let mut response_flags: usize = 0;
        // SAFETY: Public CoreFoundation alert API with owned CFStrings and bounded timeout.
        unsafe {
            let _ = CFUserNotificationDisplayAlert(
                ALERT_TIMEOUT_SECONDS,
                K_CF_USER_NOTIFICATION_STOP_ALERT_LEVEL,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                header.0,
                message.0,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::from_mut(&mut response_flags),
            );
        }
    }

    pub(super) fn probe() -> MetalProbeOutcome {
        // Open `Metal.framework` before pushing the autorelease pool so the
        // pool drains before `dlclose` runs on drop.
        let Some(metal) = DynamicLibrary::open(METAL_FRAMEWORK_PATH) else {
            return MetalProbeOutcome::Unavailable {
                reason: "failed to load Metal.framework".to_string(),
            };
        };
        let _pool = AutoreleasePool::push();

        let mut devices = Vec::new();
        let copy_all_sym = metal.symbol(b"MTLCopyAllDevices\0");

        if let Some(sym) = copy_all_sym {
            // SAFETY: `MTLCopyAllDevices` returns a retained CFArray/NSArray of id<MTLDevice>.
            let copy_all = unsafe { std::mem::transmute::<*mut c_void, MtlCopyAllDevicesFn>(sym) };
            let array = unsafe { copy_all() };
            if !array.is_null() {
                let _owned_array = CfOwned(array);
                let count = unsafe { CFArrayGetCount(array) };
                for index in 0..count {
                    let device = unsafe { CFArrayGetValueAtIndex(array, index) }.cast_mut();
                    if !device.is_null() {
                        devices.push(unsafe { inspect_device(device) });
                    }
                }
            }
        }

        // Mirror `gpui-pre-apple`: if `MTLCopyAllDevices` returned an empty
        // array, fall back to `MTLCreateSystemDefaultDevice`.
        if devices.is_empty() {
            if let Some(default_sym) = metal.symbol(b"MTLCreateSystemDefaultDevice\0") {
                // SAFETY: `MTLCreateSystemDefaultDevice` returns a retained id<MTLDevice> or NULL.
                let create_default = unsafe {
                    std::mem::transmute::<*mut c_void, MtlCreateSystemDefaultDeviceFn>(default_sym)
                };
                let device = unsafe { create_default() };
                if !device.is_null() {
                    devices.push(unsafe { inspect_device(device) });
                    unsafe { msg_send_release(device) };
                }
            } else if copy_all_sym.is_none() {
                return MetalProbeOutcome::Unavailable {
                    reason: "Metal.framework did not expose device enumeration symbols".to_string(),
                };
            }
        }

        classify_devices(devices)
    }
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
    fn empty_devices_report_unavailable() {
        assert_eq!(
            classify_devices(Vec::new()),
            MetalProbeOutcome::Unavailable {
                reason: "no Metal GPU device was found".to_string(),
            }
        );
    }

    #[test]
    fn working_uhd_p630_reports_available() {
        let outcome = classify_devices(vec![uhd_p630(true)]);
        match outcome {
            MetalProbeOutcome::Available { devices } => {
                assert_eq!(devices.len(), 1);
                assert!(devices[0]
                    .display_label()
                    .contains("Intel(R) UHD Graphics P630"));
                assert!(devices[0].display_label().contains("command_queue=ok"));
            }
            other => panic!("expected Available, got {other:?}"),
        }
    }

    #[test]
    fn broken_passthrough_device_without_command_queue_reports_unavailable() {
        let outcome = classify_devices(vec![uhd_p630(false)]);
        match outcome {
            MetalProbeOutcome::Unavailable { reason } => {
                assert!(reason.contains("could not create a command queue"));
                assert!(reason.contains("Intel(R) UHD Graphics P630"));
                assert!(reason.contains("command_queue=failed"));
            }
            other => panic!("expected Unavailable, got {other:?}"),
        }
    }

    #[test]
    fn blank_device_name_falls_back_to_unnamed_label() {
        let unnamed = MetalDeviceSummary {
            name: "   ".to_string(),
            is_low_power: false,
            has_unified_memory: false,
            is_removable: false,
            is_headless: true,
            command_queue_ok: true,
        };
        assert!(unnamed.display_label().starts_with("<unnamed> ("));
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn non_macos_probe_reports_not_applicable() {
        assert_eq!(probe_macos_metal(), MetalProbeOutcome::NotApplicable);
    }
}
