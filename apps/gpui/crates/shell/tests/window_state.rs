// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

//! The main window reopens where the saved state says and saves it on quit.

use gpui_kit::{AppContext as _, TestAppContext};
use imgconvert_backend::settings::Settings;
use imgconvert_gpui::window_state::{self, Kind, Rect, Saved};
use imgconvert_gpui::{init_app, open_main_window};
use imgconvert_gpui_shared::{SettingsModel, lifecycle, services};

fn state_file(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("imgconvert-ws-{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join(window_state::FILE_NAME)
}

fn open(cx: &mut TestAppContext, path: &std::path::Path) -> gpui_kit::AnyWindowHandle {
    cx.update(|cx| {
        services::init_with_settings(cx, || SettingsModel::in_memory(Settings::default()));
        init_app(cx);
        window_state::install(path.to_path_buf(), cx);
        open_main_window(cx).expect("open main window").0
    })
}

fn placed(cx: &mut TestAppContext, handle: gpui_kit::AnyWindowHandle) -> Rect {
    cx.update_window(handle, |_, window, _| {
        let (frame, content) = (window.bounds(), window.viewport_size());
        Rect {
            x: frame.origin.x.as_f32(),
            y: frame.origin.y.as_f32(),
            w: content.width.as_f32(),
            h: content.height.as_f32(),
        }
    })
    .unwrap()
}

#[gpui_kit::test]
fn the_window_reopens_at_the_saved_place_and_saves_it_on_quit(cx: &mut TestAppContext) {
    let path = state_file("saved");
    let restore = Rect {
        x: 200.,
        y: 150.,
        w: 900.,
        h: 600.,
    };
    window_state::store(
        &path,
        &Saved {
            kind: Kind::Windowed,
            maximized: false,
            restore,
            display_uuid: Some("a display that is gone".into()),
        },
    )
    .unwrap();
    let handle = open(cx, &path);
    cx.run_until_parked();
    assert_eq!(placed(cx, handle), restore);

    cx.update(lifecycle::run_before_quit_hooks);
    let saved = window_state::load(&path).expect("saved on quit");
    assert_eq!(saved.restore, restore);
    assert_eq!(saved.kind, Kind::Windowed);
    assert!(saved.display_uuid.is_some(), "records the test display");
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
}

#[gpui_kit::test]
fn a_damaged_file_opens_the_default_window(cx: &mut TestAppContext) {
    let path = state_file("damaged");
    std::fs::write(&path, b"not json").unwrap();
    let handle = open(cx, &path);
    cx.run_until_parked();
    let rect = placed(cx, handle);
    assert_eq!((rect.w, rect.h), window_state::DEFAULT_SIZE);
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
}

#[gpui_kit::test]
fn closing_from_inside_the_window_keeps_full_screen(cx: &mut TestAppContext) {
    let path = state_file("close");
    let handle = open(cx, &path);
    cx.run_until_parked();
    cx.update_window(handle, |_, window, _| window.toggle_fullscreen())
        .unwrap();
    // Entering full screen resizes the window, which is what the state
    // follows.
    cx.simulate_window_resize(
        handle,
        gpui_kit::size(gpui_kit::px(1_920.), gpui_kit::px(1_080.)),
    );
    cx.run_until_parked();
    // The close button and the menus quit inside the window's own update.
    cx.update_window(handle, |_, _, cx| {
        imgconvert_gpui::lifecycle::window_should_close(cx)
    })
    .unwrap();
    cx.run_until_parked();
    let saved = window_state::load(&path).expect("saved on close");
    assert_eq!(saved.kind, Kind::Fullscreen);
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
}

#[gpui_kit::test]
fn leaving_full_screen_then_closing_reopens_windowed(cx: &mut TestAppContext) {
    let path = state_file("exit-fs");
    let handle = open(cx, &path);
    cx.run_until_parked();
    cx.update_window(handle, |_, window, _| window.toggle_fullscreen())
        .unwrap();
    cx.simulate_window_resize(
        handle,
        gpui_kit::size(gpui_kit::px(1_920.), gpui_kit::px(1_080.)),
    );
    // AppKit resizes before it reports the exit: the last resize still
    // sees full screen.
    cx.simulate_window_resize(
        handle,
        gpui_kit::size(gpui_kit::px(1_080.), gpui_kit::px(720.)),
    );
    cx.update_window(handle, |_, window, _| window.toggle_fullscreen())
        .unwrap();
    cx.update_window(handle, |_, window, cx| {
        window_state::note_mode(window, cx);
        imgconvert_gpui::lifecycle::window_should_close(cx)
    })
    .unwrap();
    cx.run_until_parked();
    assert_eq!(window_state::load(&path).unwrap().kind, Kind::Windowed);
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
}

#[test]
fn store_creates_missing_parent_directories() {
    let root = std::env::temp_dir().join(format!("imgconvert-ws-nested-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&root);
    let path = root
        .join("nested")
        .join("profile")
        .join(window_state::FILE_NAME);
    let state = Saved {
        kind: Kind::Windowed,
        maximized: false,
        restore: Rect {
            x: 100.,
            y: 80.,
            w: 960.,
            h: 640.,
        },
        display_uuid: None,
    };
    window_state::store(&path, &state).expect("must create missing parent directories");
    assert_eq!(window_state::load(&path), Some(state));
    let _ = std::fs::remove_dir_all(&root);
}

#[gpui_kit::test]
fn closing_immediately_after_resize_keeps_recent_windowed_bounds(cx: &mut TestAppContext) {
    let path = state_file("immediate-close");
    let handle = open(cx, &path);
    cx.run_until_parked();
    cx.simulate_window_resize(
        handle,
        gpui_kit::size(gpui_kit::px(940.), gpui_kit::px(580.)),
    );
    // Close inside the window's own update before the 500ms settle timer fires.
    cx.update_window(handle, |_, window, cx| {
        window.dispatch_action(Box::new(imgconvert_gpui::CloseWindow), cx);
    })
    .unwrap();
    cx.run_until_parked();
    let saved = window_state::load(&path).expect("saved on immediate close");
    assert_eq!(saved.kind, Kind::Windowed);
    assert_eq!((saved.restore.w, saved.restore.h), (940., 580.));
    std::fs::remove_dir_all(path.parent().unwrap()).ok();
}
