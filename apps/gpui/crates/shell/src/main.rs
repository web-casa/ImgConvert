// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

mod headless_smoke;

use gpui_kit::Global;
use imgconvert_backend::instance_lock::{self, AcquireOutcome, InstanceInfo, InstanceLock};
use imgconvert_backend::settings::Settings;
use imgconvert_backend::{paths, write_journal};
use imgconvert_gpui::{
    init_app, init_blocked_app, metal_preflight, open_blocked_window, open_main_window,
    probe_driver, vulkan_preflight, window_state,
};
use imgconvert_gpui_shared::i18n::Locale;
use imgconvert_gpui_shared::{SettingsModel, perf_probe, services};

/// Marker flavor written to `instance.lock`; the Tauri line writes `tauri`.
const INSTANCE_FLAVOR: &str = "gpui";

/// Keeps the marker's file open for the application's lifetime.
struct HeldInstanceLock(#[allow(dead_code)] Option<InstanceLock>);

impl Global for HeldInstanceLock {}

enum Startup {
    /// The marker is ours (or could not be written at all).
    Run(Option<InstanceLock>),
    /// Another ImgConvert holds the marker; never touch the shared store.
    Blocked(Option<InstanceInfo>),
}

fn main() {
    perf_probe::init();
    perf_probe::mark("main_start", None);

    if headless_smoke::maybe_run() {
        return;
    }

    vulkan_preflight::run_or_exit();
    metal_preflight::run_or_exit();

    // Held for the whole run; the OS releases the lock when the process ends,
    // cleanly or not.
    let startup = acquire_instance_lock();

    let app = gpui_kit::application().with_assets(gpui_kit::assets::Assets);
    perf_probe::mark("rust_run", None);
    app.run(move |cx| {
        let instance_lock = match startup {
            Startup::Run(lock) => lock,
            Startup::Blocked(other) => {
                // Settings stay in memory: the other instance owns the file
                // and nothing here may schedule a write to it.
                services::init_with_settings(cx, || {
                    SettingsModel::in_memory(Settings::defaults_for(
                        Locale::from_environment().app_locale(),
                    ))
                });
                init_blocked_app(cx);
                match open_blocked_window(other, cx) {
                    Ok(_) => cx.activate(true),
                    Err(error) => {
                        eprintln!("imgconvert: another ImgConvert is running ({error:#})");
                        cx.quit();
                    }
                }
                return;
            }
        };
        // Before any conversion and while holding the marker, so every
        // journal found belongs to a process that has ended.
        if instance_lock.is_some() {
            recover_interrupted_writes();
        }
        cx.set_global(HeldInstanceLock(instance_lock));
        init_app(cx);
        if let Some(dir) = paths::app_data_dir() {
            window_state::install(dir.join(window_state::FILE_NAME), cx);
        }
        match open_main_window(cx) {
            Ok((window, workspace)) => {
                probe_driver::start(window, workspace, cx);
                cx.activate(true);
            }
            Err(error) => {
                eprintln!("imgconvert: cannot open the main window: {error:#}");
                cx.quit();
            }
        }
    });
}

/// Resolves output writes a previous run left unfinished (a forced quit, a
/// crash) and starts this run's write journal on a background thread so window
/// creation never stalls on filesystem I/O. Any conversion write waits for this
/// recovery to complete before recording or touching outputs.
fn recover_interrupted_writes() {
    let Some(dir) = paths::app_data_dir().map(|dir| dir.join(write_journal::JOURNAL_DIR_NAME))
    else {
        return;
    };
    write_journal::recover_and_install_in_background(dir, |result| match result {
        Ok(report) => {
            for path in &report.restored {
                eprintln!(
                    "imgconvert: restored the previous output {}",
                    path.display()
                );
            }
            if !report.removed.is_empty() || report.retained > 0 {
                eprintln!(
                    "imgconvert: removed {} leftover file(s) of interrupted writes; {} kept for later",
                    report.removed.len(),
                    report.retained
                );
            }
        }
        Err(error) => eprintln!("imgconvert: cannot start the write journal: {error}"),
    });
}

/// Takes the single-instance marker. Without a data directory or on an I/O
/// failure other than contention the shell still starts (and settings then
/// cannot be saved either, which the panel reports).
fn acquire_instance_lock() -> Startup {
    let Some(path) = paths::instance_lock_file() else {
        return Startup::Run(None);
    };
    let info = InstanceInfo::new(INSTANCE_FLAVOR, env!("CARGO_PKG_VERSION"));
    match instance_lock::acquire(&path, info) {
        Ok(AcquireOutcome::Acquired(lock)) => Startup::Run(Some(lock)),
        Ok(AcquireOutcome::HeldByOther(other)) => Startup::Blocked(other),
        Err(error) => {
            eprintln!(
                "imgconvert: cannot write the instance marker at {}: {error}",
                path.display()
            );
            Startup::Run(None)
        }
    }
}
