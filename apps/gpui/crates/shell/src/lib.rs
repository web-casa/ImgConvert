// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

//! ImgConvert GPUI shell: initialization, the main window, menus, global
//! actions and the perf-probe driver. Feature logic lives in the queue and
//! workflow crates; this crate only composes them.

pub mod appearance;
pub mod blocked;
pub mod language;
pub mod lifecycle;
pub mod metal_preflight;
pub mod probe_driver;
pub mod vulkan_preflight;
pub mod window_state;
pub mod workspace;

use std::rc::Rc;

use gpui_kit::{
    Action, App, KeyBinding, KeyBindingContextPredicate, Menu, MenuItem, Window, actions,
};
use imgconvert_gpui_shared::i18n::{self, Locale, tr};
use imgconvert_gpui_shared::{AppModels, services, settings_model, theme};

pub use blocked::open_blocked_window;
pub use workspace::{Workspace, open_main_window};

actions!(
    imgconvert,
    [
        Quit,
        OpenFiles,
        About,
        OpenSettings,
        Minimize,
        Zoom,
        ToggleFullScreen,
        CloseWindow,
    ]
);

#[cfg(target_os = "macos")]
actions!(imgconvert, [HideApp, HideOtherApps, ShowAllApps]);

/// Minimal initialization for the secondary-instance blocked window: sets up
/// Kit, theme, locale, quit handling and Quit/Close shortcuts without
/// installing file-import, settings, About or updater actions.
pub fn init_blocked_app(cx: &mut App) {
    gpui_kit::init(cx);
    theme::install(cx);
    let locale = AppModels::global(cx).settings().read(cx).settings().locale;
    i18n::set_locale(Locale::from_app_locale(locale));
    lifecycle::install(cx);

    cx.on_action(|_: &Quit, cx| lifecycle::request_quit(cx));
    cx.on_action(|_: &CloseWindow, cx| {
        lifecycle::window_should_close(cx);
    });
    #[cfg(target_os = "macos")]
    {
        cx.on_action(|_: &HideApp, cx| cx.hide());
        cx.on_action(|_: &HideOtherApps, cx| cx.hide_other_apps());
        cx.on_action(|_: &ShowAllApps, cx| cx.unhide_other_apps());
        cx.on_action(|_: &Minimize, cx| in_active_window(cx, |window, _| window.minimize_window()));
    }

    #[cfg(target_os = "macos")]
    let bindings = vec![
        bind_key("secondary-q", Quit, None, cx),
        bind_key("secondary-h", HideApp, None, cx),
        bind_key("alt-secondary-h", HideOtherApps, None, cx),
        bind_key("secondary-m", Minimize, None, cx),
        bind_key("secondary-w", CloseWindow, None, cx),
    ];
    #[cfg(not(target_os = "macos"))]
    let bindings = vec![bind_key("secondary-q", Quit, None, cx)];
    cx.bind_keys(bindings);
    cx.set_menus(vec![Menu {
        name: tr("app.title"),
        items: vec![MenuItem::action(tr("app.quit"), Quit)],
        disabled: false,
    }]);
}

/// Initializes Kit, services (which load the persisted settings), the product
/// theme and locale from those settings, key bindings, menus and global actions. Call once
/// inside `Application::run`, before opening a window.
pub fn init_app(cx: &mut App) {
    gpui_kit::init(cx);
    services::init(cx);
    theme::install(cx);
    imgconvert_gpui_app_settings::init(cx);
    let locale = AppModels::global(cx).settings().read(cx).settings().locale;
    i18n::set_locale(Locale::from_app_locale(locale));
    // Install the quit coordinator before the settings flush fallback so
    // `on_app_quit` commits drafts and saves window state before flushing.
    lifecycle::install(cx);
    settings_model::flush_on_quit(cx);

    cx.on_action(|_: &Quit, cx| lifecycle::request_quit(cx));
    cx.on_action(|_: &OpenFiles, cx| {
        if imgconvert_gpui_shared::lifecycle::is_quitting(cx)
            || imgconvert_gpui_shared::lifecycle::is_updating(cx)
        {
            return;
        }
        imgconvert_gpui_queue::import::pick_and_import(cx);
    });
    cx.on_action(|_: &About, cx| {
        if imgconvert_gpui_shared::lifecycle::is_quitting(cx)
            || imgconvert_gpui_shared::lifecycle::is_updating(cx)
        {
            return;
        }
        in_active_window(cx, |window, cx| {
            // Choosing About again must not stack a second copy.
            if gpui_kit::component::WindowExt::has_active_dialog(window, cx) {
                return;
            }
            imgconvert_gpui_app_settings::legal::open_licenses(window, cx);
        });
    });
    #[cfg(target_os = "macos")]
    {
        cx.on_action(|_: &HideApp, cx| cx.hide());
        cx.on_action(|_: &HideOtherApps, cx| cx.hide_other_apps());
        cx.on_action(|_: &ShowAllApps, cx| cx.unhide_other_apps());
    }
    cx.on_action(|_: &Minimize, cx| in_active_window(cx, |window, _| window.minimize_window()));
    cx.on_action(|_: &Zoom, cx| in_active_window(cx, |window, _| window.zoom_window()));
    cx.on_action(|_: &ToggleFullScreen, cx| {
        in_active_window(cx, |window, _| window.toggle_fullscreen());
    });
    // The only window: closing it quits, through the coordinator.
    cx.on_action(|_: &CloseWindow, cx| {
        lifecycle::window_should_close(cx);
    });

    // Bind before building the menus so shortcuts show next to their items.
    let mut bindings = vec![
        bind_key("secondary-q", Quit, None, cx),
        bind_key("secondary-o", OpenFiles, None, cx),
        bind_key("secondary-,", OpenSettings, None, cx),
        bind_key(
            "secondary-v",
            gpui_kit::component::input::Paste,
            Some("Workspace"),
            cx,
        ),
    ];
    #[cfg(target_os = "macos")]
    bindings.extend([
        bind_key("secondary-h", HideApp, None, cx),
        bind_key("alt-secondary-h", HideOtherApps, None, cx),
        bind_key("secondary-m", Minimize, None, cx),
        bind_key("ctrl-secondary-f", ToggleFullScreen, None, cx),
        bind_key("secondary-w", CloseWindow, None, cx),
    ]);
    #[cfg(not(target_os = "macos"))]
    bindings.push(KeyBinding::new("f11", ToggleFullScreen, None));
    cx.bind_keys(bindings);
    install_menus(cx);
}

/// Switches between English and Simplified Chinese (from any other locale,
/// to English).
pub fn toggle_language(cx: &mut App) {
    set_language(Locale::current().toggled(), cx);
}

/// Sets the interface language, persists the choice and rebuilds every
/// window and the native menus, which cache their labels.
pub fn set_language(next: Locale, cx: &mut App) {
    i18n::set_locale(next);
    let settings = AppModels::global(cx).settings().clone();
    settings.update(cx, |settings, cx| {
        settings.update(cx, |settings| settings.locale = next.app_locale());
    });
    install_menus(cx);
    cx.refresh_windows();
}

/// Builds a keybinding that resolves `secondary-` against the active platform
/// (`cmd` on macOS, `ctrl` elsewhere) via GPUI 0.3.15+'s `KeyBinding::load`.
fn bind_key<A: Action>(
    keystrokes: &'static str,
    action: A,
    context: Option<&'static str>,
    cx: &App,
) -> KeyBinding {
    let predicate = context.map(|expr| {
        Rc::new(
            KeyBindingContextPredicate::parse(expr)
                .expect("static keybinding context predicate must parse"),
        )
    });
    KeyBinding::load(keystrokes, Box::new(action), predicate, false, None, cx)
        .expect("static keybinding must parse")
}

/// Runs `f` in the active window once the current update has finished: an
/// action from a key binding or the menu arrives while that window is being
/// updated.
fn in_active_window(cx: &mut App, f: impl FnOnce(&mut Window, &mut App) + 'static) {
    cx.defer(move |cx| {
        if let Some(handle) = cx.active_window() {
            let _ = handle.update(cx, |_, window, cx| f(window, cx));
        }
    });
}

/// The application menus. macOS includes Services and Hide/Show items; on
/// Linux and Windows those platform-only actions are omitted because GPUI's
/// Windows platform leaves `hide_other_apps`/`unhide_other_apps` unimplemented.
fn install_menus(cx: &mut App) {
    use gpui_kit::OsAction;
    #[cfg(target_os = "macos")]
    use gpui_kit::SystemMenuType;
    use gpui_kit::component::input::{Copy, Cut, Paste, Redo, SelectAll, Undo};

    #[cfg(target_os = "macos")]
    let app_items = vec![
        MenuItem::action(tr("menu.about"), About),
        MenuItem::separator(),
        MenuItem::action(tr("menu.settings"), OpenSettings),
        MenuItem::separator(),
        MenuItem::os_submenu(tr("menu.services"), SystemMenuType::Services),
        MenuItem::separator(),
        MenuItem::action(tr("menu.hide"), HideApp),
        MenuItem::action(tr("menu.hide_others"), HideOtherApps),
        MenuItem::action(tr("menu.show_all"), ShowAllApps),
        MenuItem::separator(),
        MenuItem::action(tr("app.quit"), Quit),
    ];
    #[cfg(not(target_os = "macos"))]
    let app_items = vec![
        MenuItem::action(tr("menu.about"), About),
        MenuItem::separator(),
        MenuItem::action(tr("menu.settings"), OpenSettings),
        MenuItem::separator(),
        MenuItem::action(tr("app.quit"), Quit),
    ];

    cx.set_menus(vec![
        Menu {
            name: tr("app.title"),
            items: app_items,
            disabled: false,
        },
        Menu {
            name: tr("menu.file"),
            items: vec![
                MenuItem::action(tr("app.open_files"), OpenFiles),
                MenuItem::separator(),
                MenuItem::action(tr("menu.close_window"), CloseWindow),
            ],
            disabled: false,
        },
        Menu {
            name: tr("menu.edit"),
            items: vec![
                MenuItem::os_action(tr("menu.undo"), Undo, OsAction::Undo),
                MenuItem::os_action(tr("menu.redo"), Redo, OsAction::Redo),
                MenuItem::separator(),
                MenuItem::os_action(tr("menu.cut"), Cut, OsAction::Cut),
                MenuItem::os_action(tr("menu.copy"), Copy, OsAction::Copy),
                MenuItem::os_action(tr("queue.paste"), Paste, OsAction::Paste),
                MenuItem::os_action(tr("menu.select_all"), SelectAll, OsAction::SelectAll),
            ],
            disabled: false,
        },
        Menu {
            name: tr("menu.window"),
            items: vec![
                MenuItem::action(tr("menu.minimize"), Minimize),
                MenuItem::action(tr("menu.zoom"), Zoom),
                MenuItem::separator(),
                MenuItem::action(tr("menu.fullscreen"), ToggleFullScreen),
            ],
            disabled: false,
        },
    ]);
}
