// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

//! UI integration tests: the real workspace in a headless window.

use gpui_kit::component::WindowExt as _;
use gpui_kit::test::TestWindowExt;
use gpui_kit::{
    AppContext, Bounds, ExternalPaths, FileDropEvent, InputEvent, TestAppContext, WindowBounds,
    WindowOptions, point, px, size,
};
use imgconvert_backend::settings::{AppLocale, Settings};
use imgconvert_gpui::{Workspace, init_app, set_language, toggle_language};
use imgconvert_gpui_shared::i18n::{Locale, set_locale};
use imgconvert_gpui_shared::{AppModels, ItemStatus, SettingsModel, progress_bridge, services};

/// The interface locale is process-wide (`rust_i18n`), and the test harness
/// runs tests on parallel threads: every test that opens a workspace holds
/// this lock so one test's locale switch cannot leak into another's labels.
static LOCALE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn locale_guard() -> std::sync::MutexGuard<'static, ()> {
    LOCALE_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn open_workspace(
    cx: &mut TestAppContext,
) -> (gpui_kit::AnyWindowHandle, gpui_kit::Entity<Workspace>) {
    open_workspace_sized(cx, size(px(1_000.), px(640.)))
}

/// A window of the given size; tall windows keep the lower settings
/// sections inside the viewport so they can be clicked.
fn open_workspace_sized(
    cx: &mut TestAppContext,
    window_size: gpui_kit::Size<gpui_kit::Pixels>,
) -> (gpui_kit::AnyWindowHandle, gpui_kit::Entity<Workspace>) {
    cx.update(|cx| {
        // Tests never touch the real per-user store.
        services::init_with_settings(cx, || SettingsModel::in_memory(Settings::default()));
        init_app(cx);
        set_locale(Locale::English);
        gpui_kit::open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                    gpui_kit::Point::default(),
                    window_size,
                ))),
                ..Default::default()
            },
            cx,
            |window, cx| cx.new(|cx| Workspace::new(window, cx)),
        )
        .expect("open test window")
    })
}

#[gpui_kit::test]
fn empty_queue_shows_the_next_action_and_disables_start(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("queue-empty").visible());
        assert!(window.find("queue-empty-add").visible());
        // The fixed footer keeps the decision and its status together.
        assert!(window.find("workflow-action-bar").visible());
        assert!(window.find("workflow-start").visible());
        assert_eq!(
            window.find("workflow-status").value(),
            Some("Add files to begin")
        );
        assert_eq!(
            window.find("workflow-output-dir").label(),
            Some("Chosen when you start")
        );
        // Start on an empty queue is disabled: clicking must not start a batch.
        window.click("workflow-start", cx);
    })
    .unwrap();
    cx.update(|cx| {
        assert!(!AppModels::global(cx).batch().read(cx).is_active());
    });
}

#[gpui_kit::test]
fn external_file_drop_imports_a_png_into_an_empty_queue(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!("imgconvert-gpui-drop-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let input = dir.join("dropped.png");
    std::fs::write(&input, one_by_one_png()).unwrap();
    let paths = ExternalPaths([input.clone()].into_iter().collect());

    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        let position = point(px(400.), px(300.));
        window.dispatch_event(
            FileDropEvent::Entered {
                position,
                paths: paths.clone(),
            }
            .to_platform_input(),
            cx,
        );
        window.dispatch_event(FileDropEvent::Pending { position }.to_platform_input(), cx);
        window.dispatch_event(FileDropEvent::Submit { position }.to_platform_input(), cx);
    })
    .unwrap();
    wait_for_import(cx);

    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        assert_eq!(queue.len(), 1);
        let item = &queue.items()[0];
        assert_eq!(item.name.as_ref(), "dropped.png");
        assert_eq!(item.path.as_ref(), input.to_string_lossy());
        assert!(
            matches!(item.status, ItemStatus::Pending),
            "{:?}",
            item.status
        );
    });
    let _ = std::fs::remove_dir_all(&dir);
}

#[gpui_kit::test]
fn external_file_drop_is_ignored_while_a_modal_is_open(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    let dir =
        std::env::temp_dir().join(format!("imgconvert-gpui-drop-modal-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let input = dir.join("behind-dialog.png");
    std::fs::write(&input, one_by_one_png()).unwrap();
    let paths = ExternalPaths([input.clone()].into_iter().collect());

    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("privacy-open", cx);
        window.render_frame(cx);
        assert!(window.has_active_dialog(cx));
        let position = point(px(400.), px(300.));
        window.dispatch_event(
            FileDropEvent::Entered { position, paths }.to_platform_input(),
            cx,
        );
        window.dispatch_event(FileDropEvent::Pending { position }.to_platform_input(), cx);
        window.dispatch_event(FileDropEvent::Submit { position }.to_platform_input(), cx);
        window.render_frame(cx);
        assert!(window.has_active_dialog(cx));
    })
    .unwrap();
    wait_for_import(cx);

    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        assert!(
            queue.is_empty(),
            "modal must shield the queue from file drops"
        );
    });
    let _ = std::fs::remove_dir_all(&dir);
}

#[gpui_kit::test]
fn external_file_drag_exit_does_not_import(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    let dir =
        std::env::temp_dir().join(format!("imgconvert-gpui-drop-exit-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let input = dir.join("cancelled.png");
    std::fs::write(&input, one_by_one_png()).unwrap();
    let paths = ExternalPaths([input.clone()].into_iter().collect());

    cx.update_window(handle, |_, window, cx| {
        window.dispatch_event(
            FileDropEvent::Entered {
                position: point(px(20.), px(30.)),
                paths,
            }
            .to_platform_input(),
            cx,
        );
        window.dispatch_event(FileDropEvent::Exited.to_platform_input(), cx);
    })
    .unwrap();
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        assert!(queue.is_empty(), "drag exit must not import");
    });
    let _ = std::fs::remove_dir_all(&dir);
}

#[gpui_kit::test]
fn language_menu_and_toggle_rewrite_visible_labels(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    let appearance = |cx: &mut TestAppContext| {
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            (
                window
                    .find("workspace-appearance")
                    .label()
                    .map(str::to_owned),
                window.find("language-menu").label().map(str::to_owned),
            )
        })
        .unwrap()
    };
    assert_eq!(
        appearance(cx),
        (
            Some("Appearance".to_owned()),
            Some("Language: English".to_owned())
        )
    );
    for locale in Locale::ALL {
        cx.update(|cx| set_language(locale, cx));
        let expected = imgconvert_gpui_shared::i18n::tr("settings.appearance_section").to_string();
        // The button reads the language by its own name inside the
        // localized "Language: …" accessible name.
        let menu = imgconvert_gpui_shared::i18n::tr_with(
            "app.language",
            &[("language", &locale.native_name())],
        )
        .to_string();
        assert!(menu.contains(locale.native_name()), "{menu}");
        assert_eq!(appearance(cx), (Some(expected), Some(menu)), "{locale:?}");
        cx.update(|cx| {
            let settings = AppModels::global(cx).settings().read(cx);
            assert_eq!(settings.settings().locale, locale.app_locale(), "persisted");
        });
    }
    // The popover lists every language as a radio button; only the current
    // one is checked, and choosing another switches to it.
    cx.update(|cx| set_language(Locale::English, cx));
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("language-menu", cx);
    })
    .unwrap();
    settle_animations(cx, handle);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("language-panel").visible());
        for locale in Locale::ALL {
            let button = window.find(gpui_kit::SharedString::from(format!(
                "language-{}",
                locale.tag()
            )));
            assert_eq!(button.label(), Some(locale.native_name()));
            assert_eq!(
                button.checked(),
                Some(locale == Locale::English),
                "{locale:?}"
            );
        }
        window.click("language-ja", cx);
        window.render_frame(cx);
    })
    .unwrap();
    assert_eq!(Locale::current(), Locale::Japanese);
    // The keyboard works as soon as the panel is open: Down moves to the
    // next language, Home to the first.
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("language-panel").visible());
    })
    .unwrap();
    cx.simulate_keystrokes(handle, "down");
    assert_eq!(Locale::current(), Locale::Korean);
    cx.simulate_keystrokes(handle, "home");
    assert_eq!(Locale::current(), Locale::English);
    cx.update(|cx| set_language(Locale::Japanese, cx));
    // The quick switch goes to English from any other language, and from
    // English to Simplified Chinese.
    cx.update(toggle_language);
    assert_eq!(appearance(cx).1.as_deref(), Some("Language: English"));
    cx.update(toggle_language);
    assert_eq!(appearance(cx).0.as_deref(), Some("外观"));
    cx.update(|cx| set_language(Locale::English, cx));
}

#[gpui_kit::test]
fn persisted_format_and_folder_drive_the_panel_and_follow_its_edits(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    // A record written by the Tauri shell: png output into a chosen folder.
    cx.update(|cx| {
        let mut settings = Settings::default();
        settings.format = "png".into();
        settings.out_dir = Some("/persisted/out".into());
        services::init_with_settings(cx, || SettingsModel::in_memory(settings));
    });
    let (handle, workspace) = open_workspace(cx);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        let workflow = workspace.read(cx).workflow().clone();
        assert_eq!(workflow.read(cx).selected_format(cx).as_ref(), "png");
        assert_eq!(
            workflow.read(cx).output_dir(cx).as_deref(),
            Some(std::path::Path::new("/persisted/out"))
        );
        assert_eq!(
            window.find("workflow-output-dir").label(),
            Some("/persisted/out")
        );
        assert_eq!(window.find("workflow-start").label(), Some("Start"));

        workflow.update(cx, |workflow, cx| {
            workflow.set_format("jpeg", window, cx);
            workflow.set_format("not-a-format", window, cx);
            workflow.set_output_dir("/other/out".into(), cx);
        });
    })
    .unwrap();
    cx.update(|cx| {
        let settings = AppModels::global(cx).settings().read(cx);
        assert_eq!(settings.settings().format, "jpeg");
        assert_eq!(settings.settings().out_dir.as_deref(), Some("/other/out"));
    });
}

#[gpui_kit::test]
fn settings_form_sections_render_and_edit_the_record(cx: &mut TestAppContext) {
    use imgconvert_backend::settings::ResizeMode;
    use imgconvert_gpui_workflow::{NumberField, Section, SettingsTab, SliderKind};

    let _locale = locale_guard();

    let (handle, workspace) = open_workspace(cx);
    let form = cx.update(|cx| {
        workspace
            .read(cx)
            .workflow()
            .read(cx)
            .settings_form()
            .clone()
    });

    // Every section renders in a real window, for every writable format.
    for format in ["jpeg", "png", "webp", "avif"] {
        cx.update_window(handle, |_, window, cx| {
            form.update(cx, |form, cx| form.set_format(format, window, cx));
            for section in Section::ALL {
                form.update(cx, |form, cx| form.show_section(section, cx));
                window.render_frame(cx);
            }
        })
        .unwrap();
    }

    // A switch in an open section writes through to the settings model. The
    // accordion body springs open, so the clock advances until it settled.
    cx.update(|cx| {
        form.update(cx, |form, cx| {
            form.show_section(Section::Compression, cx);
        });
    });
    settle_animations(cx, handle);
    cx.update_window(handle, |_, window, cx| {
        // The first row of the section is inside the scroll viewport; AVIF
        // supports lossless, so the switch is enabled.
        assert!(window.find("switch-lossless").visible());
        window.click("switch-lossless", cx);
    })
    .unwrap();
    cx.update(|cx| {
        assert!(
            AppModels::global(cx)
                .settings()
                .read(cx)
                .settings()
                .lossless
        );
    });

    // Target size on a lossless-capable AVIF target is refused; on JPEG it
    // turns auto quality and lossless off.
    cx.update_window(handle, |_, window, cx| {
        form.update(cx, |form, cx| {
            form.set_target_size_enabled(true, cx);
            assert!(
                !AppModels::global(cx)
                    .settings()
                    .read(cx)
                    .settings()
                    .target_size_enabled
            );
            form.set_format("jpeg", window, cx);
            form.set_target_size_enabled(true, cx);
        });
        let settings = AppModels::global(cx).settings().read(cx).settings().clone();
        assert!(settings.target_size_enabled && !settings.auto_quality && !settings.lossless);
    })
    .unwrap();

    // Presets: apply a built-in, save the current record, delete it again.
    cx.update(|cx| {
        form.update(cx, |form, cx| {
            form.apply_preset("builtin:email", cx);
            let settings = AppModels::global(cx).settings().read(cx).settings().clone();
            assert_eq!(settings.format, "jpeg");
            assert_eq!(settings.resize_mode, ResizeMode::LongestEdge);
            assert_eq!(settings.resize_value, 1600);
            assert_eq!(
                imgconvert_backend::workflow_presets::matching_workflow_preset_id(&settings)
                    .as_deref(),
                Some("builtin:email")
            );
            let id = form.save_preset("  Mine ", cx).expect("saved");
            assert!(
                form.save_preset("   ", cx).is_none(),
                "empty names are refused"
            );
            let settings = AppModels::global(cx).settings().read(cx).settings().clone();
            assert_eq!(settings.custom_workflow_presets.len(), 1);
            assert_eq!(settings.custom_workflow_presets[0].name, "Mine");
            assert!(form.delete_preset(&id, cx));
            assert!(!form.delete_preset("builtin:email", cx));
            assert!(
                AppModels::global(cx)
                    .settings()
                    .read(cx)
                    .settings()
                    .custom_workflow_presets
                    .is_empty()
            );
        });
    });

    // Numeric fields clamp like the Svelte inputs; percentage caps at 400.
    cx.update(|cx| {
        form.update(cx, |form, cx| {
            form.commit_number(NumberField::PdfDpi, "999", cx);
            form.commit_number(NumberField::TargetSizeKib, "abc", cx);
            form.set_resize_mode(ResizeMode::Percentage, cx);
            let settings = AppModels::global(cx).settings().read(cx).settings().clone();
            assert_eq!(settings.pdf_dpi, 600);
            assert_eq!(settings.target_size_kib, 1024);
            assert_eq!(settings.resize_value, 400);
            assert!(!form.has_invalid_configuration(cx));
        });
    });

    // Two presets with the same name stay distinct by id.
    cx.update(|cx| {
        form.update(cx, |form, cx| {
            let first = form.save_preset("Twin", cx).expect("first twin");
            form.apply_slider(SliderKind::Quality, 42., cx);
            let second = form.save_preset("Twin", cx).expect("second twin");
            assert_ne!(first, second);
            form.apply_slider(SliderKind::Quality, 77., cx);
            form.apply_preset(&second, cx);
            let settings = AppModels::global(cx).settings().read(cx).settings().clone();
            assert_eq!(settings.quality, 42);
            form.apply_preset(&first, cx);
            let settings = AppModels::global(cx).settings().read(cx).settings().clone();
            assert_eq!(settings.quality, 82, "the email preset's quality");
            form.delete_preset(&first, cx);
            form.delete_preset(&second, cx);
        });
    });

    // Sliders are keyboard-operable: focus the quality wrapper, press keys.
    cx.update_window(handle, |_, window, cx| {
        form.update(cx, |form, cx| {
            form.set_tab(SettingsTab::Format, cx);
            form.focus_slider(SliderKind::Quality, window, cx);
        });
        window.render_frame(cx);
        assert!(window.find("settings-quality").visible());
        window.press("right", cx);
        window.press("right", cx);
        window.press("pagedown", cx);
        let settings = AppModels::global(cx).settings().read(cx).settings().clone();
        assert_eq!(settings.quality, 82 + 2 - 10);
        window.press("end", cx);
        assert_eq!(
            AppModels::global(cx).settings().read(cx).settings().quality,
            100
        );
    })
    .unwrap();

    // Target size left on while switching to AVIF is an invalid configuration
    // that Start refuses and the section flags.
    cx.update_window(handle, |_, window, cx| {
        form.update(cx, |form, cx| form.set_format("avif", window, cx));
        assert!(form.read(cx).has_invalid_configuration(cx));
        // The warning is findable from another tab: the Processing tab names it.
        form.update(cx, |form, cx| form.set_tab(SettingsTab::Format, cx));
        window.render_frame(cx);
        let processing = imgconvert_gpui_shared::i18n::tr(SettingsTab::Processing.title_key());
        assert_eq!(
            window.find(SettingsTab::Processing.id()).label(),
            Some(
                imgconvert_gpui_shared::i18n::tr_with(
                    "settings.tab_has_issue",
                    &[("tab", &processing)],
                )
                .as_ref()
            )
        );
        assert_eq!(
            window.find(SettingsTab::Output.id()).label(),
            Some(imgconvert_gpui_shared::i18n::tr(SettingsTab::Output.title_key()).as_ref()),
            "a tab without a refused value carries no warning"
        );
        form.update(cx, |form, cx| {
            form.show_section(Section::TargetSize, cx);
        });
        window.render_frame(cx);
    })
    .unwrap();
}

/// A PDF whose selection has several pages: the comparison dialog steps
/// through them, regenerating each, with the ends disabled.
#[gpui_kit::test]
fn comparison_preview_steps_through_the_selected_pdf_pages(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let dir =
        std::env::temp_dir().join(format!("imgconvert-gpui-pdf-pages-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let input = dir.join("pages.pdf");
    std::fs::write(&input, include_bytes!("fixtures/pages3.pdf")).unwrap();
    cx.update(|cx| {
        let models = AppModels::global(cx).clone();
        models.settings().clone().update(cx, |settings, cx| {
            settings.update(cx, |settings| settings.pdf_page_range = "1-3".into());
        });
        models.queue().update(cx, |queue, cx| {
            queue.add_files(vec![imgconvert_backend::import::ImportScanFile {
                path: input.to_string_lossy().into_owned(),
                key: "pages".into(),
                relative_dir: None,
                metadata: None,
            }]);
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("compare:pages", cx);
    })
    .unwrap();
    cx.run_until_parked();
    let preview = cx
        .update(|cx| workspace.read(cx).comparison_preview())
        .expect("the dialog holds the preview");
    let page = |cx: &mut TestAppContext| {
        wait_for_preview(cx, &preview);
        cx.update(|cx| {
            let summary = preview.read(cx).summary().cloned().expect("a preview");
            (summary.source_page, summary.pdf_pages)
        })
    };
    // The fixture's pages are red, green and blue: the rendered source image
    // must be the page the summary names, not only report it.
    let center = |cx: &mut TestAppContext| {
        cx.update(|cx| {
            let image = preview.read(cx).before_image().expect("a source image");
            let size = image.size(0);
            let (width, height) = (size.width.0 as usize, size.height.0 as usize);
            let bytes = image.as_bytes(0).expect("one frame");
            let at = ((height / 2) * width + width / 2) * 4;
            // BGRA.
            [bytes[at + 2], bytes[at + 1], bytes[at]]
        })
    };
    let near =
        |pixel: [u8; 3], rgb: [u8; 3]| pixel.iter().zip(rgb).all(|(a, b)| a.abs_diff(b) <= 8);
    assert_eq!(page(cx), (Some(1), vec![1, 2, 3]));
    assert!(
        near(center(cx), [255, 0, 0]),
        "page 1 is red: {:?}",
        center(cx)
    );
    let controls = |cx: &mut TestAppContext| {
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            (
                window.find("preview-page-previous").disabled() == Some(true),
                window.find("preview-page-next").disabled() == Some(true),
            )
        })
        .unwrap()
    };
    assert_eq!(controls(cx), (true, false), "first page");
    for expected in [2, 3] {
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            window.click("preview-page-next", cx);
        })
        .unwrap();
        assert_eq!(page(cx).0, Some(expected));
        let rgb = if expected == 2 {
            [0, 153, 0]
        } else {
            [0, 0, 255]
        };
        assert!(near(center(cx), rgb), "page {expected}: {:?}", center(cx));
    }
    assert_eq!(controls(cx), (false, true), "last page");
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("preview-page-previous", cx);
    })
    .unwrap();
    assert_eq!(page(cx).0, Some(2));
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(
            window.find("preview-page-position").label(),
            Some("Page 2 of 3")
        );
    })
    .unwrap();
    // A changed page range makes the preview stale: the page buttons wait
    // for Refresh instead of stepping through the old selection.
    cx.update(|cx| {
        AppModels::global(cx)
            .settings()
            .clone()
            .update(cx, |settings, cx| {
                settings.update(cx, |settings| settings.pdf_page_range = "1,3".into());
            });
    });
    cx.run_until_parked();
    assert!(cx.update(|cx| preview.read(cx).is_stale()));
    assert_eq!(controls(cx), (true, true), "stale: both disabled");
    cx.update_window(handle, |_, window, cx| {
        window.press("escape", cx);
    })
    .unwrap();
    cx.run_until_parked();
    let _ = std::fs::remove_dir_all(&dir);
}

#[gpui_kit::test]
fn comparison_preview_generates_marks_stale_and_releases(cx: &mut TestAppContext) {
    use imgconvert_gpui_preview::ComparisonPreview;

    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!(
        "imgconvert-gpui-preview-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let input = dir.join("one.png");
    std::fs::write(&input, one_by_one_png()).unwrap();
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().clone();
        queue.update(cx, |queue, cx| {
            queue.add_files(vec![imgconvert_backend::import::ImportScanFile {
                path: input.to_string_lossy().into_owned(),
                key: "one".into(),
                relative_dir: None,
                metadata: None,
            }]);
            cx.notify();
        });
    });

    // Holding the backend's execution gate keeps the generation parked, so
    // the loading-time behaviour below is deterministic.
    let gate = cx.update(|cx| {
        imgconvert_gpui_shared::Services::global(cx)
            .batch()
            .execution_gate()
            .handle()
    });
    let held_gate = gate.lock().unwrap();

    // The row's Compare button opens the dialog and starts generating.
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("compare:one").visible());
        window.click("compare:one", cx);
    })
    .unwrap();
    // The row emits an event; the workspace opens the dialog once effects flush.
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.has_active_dialog(cx));
        assert!(window.find("comparison-preview").visible());
        // While the preview loads, its own close button is the way out.
        assert!(window.find("preview-close").visible());
        assert!(window.try_find("close").is_none(), "no corner close button");
    })
    .unwrap();
    let preview = cx.update(|cx| {
        workspace
            .read(cx)
            .comparison_preview()
            .expect("the row opened a preview")
    });
    // While the first generation runs: a second refresh is ignored, a
    // settings change is remembered, and the disabled reveal takes no keys.
    cx.update_window(handle, |_, window, cx| {
        assert!(preview.read(cx).is_loading());
        assert_eq!(preview.read(cx).request_id(), 1);
        preview.update(cx, ComparisonPreview::refresh);
        assert_eq!(preview.read(cx).request_id(), 1, "no duplicate submission");
        let settings = AppModels::global(cx).settings().clone();
        settings.update(cx, |settings, cx| {
            settings.update(cx, |s| s.quality = 44);
        });
        window.render_frame(cx);
        window.press("end", cx);
        assert!((preview.read(cx).reveal() - 50.).abs() < f32::EPSILON);
    })
    .unwrap();
    drop(held_gate);
    wait_for_preview(cx, &preview);
    cx.update(|cx| {
        assert!(
            preview.read(cx).is_stale(),
            "a change during generation marks the landed result stale"
        );
    });
    cx.update(|cx| preview.update(cx, ComparisonPreview::refresh));
    wait_for_preview(cx, &preview);
    cx.update(|cx| {
        let preview = preview.read(cx);
        assert_eq!(preview.error(), None, "{:?}", preview.error());
        let summary = preview.summary().expect("summary");
        assert_eq!((summary.source_width, summary.source_height), (1, 1));
        assert_eq!((summary.output_width, summary.output_height), (1, 1));
        assert!(summary.output_size > 0);
        assert!(preview.has_images());
        assert!(!preview.is_stale());
    });
    // The reveal divider exposes Slider role, percentage value, and native
    // Increment/Decrement accessibility actions.
    cx.update_window(handle, |_, window, cx| {
        window.simulate_a11y_activation();
        window.render_frame(cx);
        let slider = window.find("preview-reveal");
        assert_eq!(slider.role(), Some(gpui_kit::Role::Slider));
        assert_eq!(slider.value(), Some("50%"));
        assert!(window.simulate_a11y_action(
            "preview-reveal",
            gpui_kit::AccessibleAction::Increment,
            cx
        ));
        assert!((preview.read(cx).reveal() - 51.).abs() < f32::EPSILON);
        assert!(window.simulate_a11y_action(
            "preview-reveal",
            gpui_kit::AccessibleAction::Decrement,
            cx
        ));
        assert!((preview.read(cx).reveal() - 50.).abs() < f32::EPSILON);
    })
    .unwrap();

    // An output-affecting settings change marks the result stale; a refresh
    // regenerates and clears the flag.
    cx.update(|cx| {
        let settings = AppModels::global(cx).settings().clone();
        settings.update(cx, |settings, cx| {
            settings.update(cx, |s| s.quality = 33);
        });
    });
    // Observers run when effects flush, after the update above returns.
    cx.run_until_parked();
    cx.update(|cx| {
        assert!(preview.read(cx).is_stale());
        preview.update(cx, ComparisonPreview::refresh);
        assert!(preview.read(cx).is_loading());
    });
    wait_for_preview(cx, &preview);
    cx.update(|cx| {
        assert!(!preview.read(cx).is_stale());
        assert!(preview.read(cx).has_images());
    });

    // A per-item edit also invalidates the retained preview, without a
    // global settings change. Refresh must then encode the overridden format.
    cx.update(|cx| {
        AppModels::global(cx)
            .queue()
            .clone()
            .update(cx, |queue, cx| {
                assert!(queue.set_target_format(&"one".into(), Some("jpeg")));
                cx.notify();
            });
    });
    cx.run_until_parked();
    cx.update(|cx| {
        assert!(preview.read(cx).is_stale());
        preview.update(cx, ComparisonPreview::refresh);
    });
    wait_for_preview(cx, &preview);
    cx.update(|cx| assert!(!preview.read(cx).is_stale()));

    // Closing the dialog plays an exit transition in gpui-component 0.12;
    // once that transition finishes, the dialog drops and releases the preview entity.
    let weak = preview.downgrade();
    drop(preview);
    cx.update_window(handle, |_, window, cx| {
        window.close_all_dialogs(cx);
        window.render_frame(cx);
    })
    .unwrap();
    settle_dialog_exit(cx, handle);
    cx.update(|cx| {
        assert!(!window_has_dialog(cx, handle));
        assert!(weak.upgrade().is_none(), "the dialog owned the preview");
    });
    let _ = std::fs::remove_dir_all(&dir);
}

#[gpui_kit::test]
fn start_walks_the_output_safety_prompts(cx: &mut TestAppContext) {
    use imgconvert_backend::settings::OverwriteMode;

    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!(
        "imgconvert-gpui-safety-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let out = dir.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let input = dir.join("one.png");
    std::fs::write(&input, one_by_one_png()).unwrap();
    // The output of the default settings (avif, `_done`) already exists.
    std::fs::write(out.join("one_done.avif"), b"stale").unwrap();
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().clone();
        queue.update(cx, |queue, cx| {
            queue.add_files(vec![imgconvert_backend::import::ImportScanFile {
                path: input.to_string_lossy().into_owned(),
                key: "one".into(),
                relative_dir: None,
                metadata: None,
            }]);
            cx.notify();
        });
        let settings = AppModels::global(cx).settings().clone();
        settings.update(cx, |settings, cx| {
            settings.update(cx, |s| s.overwrite = OverwriteMode::Ask);
        });
        let workflow = workspace.read(cx).workflow().clone();
        workflow.update(cx, |workflow, cx| workflow.set_output_dir(out.clone(), cx));
    });
    let workflow = cx.update(|cx| workspace.read(cx).workflow().clone());

    // Ask mode: the existing output is confirmed; Escape is not an answer,
    // "Skip" keeps the stale file.
    click_start_and_wait_for_prompt(cx, handle, &workflow);
    cx.update_window(handle, |_, window, cx| {
        window.press("escape", cx);
        window.render_frame(cx);
        assert!(window.has_active_dialog(cx), "Escape must not answer Skip");
        assert!(window.find("cancel").visible());
        window.click("cancel", cx);
    })
    .unwrap();
    wait_for_batch_to_settle(cx);
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        let status = &queue.item(&"one".into()).unwrap().status;
        assert!(matches!(status, ItemStatus::Skipped { .. }), "{status:?}");
    });
    assert_eq!(std::fs::read(out.join("one_done.avif")).unwrap(), b"stale");

    // Ask again, this time "Overwrite": the file is replaced.
    click_start_and_wait_for_prompt(cx, handle, &workflow);
    let previous = current_batch_id(cx);
    cx.update_window(handle, |_, window, cx| {
        assert!(window.find("ok").visible(), "the Overwrite prompt is shown");
        window.click("ok", cx);
    })
    .unwrap();
    wait_for_batch_after_explained(cx, previous, |cx| {
        let dialog = cx.update(|cx| window_has_dialog(cx, handle));
        cx.update(|cx| {
            let panel = workflow.read(cx);
            let batch = AppModels::global(cx).batch().read(cx);
            let status = AppModels::global(cx)
                .queue()
                .read(cx)
                .item(&"one".into())
                .map(|item| item.status.clone());
            format!(
                "(dialog open: {dialog}, planning: {}, notice: {:?}, batch: {:?} {:?}, \
                 bridge busy: {}, item: {status:?})",
                panel.is_planning(),
                panel.notice_text(),
                batch.id(),
                batch.phase(),
                progress_bridge::is_busy(cx),
            )
        })
    });
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        let status = &queue.item(&"one".into()).unwrap().status;
        assert!(matches!(status, ItemStatus::Done { .. }), "{status:?}");
    });
    assert_ne!(std::fs::read(out.join("one_done.avif")).unwrap(), b"stale");

    // Skip mode with an output that is its own source: one informational
    // prompt, then the batch runs and leaves the original alone.
    // Closing the Overwrite prompt starts gpui-component's dialog exit
    // transition; let it unmount its overlay before clicking toolbar controls.
    settle_dialog_exit(cx, handle);
    let original = std::fs::read(&input).unwrap();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("queue-reset-formats", cx);
    })
    .unwrap();
    cx.update(|cx| {
        let settings = AppModels::global(cx).settings().clone();
        settings.update(cx, |settings, cx| {
            settings.update(cx, |s| {
                s.overwrite = OverwriteMode::Skip;
                s.format = "png".into();
                s.output_suffix_enabled = false;
            });
        });
        workflow.update(cx, |workflow, cx| workflow.set_output_dir(dir.clone(), cx));
    });
    click_start_and_wait_for_prompt(cx, handle, &workflow);
    let previous = current_batch_id(cx);
    cx.update_window(handle, |_, window, cx| window.click("ok", cx))
        .unwrap();
    wait_for_batch_after(cx, previous);
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        let status = &queue.item(&"one".into()).unwrap().status;
        assert!(matches!(status, ItemStatus::Skipped { .. }), "{status:?}");
    });
    assert_eq!(std::fs::read(&input).unwrap(), original);

    // Nothing to confirm (fresh folder, skip mode): no prompt, the batch runs.
    let fresh = dir.join("fresh");
    std::fs::create_dir_all(&fresh).unwrap();
    cx.update(|cx| {
        let settings = AppModels::global(cx).settings().clone();
        settings.update(cx, |settings, cx| {
            settings.update(cx, |s| s.output_suffix_enabled = true);
        });
        workflow.update(cx, |workflow, cx| {
            workflow.set_output_dir(fresh.clone(), cx);
        });
    });
    let previous = current_batch_id(cx);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("workflow-start", cx);
    })
    .unwrap();
    wait_for_batch_after(cx, previous);
    cx.update(|cx| {
        assert!(!workflow.read(cx).is_planning());
        let queue = AppModels::global(cx).queue().read(cx);
        let status = &queue.item(&"one".into()).unwrap().status;
        assert!(matches!(status, ItemStatus::Done { .. }), "{status:?}");
    });
    assert!(fresh.join("one_done.png").exists());
    let _ = std::fs::remove_dir_all(&dir);
}

#[gpui_kit::test]
fn plugin_diagnostics_dialog_probes_and_edits_the_helper(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("plugin-diagnostics", cx);
    })
    .unwrap();
    cx.run_until_parked();
    let view = cx
        .update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            assert!(window.has_active_dialog(cx));
            assert!(window.find("plugin-diagnostics-view").visible());
            workspace
                .read(cx)
                .plugin_diagnostics()
                .expect("the toolbar opened the dialog")
        })
        .unwrap();
    wait_until(cx, "diagnostics loaded", |cx| !view.read(cx).is_loading());
    cx.update_window(handle, |_, window, cx| {
        {
            let view = view.read(cx);
            assert_eq!(view.load_error(), None, "{:?}", view.load_error());
            let heic = &view.diagnostics().expect("diagnostics").heic;
            assert_eq!(
                heic.enabled,
                imgconvert_backend::external_codecs::heic_available()
            );
            assert_eq!(heic.extensions, vec!["heic", "heif", "hif"]);
        }
        window.render_frame(cx);
        assert!(window.find("diagnostics-heic-state").visible());
        assert!(window.find("diagnostics-summary").visible());
    })
    .unwrap();

    // Selecting a path that is not a usable helper keeps the choice (so the
    // diagnostic survives a restart) but reports it unavailable; clearing
    // forgets it.
    let bogus = std::env::temp_dir().join("imgconvert-no-such-helper");
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            view.set_helper_path(Some(bogus.to_string_lossy().into_owned()), cx);
        });
        assert!(view.read(cx).is_helper_busy());
    });
    wait_until(cx, "helper selected", |cx| {
        !view.read(cx).is_helper_busy() && !view.read(cx).is_loading()
    });
    cx.update_window(handle, |_, window, cx| {
        let settings = AppModels::global(cx).settings().read(cx).settings().clone();
        assert_eq!(
            settings.heic_helper_path.as_deref(),
            Some(bogus.to_string_lossy().as_ref())
        );
        {
            let heic = &view.read(cx).diagnostics().unwrap().heic;
            assert!(heic.selected_helper.configured && !heic.selected_helper.available);
        }
        window.render_frame(cx);
        // The manual-helper section sits below the fold of the 640 px test
        // window; the notice exists in the tree even when clipped.
        assert!(window.try_find("diagnostics-helper-notice").is_some());
        view.update(cx, |view, cx| view.set_helper_path(None, cx));
    })
    .unwrap();
    wait_until(cx, "helper cleared", |cx| {
        !view.read(cx).is_helper_busy() && !view.read(cx).is_loading()
    });
    cx.update(|cx| {
        let settings = AppModels::global(cx).settings().read(cx).settings().clone();
        assert_eq!(settings.heic_helper_path, None);
        assert!(
            !view
                .read(cx)
                .diagnostics()
                .unwrap()
                .heic
                .selected_helper
                .configured
        );
    });

    // A choice made right before the dialog closes is still persisted: the
    // process-wide helper changed, so the record must follow it.
    cx.update(|cx| {
        view.update(cx, |view, cx| {
            view.set_helper_path(Some(bogus.to_string_lossy().into_owned()), cx);
        });
    });
    drop(view);
    cx.update_window(handle, |_, window, cx| {
        window.close_all_dialogs(cx);
        window.render_frame(cx);
    })
    .unwrap();
    settle_dialog_exit(cx, handle);
    wait_until(cx, "helper persisted after close", |cx| {
        AppModels::global(cx)
            .settings()
            .read(cx)
            .settings()
            .heic_helper_path
            .is_some()
    });
    cx.update(|cx| {
        assert!(workspace.read(cx).plugin_diagnostics().is_none());
        // Leave the process-wide helper as the other tests expect it.
        let _ = imgconvert_backend::external_codecs::set_selected_heic_helper(None);
    });
}

/// Pumps the executor until `condition` holds (blocking work runs on its
/// own thread; the timer wakes the foreground).
#[gpui_kit::test]
fn theme_preference_and_reduced_motion_follow_the_settings_record(cx: &mut TestAppContext) {
    use gpui_kit::component::{ActiveTheme as _, Theme, ThemeMode};
    use imgconvert_backend::settings::Theme as ThemePreference;
    use imgconvert_gpui_shared::theme::{ActiveGlass as _, DARK_THEME_NAME, LIGHT_THEME_NAME};

    fn edit(cx: &mut TestAppContext, apply: impl FnOnce(&mut Settings)) {
        cx.update(|cx| {
            let settings = AppModels::global(cx).settings().clone();
            settings.update(cx, |model, cx| {
                model.update(cx, apply);
            });
        });
        // The theme follows through an observer, which runs after the update.
        cx.run_until_parked();
    }

    let _locale = locale_guard();
    // Tall enough for the appearance section, the last one, to be clickable.
    let (handle, _workspace) = open_workspace_sized(cx, size(px(1_000.), px(1_400.)));

    // "System" (the default) under the test platform's light appearance.
    cx.update(|cx| {
        assert_eq!(cx.theme().mode, ThemeMode::Light);
        assert_eq!(cx.theme().theme_name().as_ref(), LIGHT_THEME_NAME);
        assert_eq!(cx.glass().mode(), ThemeMode::Light);
        // The primary button paints `button_primary`; it must carry the
        // product gradient, not fall back to the solid color.
        assert_ne!(
            cx.theme().tokens.button_primary.background,
            gpui_kit::Background::from(cx.theme().button_primary)
        );
        assert!(!cx.reduce_motion());
    });

    // An explicit preference wins over the system appearance.
    edit(cx, |settings| settings.theme = ThemePreference::Dark);
    cx.update(|cx| {
        assert!(cx.theme().is_dark());
        assert_eq!(cx.theme().theme_name().as_ref(), DARK_THEME_NAME);
        assert_eq!(cx.glass().mode(), ThemeMode::Dark);
        // The primary button paints `button_primary`; it must carry the
        // product gradient, not fall back to the solid color.
        assert_ne!(
            cx.theme().tokens.button_primary.background,
            gpui_kit::Background::from(cx.theme().button_primary)
        );
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("workflow-action-bar").visible());
    })
    .unwrap();

    edit(cx, |settings| settings.reduce_motion = true);
    cx.update(|cx| assert!(cx.reduce_motion()));

    edit(cx, |settings| {
        settings.theme = ThemePreference::Light;
        settings.reduce_motion = false;
    });
    cx.update(|cx| {
        assert_eq!(cx.theme().mode, ThemeMode::Light);
        assert_eq!(cx.theme().theme_name().as_ref(), LIGHT_THEME_NAME);
        assert!(!cx.reduce_motion());
    });

    // An unrelated settings edit must not reload the theme file: a reload
    // would put the file's radius back over this sentinel.
    cx.update(|cx| Theme::update(cx, |theme| theme.radius = px(3.)));
    edit(cx, |settings| settings.quality = 55);
    cx.update(|cx| {
        assert_eq!(cx.theme().theme_name().as_ref(), LIGHT_THEME_NAME);
        assert_eq!(cx.theme().radius, px(3.), "no reload on an unrelated edit");
    });
    cx.update(|cx| Theme::update(cx, |theme| theme.radius = px(10.)));

    // The Appearance popover's controls write the record, and the record
    // drives the theme and GPUI's reduced-motion flag.
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("workspace-appearance", cx);
    })
    .unwrap();
    settle_animations(cx, handle);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("appearance-panel").visible());
        assert_eq!(window.find("appearance-theme-light").checked(), Some(true));
        window.click("appearance-theme-dark", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update(|cx| assert!(cx.theme().is_dark(), "the popover switches the theme"));
    // The theme group is one Tab stop; a click focuses it and arrows move.
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("appearance-theme").focused(), Some(true));
        window.press("left", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update(|cx| {
        assert_eq!(
            AppModels::global(cx).settings().read(cx).settings().theme,
            ThemePreference::Light
        );
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.press("right", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update(|cx| assert!(cx.theme().is_dark()));
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("switch-reduce-motion").visible());
        window.click("switch-reduce-motion", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update(|cx| {
        assert!(
            AppModels::global(cx)
                .settings()
                .read(cx)
                .settings()
                .reduce_motion
        );
        assert!(cx.reduce_motion());
    });

    // The new labels follow a locale switch like every other string.
    cx.update(toggle_language);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("workflow-status").value(), Some("先添加文件"));
    })
    .unwrap();
    cx.update(toggle_language);
}

fn wait_until(cx: &mut TestAppContext, what: &str, condition: impl Fn(&gpui_kit::App) -> bool) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_mins(1);
    loop {
        cx.executor()
            .advance_clock(std::time::Duration::from_millis(50));
        cx.run_until_parked();
        if cx.update(|cx| condition(cx)) {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "timed out waiting: {what}"
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// Clicks Start and pumps until the planning worker has produced a prompt.
fn click_start_and_wait_for_prompt(
    cx: &mut TestAppContext,
    handle: gpui_kit::AnyWindowHandle,
    workflow: &gpui_kit::Entity<imgconvert_gpui_workflow::WorkflowPanel>,
) {
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("workflow-start", cx);
    })
    .unwrap();
    cx.update(|cx| assert!(workflow.read(cx).is_planning()));
    let deadline = std::time::Instant::now() + std::time::Duration::from_mins(1);
    loop {
        cx.executor()
            .advance_clock(std::time::Duration::from_millis(50));
        cx.run_until_parked();
        if cx.update(|cx| window_has_dialog(cx, handle)) {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "no safety prompt appeared"
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    settle_dialog_motion(cx, handle);
}

/// Lets a just-opened dialog finish Kit's slide-in. That animation runs on
/// the wall clock, not the test clock: on a loaded runner a click issued
/// mid-slide can land its mouse-down and mouse-up on different positions
/// of the moving button and be lost.
fn settle_dialog_motion(cx: &mut TestAppContext, handle: gpui_kit::AnyWindowHandle) {
    // The first frame that draws the dialog starts its animation.
    cx.update_window(handle, |_, window, cx| window.render_frame(cx))
        .unwrap();
    std::thread::sleep(
        *gpui_kit::component::dialog::ANIMATION_DURATION + std::time::Duration::from_millis(50),
    );
    cx.update_window(handle, |_, window, cx| window.render_frame(cx))
        .unwrap();
}

fn window_has_dialog(cx: &mut gpui_kit::App, handle: gpui_kit::AnyWindowHandle) -> bool {
    use gpui_kit::component::WindowExt as _;
    cx.update_window(handle, |_, window, cx| window.has_active_dialog(cx))
        .unwrap_or(false)
}

/// Advances the test clock and renders frames so `gpui-component` 0.12's dialog
/// exit transition finishes and unmounts the closed dialog closure.
fn settle_dialog_exit(cx: &mut TestAppContext, handle: gpui_kit::AnyWindowHandle) {
    for _ in 0..40 {
        cx.executor()
            .advance_clock(std::time::Duration::from_millis(50));
        cx.run_until_parked();
        cx.update_window(handle, |_, window, cx| window.render_frame(cx))
            .unwrap();
    }
}

/// Pumps the executor until the preview finished generating (the backend
/// runs on the background executor; the timer wakes the foreground).
fn wait_for_preview(
    cx: &mut TestAppContext,
    preview: &gpui_kit::Entity<imgconvert_gpui_preview::ComparisonPreview>,
) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_mins(1);
    loop {
        cx.executor()
            .advance_clock(std::time::Duration::from_millis(50));
        cx.run_until_parked();
        if !cx.update(|cx| preview.read(cx).is_loading()) {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "preview never finished"
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

/// Renders frames while advancing the test clock past Kit's spring motions.
fn settle_animations(cx: &mut TestAppContext, handle: gpui_kit::AnyWindowHandle) {
    for _ in 0..40 {
        cx.executor()
            .advance_clock(std::time::Duration::from_millis(50));
        cx.update_window(handle, |_, window, cx| window.render_frame(cx))
            .unwrap();
    }
}

#[gpui_kit::test]
fn settings_edits_coalesce_into_one_write_and_flush_on_demand(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let dir = std::env::temp_dir().join(format!(
        "imgconvert-gpui-settings-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("settings.json");
    std::fs::write(
        &path,
        br#"{"other":{"keep":1},"settings":{"quality":70,"conversionPolicyVersion":2,"outputSuffixEnabled":true}}"#,
    )
    .unwrap();
    let model = cx.new(|_| SettingsModel::from_disk(path.clone(), AppLocale::EnUs));
    cx.update(|cx| {
        model.update(cx, |model, cx| {
            assert!(!model.is_dirty(), "a current record needs no startup write");
            assert!(model.update(cx, |s| s.quality = 71));
            assert!(model.update(cx, |s| s.quality = 72));
            assert!(
                !model.update(cx, |s| s.quality = 72),
                "no-op edits are ignored"
            );
        });
    });
    // Both edits sit inside one 300 ms window.
    cx.executor()
        .advance_clock(std::time::Duration::from_millis(200));
    cx.run_until_parked();
    cx.update(|cx| assert_eq!(model.read(cx).save_count(), 0));
    cx.executor()
        .advance_clock(std::time::Duration::from_millis(200));
    cx.run_until_parked();
    cx.update(|cx| {
        assert_eq!(model.read(cx).save_count(), 1);
        assert!(!model.read(cx).is_dirty());
    });
    let written: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(written["settings"]["quality"], 72);
    assert_eq!(
        written["other"]["keep"], 1,
        "foreign top-level keys survive"
    );
    assert!(dir.join("settings.json.pre-gpui").exists());

    // Quit-time flush writes immediately without waiting for the timer.
    cx.update(|cx| {
        model.update(cx, |model, cx| {
            model.update(cx, |s| s.quality = 73);
            model.flush(cx).unwrap();
            assert_eq!(model.save_count(), 2);
        });
    });
    let written: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(written["settings"]["quality"], 73);
    let _ = std::fs::remove_dir_all(&dir);
}

#[gpui_kit::test]
fn queued_items_render_rows_and_let_start_run(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!("imgconvert-gpui-ui-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let input = dir.join("one.png");
    std::fs::write(&input, one_by_one_png()).unwrap();

    cx.update(|cx| {
        let models = AppModels::global(cx).clone();
        models.queue().update(cx, |queue, cx| {
            queue.add_files(vec![imgconvert_backend::import::ImportScanFile {
                path: input.to_string_lossy().into_owned(),
                key: "one".into(),
                relative_dir: None,
                metadata: None,
            }]);
            cx.notify();
        });
        let workflow = workspace.read(cx).workflow().clone();
        workflow.update(cx, |workflow, cx| {
            workflow.set_output_dir(dir.join("out"), cx);
            // The product picks the folder through NSOpenPanel, which exists;
            // the test creates it like the picker would have.
            std::fs::create_dir_all(dir.join("out")).unwrap();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.try_find("queue-empty").is_none());
        // Rows are observed by their stable item key.
        assert!(window.find("one").visible());
        window.click("workflow-start", cx);
    })
    .unwrap();

    wait_for_batch_to_settle(cx);
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        let status = &queue.item(&"one".into()).unwrap().status;
        assert!(matches!(status, ItemStatus::Done { .. }), "{status:?}");
    });

    // Explicitly retry the completed item. The handoff must not drop the
    // previous bridge early, and the existing output is skipped, not clobbered.
    let previous = current_batch_id(cx);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("queue-reset-formats", cx);
        window.render_frame(cx);
        window.click("workflow-start", cx);
    })
    .unwrap();
    wait_for_batch_after(cx, previous);
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        let status = &queue.item(&"one".into()).unwrap().status;
        assert!(matches!(status, ItemStatus::Skipped { .. }), "{status:?}");
        let batch = AppModels::global(cx).batch().read(cx);
        assert_eq!(batch.skipped(), 1);
    });
    let produced: Vec<_> = std::fs::read_dir(dir.join("out"))
        .map(|entries| {
            entries
                .filter_map(Result::ok)
                .map(|e| e.file_name())
                .collect()
        })
        .unwrap_or_default();
    // The settings defaults decide the output: avif with the `_done` suffix.
    assert!(
        dir.join("out").join("one_done.avif").exists(),
        "expected one_done.avif in {:?}, found {produced:?}",
        dir.join("out")
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[gpui_kit::test]
fn finished_items_open_the_storage_scenario_dialog(cx: &mut TestAppContext) {
    use imgconvert_backend::environmental_impact::{ReplacementStatus, UnavailableReason};
    use imgconvert_gpui_impact::{ImpactSubject, ScenarioOutcome};

    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!("imgconvert-gpui-impact-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("out")).unwrap();
    let input = dir.join("one.png");
    std::fs::write(&input, one_by_one_png()).unwrap();

    cx.update(|cx| {
        let models = AppModels::global(cx).clone();
        models.queue().update(cx, |queue, cx| {
            queue.add_files(vec![imgconvert_backend::import::ImportScanFile {
                path: input.to_string_lossy().into_owned(),
                key: "one".into(),
                relative_dir: None,
                metadata: None,
            }]);
            cx.notify();
        });
    });
    // No scenario command before the item finished.
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.try_find("impact:one").is_none());
        assert!(window.try_find("workflow-impact").is_none());
    })
    .unwrap();
    cx.update(|cx| {
        let workflow = workspace.read(cx).workflow().clone();
        workflow.update(cx, |workflow, cx| {
            workflow.start_with_output_dir(dir.join("out"), Some("png".into()), cx);
        });
    });
    wait_for_batch_to_settle(cx);
    let (in_size, out_size) = cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        match &queue.item(&"one".into()).unwrap().status {
            ItemStatus::Done {
                in_size,
                out_size,
                comparable,
                ..
            } => {
                assert!(*comparable, "a single static PNG is comparable");
                (*in_size, *out_size)
            }
            other => panic!("{other:?}"),
        }
    });

    // The row's Scenario button opens the dialog for that item.
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("impact:one", cx);
    })
    .unwrap();
    let view = cx.update(|cx| {
        workspace
            .read(cx)
            .environmental_impact()
            .expect("the dialog holds the scenario view")
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("impact-view").visible());
        assert!(window.find("impact-measurement").visible());
        assert!(window.find("impact-storage").visible());
        // Local storage: bytes only, no estimate and no originals control.
        assert!(window.try_find("impact-result").is_none());
        assert!(window.try_find("impact-originals").is_none());
        assert_eq!(view.read(cx).subject(), &ImpactSubject::Item("one".into()));
        assert!(view.read(cx).is_comparable(cx));
        assert_eq!(view.read(cx).outcome(cx), None);

        view.update(cx, |view, cx| view.set_cloud(true, window, cx));
        window.render_frame(cx);
        assert!(window.find("impact-originals").visible());
        assert!(window.find("impact-days").visible());
        let outcome = view.read(cx).outcome(cx).expect("cloud scenario answers");
        if out_size < in_size {
            assert!(
                matches!(outcome, ScenarioOutcome::Estimate { .. }),
                "{outcome:?}"
            );
        } else {
            assert_eq!(
                outcome,
                ScenarioOutcome::Unavailable(UnavailableReason::NoReduction)
            );
        }

        // Retained originals never support a positive estimate; a blank or
        // out-of-range day count is reported, not computed.
        view.update(cx, |view, cx| {
            view.set_replacement(ReplacementStatus::Retained, window, cx);
        });
        assert_eq!(
            view.read(cx).outcome(cx),
            Some(ScenarioOutcome::Unavailable(
                UnavailableReason::OriginalRetained
            ))
        );
        view.update(cx, |view, cx| {
            view.set_replacement(ReplacementStatus::Confirmed, window, cx);
            view.set_days("9999", window, cx);
        });
        assert_eq!(view.read(cx).outcome(cx), Some(ScenarioOutcome::Invalid));
        view.update(cx, |view, cx| view.set_days("30", window, cx));
        assert_ne!(view.read(cx).outcome(cx), Some(ScenarioOutcome::Invalid));
        window.render_frame(cx);
        assert!(window.find("impact-result").visible());
        assert!(window.try_find("close").is_none(), "no corner close button");
        window.click("impact-close", cx);
    })
    .unwrap();
    // The test's own handle would keep the entity alive; only the dialog
    // may own it.
    drop(view);
    settle_animations(cx, handle);
    cx.update(|cx| {
        assert!(
            workspace.read(cx).environmental_impact().is_none(),
            "closing the dialog drops the view and its parameters"
        );
    });
    // Reopening starts from the defaults again: local storage, no estimate.
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("impact:one", cx);
    })
    .unwrap();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        let reopened = workspace.read(cx).environmental_impact().expect("reopened");
        assert_eq!(reopened.read(cx).outcome(cx), None);
        assert!(window.try_find("impact-originals").is_none());
        // The measurement line follows a locale switch like every string.
        let english = window.find("impact-measurement").label().map(str::to_owned);
        toggle_language(cx);
        window.render_frame(cx);
        let chinese = window.find("impact-measurement").label().map(str::to_owned);
        assert_ne!(english, chinese);
        assert!(
            chinese
                .as_deref()
                .is_some_and(|text| text.starts_with("输出")),
            "{chinese:?}"
        );
        toggle_language(cx);
        window.render_frame(cx);
        window.click("impact-close", cx);
    })
    .unwrap();
    settle_animations(cx, handle);

    // The action bar offers the batch scenario once a batch finished with a
    // comparable result; it counts eligible and excluded results.
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("workflow-impact").visible());
        // At the minimum window size and an enlarged base font the capsule
        // drops its secondary labels and keeps every command inside itself.
        let font = gpui_kit::component::Theme::global(cx).font_size;
        gpui_kit::component::Theme::update(cx, |theme| theme.font_size = font * 1.15);
        window.resize(size(px(760.), px(480.)));
        window.bounds_changed(cx);
        window.render_frame(cx);
        let bar = window.find("workflow-action-bar").bounds();
        for id in [
            "workflow-choose-output",
            "workflow-impact",
            "workflow-start",
        ] {
            let control = window.find(id);
            assert!(control.visible(), "{id} at the minimum size");
            let bounds = control.bounds();
            assert!(
                bounds.left() >= bar.left() && bounds.right() <= bar.right(),
                "{id} {bounds:?} must stay inside the capsule {bar:?}"
            );
        }
        assert_eq!(
            window.find("workflow-impact").label(),
            Some("Batch scenario"),
            "the icon-only command keeps its name"
        );
        gpui_kit::component::Theme::update(cx, |theme| theme.font_size = font);
        window.render_frame(cx);
        window.click("workflow-impact", cx);
    })
    .unwrap();
    let batch_view = cx.update(|cx| {
        workspace
            .read(cx)
            .environmental_impact()
            .expect("batch view")
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(batch_view.read(cx).subject(), &ImpactSubject::Batch);
        assert_eq!(batch_view.read(cx).batch_counts(cx), Some((1, 0)));
        assert!(window.find("impact-measurement").visible());
        assert!(window.try_find("close").is_none(), "no corner close button");
        window.click("impact-close", cx);
    })
    .unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Pumps the test executor until the batch and its bridge are done. The
/// backend runs on OS threads, so wall-clock waiting is unavoidable here.
fn wait_for_batch_to_settle(cx: &mut TestAppContext) {
    wait_for_batch_after(cx, None);
}

fn current_batch_id(cx: &mut TestAppContext) -> Option<imgconvert_backend::progress::BatchId> {
    cx.update(|cx| AppModels::global(cx).batch().read(cx).id())
}

/// Waits for a batch other than `previous` to start and settle. A test that
/// runs a second batch must pass the first one's id: otherwise the finished
/// first batch already counts as "started" and the wait returns before the
/// second one runs.
fn wait_for_batch_after(
    cx: &mut TestAppContext,
    previous: Option<imgconvert_backend::progress::BatchId>,
) {
    wait_for_batch_after_explained(cx, previous, |_| String::new());
}

/// [`wait_for_batch_after`] that adds `explain`'s account of the window to
/// the failure, so a batch that never starts says why.
fn wait_for_batch_after_explained(
    cx: &mut TestAppContext,
    previous: Option<imgconvert_backend::progress::BatchId>,
    explain: impl Fn(&mut TestAppContext) -> String,
) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_mins(1);
    loop {
        // The bridge polls on a timer; the test clock only moves when advanced.
        cx.executor()
            .advance_clock(std::time::Duration::from_millis(50));
        cx.run_until_parked();
        let (started, busy) = cx.update(|cx| {
            let batch = AppModels::global(cx).batch().read(cx);
            (
                batch.id().is_some() && batch.id() != previous,
                progress_bridge::is_busy(cx),
            )
        });
        if started && !busy {
            break;
        }
        if std::time::Instant::now() >= deadline {
            let context = explain(cx);
            panic!("batch never settled {context}");
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
}

fn one_by_one_png() -> Vec<u8> {
    // Same fixture as the backend tests: a 1×1 opaque white RGBA PNG.
    let mut png = Vec::new();
    png.extend_from_slice(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    append_chunk(&mut png, *b"IHDR", &[0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
    let scanline = [0, 255, 255, 255, 255];
    let mut zlib = vec![0x78, 0x01, 0x01, 5, 0, 0xfa, 0xff];
    zlib.extend_from_slice(&scanline);
    zlib.extend_from_slice(&adler32(&scanline).to_be_bytes());
    append_chunk(&mut png, *b"IDAT", &zlib);
    append_chunk(&mut png, *b"IEND", &[]);
    png
}

fn append_chunk(png: &mut Vec<u8>, name: [u8; 4], data: &[u8]) {
    png.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let mut body = Vec::with_capacity(4 + data.len());
    body.extend_from_slice(&name);
    body.extend_from_slice(data);
    png.extend_from_slice(&body);
    png.extend_from_slice(&crc32(&body).to_be_bytes());
}

fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for byte in bytes {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = if crc & 1 == 1 {
                0xEDB8_8320 ^ (crc >> 1)
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

fn adler32(bytes: &[u8]) -> u32 {
    let (mut a, mut b) = (1u32, 0u32);
    for byte in bytes {
        a = (a + u32::from(*byte)) % 65_521;
        b = (b + a) % 65_521;
    }
    (b << 16) | a
}

#[cfg(all(feature = "updater", target_os = "linux"))]
#[gpui_kit::test]
fn updates_dialog_explains_manual_preview_updates_and_escape_closes_it(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _) = open_workspace(cx);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("updates-open").visible());
        window.click("updates-open", cx);
        window.render_frame(cx);
        assert_eq!(
            window.find("update-status").label(),
            Some("Updates for this preview are supplied manually.")
        );
        window.click("update-check", cx);
        window.render_frame(cx);
        assert_eq!(
            window.find("update-status").label(),
            Some("Updates for this preview are supplied manually.")
        );
        window.press("escape", cx);
        window.render_frame(cx);
        assert!(window.try_find("update-close").is_none());
    })
    .unwrap();
}

fn clipboard_bitmap() -> gpui_kit::ClipboardItem {
    gpui_kit::ClipboardItem::new_image(&gpui_kit::Image::from_bytes(
        gpui_kit::ImageFormat::Png,
        one_by_one_png(),
    ))
}

fn wait_for_import(cx: &mut TestAppContext) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        cx.run_until_parked();
        if !cx.update(|cx| AppModels::global(cx).queue().read(cx).is_importing()) {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "clipboard import never finished"
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

#[gpui_kit::test]
fn clipboard_bitmap_button_imports_metadata_and_clears_only_managed_files(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace_sized(cx, size(px(760.), px(480.)));
    cx.update(|cx| cx.write_to_clipboard(clipboard_bitmap()));
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("queue-paste", cx);
        assert!(AppModels::global(cx).queue().read(cx).is_importing());
        // A repeated command in the same frame cannot create a second image.
        imgconvert_gpui_queue::clipboard::paste(cx);
        imgconvert_gpui_queue::import::import_paths(vec!["/not-scanned".into()], cx);
    })
    .unwrap();
    wait_for_import(cx);
    let path = cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        assert_eq!(queue.len(), 1);
        let item = queue.item_at(0).unwrap();
        assert_eq!(item.source_format.as_deref(), Some("png"));
        assert_eq!((item.source_width, item.source_height), (Some(1), Some(1)));
        std::path::PathBuf::from(item.path.as_ref())
    });
    assert_eq!(std::fs::read(&path).unwrap(), one_by_one_png());
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("queue-feedback").value(), Some("Added 1 file"));
        // Counts of one read in the singular where they are shown.
        assert_eq!(window.find("queue-count").value(), Some("1 item"));
        assert_eq!(window.find("workflow-status").value(), Some("1 file ready"));
        window.click("queue-clear", cx);
    })
    .unwrap();
    cx.run_until_parked();
    assert!(
        !path.exists(),
        "clearing the queue cleans its managed image"
    );
    assert!(
        !path.parent().unwrap().exists(),
        "the marked session is cleaned too"
    );
}

#[gpui_kit::test]
fn clipboard_shortcut_imports_native_and_text_file_paths_without_deleting_sources(
    cx: &mut TestAppContext,
) {
    use gpui_kit::{ClipboardEntry, ClipboardItem, ClipboardString, ExternalPaths};
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!("imgconvert-clipboard-ui-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let input = dir.join("photo with spaces.png");
    std::fs::write(&input, one_by_one_png()).unwrap();
    cx.update(|cx| {
        cx.write_to_clipboard(ClipboardItem {
            entries: vec![
                ClipboardEntry::ExternalPaths(ExternalPaths(
                    vec![input.clone(), input.clone()].into(),
                )),
                ClipboardEntry::String(ClipboardString::new("ignored text".into())),
                ClipboardEntry::Image(gpui_kit::Image::empty()),
            ],
        });
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.press("secondary-v", cx);
    })
    .unwrap();
    wait_for_import(cx);
    cx.update(|cx| {
        assert_eq!(AppModels::global(cx).queue().read(cx).len(), 1);
        let uri_path = input
            .to_str()
            .unwrap()
            .replace('\\', "/")
            .replace(' ', "%20");
        let uri = if cfg!(windows) {
            format!("file:///{uri_path}")
        } else {
            format!("file://{uri_path}")
        };
        cx.write_to_clipboard(ClipboardItem::new_string(format!(
            "copy\n# paths\n{uri}\n{uri}\nhttps://example.com/a.png"
        )));
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        // Native Edit > Paste dispatches this same standard action.
        window.dispatch_action(Box::new(gpui_kit::component::input::Paste), cx);
    })
    .unwrap();
    wait_for_import(cx);
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        assert_eq!(queue.len(), 1);
        assert_eq!(
            queue.feedback(),
            &imgconvert_gpui_shared::queue_model::ImportFeedback::Nothing,
            "the file URL resolves to the same queued file"
        );
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("queue-clear", cx);
    })
    .unwrap();
    cx.run_until_parked();
    assert!(
        input.exists(),
        "ordinary clipboard file paths remain user-owned"
    );
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui_kit::test]
fn clipboard_empty_invalid_partial_and_cancelled_imports_leave_a_usable_queue(
    cx: &mut TestAppContext,
) {
    use gpui_kit::{ClipboardEntry, ClipboardItem, Image, ImageFormat};
    use imgconvert_gpui_shared::queue_model::ImportFeedback;
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    cx.update(|cx| {
        cx.write_to_clipboard(ClipboardItem::new_string("ordinary text".into()));
        imgconvert_gpui_queue::clipboard::paste(cx);
    });
    wait_for_import(cx);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(
            window
                .find("queue-feedback")
                .value()
                .unwrap()
                .contains("Copy an image")
        );
    })
    .unwrap();
    cx.update(|cx| {
        cx.write_to_clipboard(ClipboardItem::new_image(&Image::from_bytes(
            ImageFormat::Png,
            vec![1, 2],
        )));
        imgconvert_gpui_queue::clipboard::paste(cx);
    });
    wait_for_import(cx);
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        assert!(queue.is_empty());
        assert!(matches!(
            queue.feedback(),
            ImportFeedback::Clipboard { added: 0, .. }
        ));
        cx.write_to_clipboard(clipboard_bitmap());
        imgconvert_gpui_queue::clipboard::paste(cx);
        assert!(imgconvert_gpui_queue::import::cancel_import(cx));
    });
    wait_for_import(cx);
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        assert!(queue.is_empty());
        assert_eq!(queue.feedback(), &ImportFeedback::Cancelled);
        let mut entries = clipboard_bitmap().entries;
        entries.push(ClipboardEntry::Image(Image::from_bytes(
            ImageFormat::Png,
            vec![1, 2],
        )));
        cx.write_to_clipboard(ClipboardItem { entries });
        imgconvert_gpui_queue::clipboard::paste(cx);
    });
    wait_for_import(cx);
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        assert_eq!(queue.len(), 1);
        assert!(matches!(queue.feedback(), ImportFeedback::Clipboard { added: 1, issues } if issues.contains(&imgconvert_gpui_shared::queue_model::ClipboardIssue::ImageIssues(1))));
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("queue-clear", cx);
    })
    .unwrap();
    cx.run_until_parked();
}

#[gpui_kit::test]
fn clipboard_paste_in_a_settings_input_edits_text_without_importing(cx: &mut TestAppContext) {
    use imgconvert_gpui_workflow::Section;
    let _locale = locale_guard();
    let (handle, workspace) = open_workspace_sized(cx, size(px(1_000.), px(1_400.)));
    cx.update_window(handle, |_, window, cx| {
        let form = workspace
            .read(cx)
            .workflow()
            .read(cx)
            .settings_form()
            .clone();
        form.update(cx, |form, cx| {
            form.show_section(Section::Output, cx);
        });
        window.render_frame(cx);
    })
    .unwrap();
    settle_animations(cx, handle);
    cx.update(|cx| cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string("pasted".into())));
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("settings-output-suffix", cx);
        window.press("secondary-a", cx);
        window.press("secondary-v", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update(|cx| {
        let models = AppModels::global(cx);
        assert!(models.queue().read(cx).is_empty());
        assert!(!models.queue().read(cx).is_importing());
        assert_eq!(
            models.settings().read(cx).settings().output_suffix,
            "pasted"
        );
    });
}

fn open_output_suffix_editor(cx: &mut TestAppContext) -> gpui_kit::AnyWindowHandle {
    let (handle, workspace) = open_workspace_sized(cx, size(px(1_000.), px(1_400.)));
    cx.update_window(handle, |_, window, cx| {
        let form = workspace
            .read(cx)
            .workflow()
            .read(cx)
            .settings_form()
            .clone();
        form.update(cx, |form, cx| {
            form.show_section(imgconvert_gpui_workflow::Section::Output, cx);
        });
        window.render_frame(cx);
    })
    .unwrap();
    settle_animations(cx, handle);
    cx.update_window(handle, |_, window, cx| {
        window.activate_window();
        window.click("settings-output-suffix", cx);
        window.press("secondary-a", cx);
    })
    .unwrap();
    handle
}

#[gpui_kit::test]
fn suffix_feedback_clears_when_blur_restores_saved_text_after_preedit(cx: &mut TestAppContext) {
    use gpui_kit::EntityInputHandler as _;
    let _locale = locale_guard();
    let handle = open_output_suffix_editor(cx);
    cx.update_window(handle, |_, window, cx| {
        window.press("backspace", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        let feedback = window.find("settings-output-suffix-feedback");
        assert!(feedback.visible());
        assert_eq!(feedback.role(), Some(gpui_kit::Role::Label));
        assert_eq!(
            feedback.value(),
            Some("Enter at least one character, or turn this switch off to omit the suffix.")
        );
        let input = window
            .focused_input(cx)
            .unwrap()
            .as_input()
            .unwrap()
            .clone();
        input.update(cx, |input, cx| {
            input.replace_and_mark_text_in_range(None, "ni hao", Some(6..6), window, cx);
            assert!(input.marked_text_range(window, cx).is_some());
        });
        assert_eq!(input.read(cx).value().as_ref(), "ni hao");
        assert_eq!(
            AppModels::global(cx)
                .settings()
                .read(cx)
                .settings()
                .output_suffix,
            "_done"
        );
        window.click("privacy-open", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("settings-output-suffix").value(), Some("_done"));
        assert!(window.try_find("settings-output-suffix-feedback").is_none());
        assert_eq!(
            AppModels::global(cx)
                .settings()
                .read(cx)
                .settings()
                .output_suffix,
            "_done"
        );
        window.press("escape", cx);
        window.click("settings-output-suffix", cx);
        window.press("secondary-a", cx);
        window.input("确定", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update(|cx| {
        assert_eq!(
            AppModels::global(cx)
                .settings()
                .read(cx)
                .settings()
                .output_suffix,
            "确定"
        );
    });
}

#[gpui_kit::test]
fn suffix_feedback_preserves_empty_draft_default_fallback(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let handle = open_output_suffix_editor(cx);
    cx.update_window(handle, |_, window, cx| {
        window.press("backspace", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| window.click("privacy-open", cx))
        .unwrap();
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("settings-output-suffix").value(), Some("_done"));
        assert!(window.find("settings-output-suffix-feedback").visible());
        assert_eq!(
            AppModels::global(cx)
                .settings()
                .read(cx)
                .settings()
                .output_suffix,
            "_done"
        );
    })
    .unwrap();
}

#[gpui_kit::test]
fn suffix_feedback_preserves_adjustment_when_confirming_safe_text(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let handle = open_output_suffix_editor(cx);
    cx.update(|cx| cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string("bad/".into())));
    cx.update_window(handle, |_, window, cx| window.press("secondary-v", cx))
        .unwrap();
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| window.press("enter", cx))
        .unwrap();
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("settings-output-suffix").value(), Some("bad_"));
        assert_eq!(
            window.find("settings-output-suffix-feedback").value(),
            Some(
                "Unsupported path characters were replaced and the safe length limit was applied."
            )
        );
        assert_eq!(
            AppModels::global(cx)
                .settings()
                .read(cx)
                .settings()
                .output_suffix,
            "bad_"
        );
    })
    .unwrap();
}

#[gpui_kit::test]
fn clipboard_stop_after_worker_completion_prevents_commit_and_cleans_the_bitmap(
    cx: &mut TestAppContext,
) {
    use imgconvert_gpui_shared::queue_model::ImportFeedback;
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    cx.run_until_parked();
    let sessions = || -> std::collections::BTreeSet<std::path::PathBuf> {
        std::fs::read_dir(std::env::temp_dir())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with("imgconvert-clipboard-")
            })
            .map(|entry| entry.path())
            .collect()
    };
    let before = sessions();
    cx.update(|cx| {
        cx.write_to_clipboard(clipboard_bitmap());
        imgconvert_gpui_queue::clipboard::paste(cx);
    });
    // Start the importer, then execute only its worker. The foreground result
    // stays pending while the user's Stop command is dispatched.
    while cx.dispatcher.tick(true) {}
    assert!(cx.dispatcher.tick(false));
    while cx.dispatcher.tick(true) {}
    let created: Vec<_> = sessions().difference(&before).cloned().collect();
    assert_eq!(
        created.len(),
        1,
        "the bitmap was written before cancellation"
    );
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(AppModels::global(cx).queue().read(cx).is_importing());
        window.click("queue-cancel-import", cx);
    })
    .unwrap();
    wait_for_import(cx);
    cx.run_until_parked();
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        assert!(queue.is_empty());
        assert_eq!(queue.feedback(), &ImportFeedback::Cancelled);
    });
    assert!(!created[0].exists(), "late cancellation cleans its session");
}

#[gpui_kit::test]
fn clipboard_cancelled_rescan_preserves_an_existing_managed_source(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    cx.update(|cx| {
        cx.write_to_clipboard(clipboard_bitmap());
        imgconvert_gpui_queue::clipboard::paste(cx);
    });
    wait_for_import(cx);
    let path = cx.update(|cx| {
        AppModels::global(cx)
            .queue()
            .read(cx)
            .item_at(0)
            .unwrap()
            .path
            .to_string()
    });
    cx.update(|cx| {
        cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string(path.clone()));
        imgconvert_gpui_queue::clipboard::paste(cx);
    });
    while cx.dispatcher.tick(true) {}
    assert!(cx.dispatcher.tick(false));
    while cx.dispatcher.tick(true) {}
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("queue-cancel-import", cx);
    })
    .unwrap();
    wait_for_import(cx);
    cx.run_until_parked();
    assert!(
        std::path::Path::new(&path).exists(),
        "cancelling a rescan must not delete an older bitmap"
    );
    cx.update(|cx| assert_eq!(AppModels::global(cx).queue().read(cx).len(), 1));
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("queue-clear", cx);
    })
    .unwrap();
    cx.run_until_parked();
    assert!(!std::path::Path::new(&path).exists());
}

#[gpui_kit::test]
fn clipboard_partial_path_errors_are_visible_and_modals_do_not_import(cx: &mut TestAppContext) {
    use imgconvert_gpui_shared::queue_model::ImportFeedback;
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!(
        "imgconvert-clipboard-partial-{}",
        std::process::id()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let input = dir.join("photo.png");
    let spaced = dir.join("photo.png ");
    std::fs::write(&input, one_by_one_png()).unwrap();
    std::fs::write(&spaced, one_by_one_png()).unwrap();
    cx.update(|cx| {
        cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string(
            spaced.to_str().unwrap().to_string(),
        ));
        imgconvert_gpui_queue::clipboard::paste(cx);
    });
    wait_for_import(cx);
    cx.update(|cx| {
        // The scanner's existing extension policy skips `.png `, but must
        // never import the different valid `.png` file by trimming its path.
        assert!(AppModels::global(cx).queue().read(cx).is_empty());
    });
    cx.update(|cx| {
        cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string(format!(
            "{}\n{}",
            input.display(),
            dir.join("missing.png").display()
        )));
        imgconvert_gpui_queue::clipboard::paste(cx);
    });
    wait_for_import(cx);
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        assert_eq!(queue.len(), 1);
        assert_eq!(queue.item_at(0).unwrap().path.as_ref(), input.to_str().unwrap());
        assert!(matches!(queue.feedback(), ImportFeedback::Clipboard { added: 1, issues } if issues.iter().any(|issue| matches!(issue, imgconvert_gpui_shared::queue_model::ClipboardIssue::PathIssues { errors: 1, .. }))));
        cx.write_to_clipboard(clipboard_bitmap());
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        toggle_language(cx);
        window.render_frame(cx);
        assert!(
            window
                .find("queue-feedback")
                .value()
                .unwrap()
                .contains("1 个路径无法读取")
        );
        toggle_language(cx);
        window.render_frame(cx);
        window.click("plugin-diagnostics", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.has_active_dialog(cx));
        window.press("secondary-v", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        assert_eq!(queue.len(), 1);
        assert!(!queue.is_importing());
    });
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui_kit::test]
fn item_formats_menu_drives_mixed_outputs_and_reset(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, workspace) = open_workspace_sized(cx, size(px(760.), px(480.)));
    let dir = std::env::temp_dir().join(format!("imgconvert-s10-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("out")).unwrap();
    for name in ["one", "two"] {
        std::fs::write(dir.join(format!("{name}.png")), one_by_one_png()).unwrap();
    }
    cx.update(|cx| {
        let models = AppModels::global(cx).clone();
        models.queue().update(cx, |queue, cx| {
            queue.add_files(
                ["one", "two"]
                    .map(|name| imgconvert_backend::import::ImportScanFile {
                        path: dir
                            .join(format!("{name}.png"))
                            .to_string_lossy()
                            .into_owned(),
                        key: name.into(),
                        relative_dir: None,
                        metadata: None,
                    })
                    .to_vec(),
            );
            cx.notify();
        });
        models.settings().update(cx, |settings, cx| {
            settings.update(cx, |s| {
                s.format = "webp".into();
                s.result_cache = false;
            });
        });
        workspace
            .read(cx)
            .workflow()
            .clone()
            .update(cx, |workflow, cx| {
                workflow.set_output_dir(dir.join("out"), cx);
            });
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("item-format:one").visible());
        let row = window.find("one").bounds();
        let control = window.find("item-format:one").bounds();
        assert!(control.origin.x >= row.origin.x && control.right() <= row.right());
        assert!(control.origin.y >= row.origin.y && control.bottom() <= row.bottom());
        toggle_language(cx);
        let font = gpui_kit::component::Theme::global(cx).font_size;
        gpui_kit::component::Theme::update(cx, |theme| theme.font_size = font * 1.15);
        window.render_frame(cx);
        let row = window.find("one").bounds();
        let control = window.find("item-format:one").bounds();
        assert!(control.right() <= row.right() && control.bottom() <= row.bottom());
        assert!(
            window.find("queue-reset-formats").bounds().right()
                <= window.find("queue-drop-target").bounds().right()
        );
        gpui_kit::component::Theme::update(cx, |theme| theme.font_size = font);
        toggle_language(cx);
        window.render_frame(cx);
        AppModels::global(cx)
            .queue()
            .clone()
            .update(cx, |queue, cx| {
                queue.set_importing(true);
                cx.notify();
            });
        window.render_frame(cx);
        window.click("item-format:one", cx);
        assert!(window.try_find("popup-menu").is_none());
        AppModels::global(cx)
            .queue()
            .clone()
            .update(cx, |queue, cx| {
                queue.set_importing(false);
                cx.notify();
            });
        window.render_frame(cx);
        window.click("item-format:one", cx);
        window.render_frame(cx);
        let jpeg_ix = imgconvert_backend::convert::capabilities()
            .writable
            .iter()
            .position(|f| *f == "jpeg")
            .unwrap()
            + 2;
        window.within("popup-menu").click(jpeg_ix, cx);
        window.render_frame(cx);
    })
    .unwrap();
    settle_animations(cx, handle);
    cx.update_window(handle, |_, window, cx| {
        let jpeg_ix = imgconvert_backend::convert::capabilities()
            .writable
            .iter()
            .position(|f| *f == "jpeg")
            .unwrap()
            + 2;
        window.click("item-format:one", cx);
        window.render_frame(cx);
        // The first Down selects Follow global; subsequent Down skips the separator.
        for _ in 0..jpeg_ix {
            window.within("popup-menu").press("down", cx);
        }
        assert_eq!(
            window.within("popup-menu").find(jpeg_ix).selected(),
            Some(true)
        );
        window.within("popup-menu").press("enter", cx);
        window.render_frame(cx);
    })
    .unwrap();
    settle_animations(cx, handle);
    cx.update(|cx| {
        let models = AppModels::global(cx);
        assert_eq!(
            models
                .queue()
                .read(cx)
                .item(&"one".into())
                .unwrap()
                .target_format
                .as_deref(),
            Some("jpeg")
        );
        assert_eq!(models.settings().read(cx).settings().format, "webp");
    });
    cx.update_window(handle, |_, window, cx| {
        let models = AppModels::global(cx).clone();
        let form = workspace
            .read(cx)
            .workflow()
            .read(cx)
            .settings_form()
            .clone();
        // AVIF globally, but every actual output is JPEG/WebP: target size is valid.
        models.queue().update(cx, |queue, cx| {
            queue.set_target_format(&"two".into(), Some("webp"));
            cx.notify();
        });
        models.settings().update(cx, |settings, cx| {
            settings.update(cx, |s| s.format = "avif".into());
        });
        form.update(cx, |form, cx| form.set_target_size_enabled(true, cx));
        assert!(models.settings().read(cx).settings().target_size_enabled);
        assert!(!form.read(cx).has_invalid_configuration(cx));
        // An unsupported per-item format must block Start despite a supported global one.
        models.settings().update(cx, |settings, cx| {
            settings.update(cx, |s| s.format = "jpeg".into());
        });
        models.queue().update(cx, |queue, cx| {
            queue.set_target_format(&"two".into(), Some("png"));
            cx.notify();
        });
        assert!(form.read(cx).has_invalid_configuration(cx));
        models.queue().update(cx, |queue, cx| {
            queue.set_target_format(&"two".into(), None);
            cx.notify();
        });
        form.update(cx, |form, cx| form.set_target_size_enabled(false, cx));
        models.settings().update(cx, |settings, cx| {
            settings.update(cx, |s| s.format = "webp".into());
        });
        window.render_frame(cx);
        window.click("item-format:one", cx);
        assert_eq!(window.find("popup-menu").focused(), Some(true));
        window.press("escape", cx);
        window.render_frame(cx);
    })
    .unwrap();
    settle_animations(cx, handle);
    cx.update_window(handle, |_, window, cx| {
        window.click("workflow-start", cx);
    })
    .unwrap();
    wait_for_batch_to_settle(cx);
    assert!(dir.join("out/one_done.jpg").exists());
    assert!(dir.join("out/two_done.webp").exists());
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("queue-reset-formats", cx);
        window.render_frame(cx);
    })
    .unwrap();
    cx.update(|cx| {
        assert!(
            AppModels::global(cx)
                .queue()
                .read(cx)
                .items()
                .iter()
                .all(|item| item.target_format.is_none() && item.status == ItemStatus::Pending)
        );
    });
    std::fs::remove_dir_all(dir).unwrap();
}

/// Copy through the real read-only document control, using the test platform's
/// clipboard. This never reads or overwrites the host's native clipboard.
fn copy_legal_document(cx: &mut TestAppContext, handle: gpui_kit::AnyWindowHandle) -> String {
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("legal-document", cx);
        window.press("secondary-a", cx);
        window.press("secondary-c", cx);
        cx.read_from_clipboard()
            .and_then(|item| item.text())
            .unwrap_or_default()
    })
    .unwrap()
}

#[gpui_kit::test]
fn legal_dialogs_focus_the_reading_control_on_open_and_restore_the_trigger(
    cx: &mut TestAppContext,
) {
    let _locale = locale_guard();
    let (handle, _) = open_workspace(cx);
    for (trigger, expected, expected_label) in [
        (
            "privacy-open",
            include_str!("../../../../../PRIVACY.en.md"),
            "Privacy and support",
        ),
        (
            "licenses-open",
            include_str!("../../../THIRD_PARTY_LICENSES.md"),
            "About and licenses",
        ),
    ] {
        cx.update_window(handle, |_, window, cx| {
            window.activate_window();
            window.render_frame(cx);
            for _ in 0..40 {
                if window.find(trigger).focused() == Some(true) {
                    break;
                }
                window.press("tab", cx);
                window.render_frame(cx);
            }
            assert_eq!(window.find(trigger).focused(), Some(true));
            cx.write_to_clipboard(gpui_kit::ClipboardItem::new_string("before opening".into()));
            window.press("enter", cx);
            window.render_frame(cx);
            assert!(window.has_active_dialog(cx));
            assert_eq!(
                window.find("legal-document").role(),
                Some(gpui_kit::Role::MultilineTextInput)
            );
            assert_eq!(window.find("legal-document").label(), Some(expected_label));
            assert_eq!(window.find("legal-document").focused(), Some(true));
            // No click or Tab to focus the body: opening owns initial focus.
            window.press("secondary-a", cx);
            window.press("secondary-c", cx);
            assert_eq!(
                cx.read_from_clipboard()
                    .and_then(|item| item.text())
                    .as_deref(),
                Some(expected)
            );
        })
        .unwrap();
        // Root action dispatch is deferred. End each platform event before
        // inspecting the resulting frame, as a native key event does.
        for (key, expected_document) in [("tab", false), ("shift-tab", true), ("shift-tab", false)]
        {
            cx.update_window(handle, |_, window, cx| window.press(key, cx))
                .unwrap();
            cx.update_window(handle, |_, window, cx| {
                window.render_frame(cx);
                assert_eq!(
                    window.find("legal-document").focused(),
                    Some(expected_document)
                );
                let trap = gpui_kit::base::active_focus_trap(window, cx)
                    .expect("focus must stay inside the legal dialog");
                assert!(trap.contains_focused(window, cx));
            })
            .unwrap();
        }
        let first = cx
            .update_window(handle, |_, window, cx| window.focused(cx).unwrap())
            .unwrap();
        let mut visited = vec![first.clone()];
        let mut completed_cycle = false;
        let mut reached_close = false;
        for _ in 0..8 {
            cx.update_window(handle, |_, window, cx| window.press("shift-tab", cx))
                .unwrap();
            let focused = cx
                .update_window(handle, |_, window, cx| {
                    window.render_frame(cx);
                    assert!(gpui_kit::base::active_focus_trap(window, cx).is_some());
                    reached_close |= window.find("legal-close").focused() == Some(true);
                    window.focused(cx).unwrap()
                })
                .unwrap();
            assert_ne!(visited.last(), Some(&focused), "reverse Tab must move");
            if focused == first {
                completed_cycle = true;
                break;
            }
            assert!(
                !visited.contains(&focused),
                "only the cycle start may repeat"
            );
            visited.push(focused);
        }
        assert!(completed_cycle, "reverse Tab must complete a modal cycle");
        // Document, support link and the localized close button: Kit's
        // corner close button is not shown.
        assert_eq!(visited.len(), 3, "document, support and close");
        assert!(reached_close, "the localized close button is in the cycle");
        cx.update_window(handle, |_, window, cx| {
            window.press("escape", cx);
            window.render_frame(cx);
            assert!(!window.has_active_dialog(cx));
        })
        .unwrap();
        settle_animations(cx, handle);
        cx.update_window(handle, |_, window, _| {
            assert_eq!(window.find(trigger).focused(), Some(true));
        })
        .unwrap();
    }
}

#[gpui_kit::test]
fn privacy_policy_is_offline_readonly_localized_and_restores_focus(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _) = open_workspace_sized(cx, size(px(760.), px(480.)));
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        for _ in 0..30 {
            if window.find("privacy-open").focused() == Some(true) {
                break;
            }
            window.press("tab", cx);
            window.render_frame(cx);
        }
        assert_eq!(window.find("privacy-open").focused(), Some(true));
        window.press("enter", cx);
        window.render_frame(cx);
        assert!(window.find("legal-dialog").visible());
        let document = window.find("legal-document").bounds();
        let close = window.find("legal-close").bounds();
        assert!(document.bottom() < close.origin.y);
        assert!(close.bottom() < window.viewport_size().height);
    })
    .unwrap();
    let english = include_str!("../../../../../PRIVACY.en.md");
    assert!(
        copy_legal_document(cx, handle) == english,
        "the entire English policy is available offline"
    );
    cx.update_window(handle, |_, window, cx| {
        window.input("must not replace the policy", cx);
        window.press("backspace", cx);
        window.press("secondary-v", cx);
    })
    .unwrap();
    assert!(
        copy_legal_document(cx, handle) == english,
        "editing and paste cannot change the policy"
    );
    assert!(
        cx.opened_url().is_none(),
        "opening a local document does not open a browser"
    );
    cx.update_window(handle, |_, window, cx| window.press("tab", cx))
        .unwrap();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.press("enter", cx);
    })
    .unwrap();
    assert_eq!(
        cx.opened_url().as_deref(),
        Some("https://github.com/web-casa/ImgConvert/issues")
    );
    cx.update(toggle_language);
    cx.run_until_parked();
    assert_eq!(
        copy_legal_document(cx, handle),
        include_str!("../../../../../PRIVACY.md")
    );
    cx.update(|cx| assert!(AppModels::global(cx).queue().read(cx).is_empty()));
    cx.update_window(handle, |_, window, cx| {
        window.press("escape", cx);
        window.render_frame(cx);
        assert!(!window.has_active_dialog(cx));
    })
    .unwrap();
    settle_animations(cx, handle);
    cx.update_window(handle, |_, window, _| {
        assert_eq!(window.find("privacy-open").focused(), Some(true));
    })
    .unwrap();
}

#[gpui_kit::test]
fn licenses_include_the_full_gpui_and_native_notices_and_remain_copyable(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _) = open_workspace(cx);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("licenses-open", cx);
        window.render_frame(cx);
        assert!(window.find("legal-document").visible());
    })
    .unwrap();
    let expected = include_str!("../../../THIRD_PARTY_LICENSES.md");
    let copied = copy_legal_document(cx, handle);
    assert!(
        copied == expected,
        "copy includes the end of the complete license bundle"
    );
    for marker in [
        "gpui-kit@0.12.0",
        "gpui-pre@0.3.15",
        "LICENSE-LUCIDE",
        "libavif/LICENSE",
        "vendor/third_party/libyuv/LICENSE",
        "The Independent JPEG Group",
        "Project notice",
    ] {
        assert!(copied.contains(marker), "missing attribution: {marker}");
    }
    cx.update_window(handle, |_, window, cx| {
        window.press("end", cx);
        window.press("pagedown", cx);
        window.press("escape", cx);
        window.render_frame(cx);
        assert!(!window.has_active_dialog(cx));
    })
    .unwrap();
    settle_animations(cx, handle);
    cx.update_window(handle, |_, window, cx| {
        window.click("licenses-open", cx);
        window.render_frame(cx);
        window.click("legal-close", cx);
        window.render_frame(cx);
        assert!(!window.has_active_dialog(cx));
    })
    .unwrap();
}

#[gpui_kit::test]
fn parity_scan_reports_failures_and_stop_preserves_existing_queue(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!("imgconvert-s12-scan-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join("source.png");
    std::fs::write(&file, one_by_one_png()).unwrap();
    cx.update(|cx| {
        imgconvert_gpui_queue::import::import_paths(
            vec![file.clone(), dir.join("missing.png")],
            cx,
        );
    });
    wait_for_import(cx);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        let text = window.find("queue-feedback").value().unwrap().to_owned();
        assert!(
            text.contains("Added 1 file")
                && !text.contains("1 files")
                && text.contains("Unreadable paths: 1"),
            "{text}"
        );
        toggle_language(cx);
        window.render_frame(cx);
        assert!(
            window
                .find("queue-feedback")
                .value()
                .unwrap()
                .contains("1 个路径无法读取")
        );
        toggle_language(cx);
        let unseen = dir.join("unseen.png");
        std::fs::write(&unseen, one_by_one_png()).unwrap();
        imgconvert_gpui_queue::import::import_paths(vec![unseen], cx);
        // The worker has not run; Stop deterministically cancels this scan.
        window.render_frame(cx);
        window.click("queue-cancel-import", cx);
    })
    .unwrap();
    wait_for_import(cx);
    cx.update(|cx| assert_eq!(AppModels::global(cx).queue().read(cx).len(), 1));
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(
            window
                .find("queue-feedback")
                .value()
                .unwrap()
                .contains("Added 0 files")
        );
    })
    .unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui_kit::test]
fn parity_structured_errors_retranslate_and_remove_preserves_sources(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _) = open_workspace_sized(cx, size(px(760.), px(480.)));
    let key = gpui_kit::SharedString::from("parity-source");
    cx.update(|cx| {
        AppModels::global(cx)
            .queue()
            .clone()
            .update(cx, |queue, cx| {
                queue.add_files(vec![imgconvert_backend::import::ImportScanFile {
                    key: key.to_string(),
                    path: "/no-real-data/source.png".into(),
                    relative_dir: None,
                    metadata: Some(imgconvert_backend::import::ImportImageMetadata {
                        animation: imgconvert_backend::import::ImportAnimation::Static,
                        format: "png".into(),
                        width: 1,
                        height: 1,
                        dpi_x: None,
                        dpi_y: None,
                        page_count: None,
                    }),
                }]);
                queue.apply_batch_event(
                    &imgconvert_backend::convert::BatchProgressEvent::FileError {
                        index: 0,
                        input: "/no-real-data/source.png".into(),
                        error: imgconvert_backend::command_error::CommandError::file_not_found(
                            "/no-real-data/source.png",
                            "PRIVATE backend detail",
                        ),
                    },
                    std::slice::from_ref(&key),
                );
                cx.notify();
            });
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(
            window.find("status:parity-source").value(),
            Some("Failed · File not found: /no-real-data/source.png")
        );
        toggle_language(cx);
        window.render_frame(cx);
        assert_eq!(
            window.find("status:parity-source").value(),
            Some("失败 · 找不到文件：/no-real-data/source.png")
        );
        let row = window.find("parity-source").bounds();
        let remove = window.find("remove:parity-source").bounds();
        assert!(remove.right() <= row.right() && remove.bottom() <= row.bottom());
        window.click("remove:parity-source", cx);
        window.render_frame(cx);
        assert!(window.find("queue-empty").visible());
    })
    .unwrap();
    cx.update(|cx| assert!(AppModels::global(cx).queue().read(cx).is_empty()));
}

#[gpui_kit::test]
fn parity_pdf_import_metadata_and_source_format_menu(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _) = open_workspace(cx);
    cx.update(|cx| {
        AppModels::global(cx)
            .settings()
            .clone()
            .update(cx, |settings, cx| {
                settings.update(cx, |s| s.format = "png".into());
            });
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("workflow-format").value(), Some("PNG"));
    })
    .unwrap();
    let dir = std::env::temp_dir().join(format!("imgconvert-s12-pdf-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let pdf = dir.join("document.pdf");
    std::fs::write(&pdf, include_bytes!("fixtures/minimal.pdf")).unwrap();
    let png = dir.join("image.png");
    std::fs::write(&png, one_by_one_png()).unwrap();
    cx.update(|cx| imgconvert_gpui_queue::import::import_paths(vec![pdf.clone(), png.clone()], cx));
    wait_for_import(cx);
    let (pdf_key, png_key) = cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        let pdf_item = queue.items().iter().find(|item| item.is_pdf()).unwrap();
        assert_eq!(pdf_item.page_count, Some(1));
        assert_eq!(pdf_item.source_format.as_deref(), Some("pdf"));
        assert!(pdf_item.source_width.is_some() && pdf_item.source_height.is_some());
        let png_item = queue.items().iter().find(|item| !item.is_pdf()).unwrap();
        (pdf_item.key.clone(), png_item.key.clone())
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("workflow-format").value(), Some("PNG · Source"));
        toggle_language(cx);
        window.render_frame(cx);
        assert_eq!(window.find("workflow-format").value(), Some("PNG · 来源"));
        toggle_language(cx);
        window.render_frame(cx);
        let meta_id = gpui_kit::SharedString::from(format!("meta:{pdf_key}"));
        assert!(window.find(meta_id).value().unwrap().contains("PDF"));
        window.click(
            gpui_kit::SharedString::from(format!("item-format:{png_key}")),
            cx,
        );
        window.render_frame(cx);
        let png_ix = imgconvert_backend::convert::capabilities()
            .writable
            .iter()
            .position(|format| *format == "png")
            .unwrap()
            + 2;
        assert_eq!(
            window.within("popup-menu").find(png_ix).label(),
            Some("PNG · Source")
        );
        window.within("popup-menu").press("escape", cx);
    })
    .unwrap();
    settle_animations(cx, handle);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click(
            gpui_kit::SharedString::from(format!("remove:{png_key}")),
            cx,
        );
        window.render_frame(cx);
    })
    .unwrap();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("workflow-format").value(), Some("PNG"));
    })
    .unwrap();
    assert!(
        png.exists() && pdf.exists(),
        "removing regular inputs must preserve originals"
    );
    cx.update(|cx| imgconvert_gpui_queue::import::import_paths(vec![png], cx));
    wait_for_import(cx);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("workflow-format").value(), Some("PNG · Source"));
        window.click("queue-clear", cx);
    })
    .unwrap();
    // Queue observers run when the app update closes, before the next frame.
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("workflow-format").value(), Some("PNG"));
    })
    .unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui_kit::test]
fn parity_remove_clipboard_item_cleans_only_its_registered_file(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _) = open_workspace(cx);
    cx.update(|cx| cx.write_to_clipboard(clipboard_bitmap()));
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("queue-paste", cx);
    })
    .unwrap();
    wait_for_import(cx);
    let (key, path) = cx.update(|cx| {
        let item = AppModels::global(cx).queue().read(cx).item_at(0).unwrap();
        (
            item.key.clone(),
            std::path::PathBuf::from(item.path.as_ref()),
        )
    });
    assert!(path.exists());
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click(gpui_kit::SharedString::from(format!("remove:{key}")), cx);
    })
    .unwrap();
    cx.run_until_parked();
    assert!(!path.exists());
    cx.update(|cx| assert!(AppModels::global(cx).queue().read(cx).is_empty()));
}

#[gpui_kit::test]
fn parity_next_batch_keeps_completed_items_and_converts_only_new_inputs(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let dir =
        std::env::temp_dir().join(format!("imgconvert-s12-next-batch-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("out")).unwrap();
    for name in ["first", "next"] {
        std::fs::write(dir.join(format!("{name}.png")), one_by_one_png()).unwrap();
    }
    let first = dir.join("first.png");
    cx.update(|cx| {
        AppModels::global(cx)
            .settings()
            .clone()
            .update(cx, |settings, cx| {
                settings.update(cx, |settings| {
                    settings.format = "png".into();
                    settings.result_cache = false;
                })
            });
        imgconvert_gpui_queue::import::import_paths(vec![first], cx);
    });
    wait_for_import(cx);
    let workflow = cx.update(|cx| workspace.read(cx).workflow().clone());
    cx.update(|cx| {
        workflow.update(cx, |panel, cx| {
            panel.start_with_output_dir(dir.join("out"), None, cx);
        });
    });
    wait_for_batch_to_settle(cx);
    let (first_key, status) = cx.update(|cx| {
        let item = AppModels::global(cx).queue().read(cx).item_at(0).unwrap();
        assert!(
            matches!(item.status, ItemStatus::Done { .. }),
            "{:?}",
            item.status
        );
        (item.key.clone(), item.status.clone())
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("workflow-start", cx);
        assert!(!progress_bridge::is_busy(cx));
    })
    .unwrap();
    cx.update(|cx| imgconvert_gpui_queue::import::import_paths(vec![dir.join("next.png")], cx));
    wait_for_import(cx);
    let previous = current_batch_id(cx);
    cx.update(|cx| {
        workflow.update(cx, |panel, cx| {
            panel.start_with_output_dir(dir.join("out"), None, cx);
        });
    });
    wait_for_batch_after(cx, previous);
    cx.update(|cx| {
        let models = AppModels::global(cx);
        assert_eq!(models.batch().read(cx).total(), 1);
        assert_eq!(
            models.queue().read(cx).item(&first_key).unwrap().status,
            status
        );
        assert!(matches!(
            models.queue().read(cx).item_at(1).unwrap().status,
            ItemStatus::Done { .. }
        ));
    });
    // A later job must not overwrite the original of an already completed
    // queue item, even when overwrite mode and self-overwrite are permitted.
    let original = std::fs::read(dir.join("first.png")).unwrap();
    std::fs::create_dir_all(dir.join("other")).unwrap();
    let collision = dir.join("other/first.png");
    std::fs::write(&collision, one_by_one_png()).unwrap();
    cx.update(|cx| {
        AppModels::global(cx)
            .settings()
            .clone()
            .update(cx, |settings, cx| {
                settings.update(cx, |s| {
                    s.output_suffix_enabled = false;
                    s.overwrite = imgconvert_backend::settings::OverwriteMode::Overwrite;
                });
            });
        imgconvert_gpui_queue::import::import_paths(vec![collision], cx);
    });
    wait_for_import(cx);
    let previous = current_batch_id(cx);
    cx.update(|cx| {
        workflow.update(cx, |panel, cx| {
            panel.start_with_output_dir(dir.clone(), None, cx);
        });
    });
    wait_for_batch_after(cx, previous);
    cx.update(|cx| {
        let models = AppModels::global(cx);
        assert_eq!(models.batch().read(cx).total(), 1);
        assert_eq!(models.batch().read(cx).failed(), 1);
        assert_eq!(models.queue().read(cx).item(&first_key).unwrap().status, status);
        assert!(matches!(&models.queue().read(cx).item_at(2).unwrap().status, ItemStatus::Error { error } if error.code == imgconvert_backend::command_error::ErrorCode::OutputConflictsWithInput));
    });
    assert_eq!(std::fs::read(dir.join("first.png")).unwrap(), original);
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui_kit::test]
fn animation_facts_mark_rows_and_count_pending_inputs_before_decode(cx: &mut TestAppContext) {
    use imgconvert_backend::import::ImportAnimation;
    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!("imgconvert-b2b-animation-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("out")).unwrap();
    std::fs::write(dir.join("static.png"), one_by_one_png()).unwrap();
    std::fs::write(
        dir.join("animated.png"),
        include_bytes!("fixtures/animated.png"),
    )
    .unwrap();
    std::fs::write(dir.join("prefix.png"), &one_by_one_png()[..33]).unwrap();
    cx.update(|cx| {
        imgconvert_gpui_queue::import::import_paths(
            vec![
                dir.join("static.png"),
                dir.join("animated.png"),
                dir.join("prefix.png"),
            ],
            cx,
        );
    });
    wait_for_import(cx);
    let (animated, unknown) = cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        assert_eq!(queue.animation_counts(), (1, 1));
        (
            queue
                .items()
                .iter()
                .find(|item| item.animation == ImportAnimation::Animated)
                .unwrap()
                .key
                .clone(),
            queue
                .items()
                .iter()
                .find(|item| item.animation == ImportAnimation::Unknown)
                .unwrap()
                .key
                .clone(),
        )
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(
            window
                .find("workflow-animation-check")
                .label()
                .unwrap()
                .contains("1 animated (unsupported) · 1 unverified")
        );
        assert!(
            window
                .find(gpui_kit::SharedString::from(format!("meta:{animated}")))
                .value()
                .unwrap()
                .contains("Animated · unsupported")
        );
        toggle_language(cx);
        window.render_frame(cx);
        assert!(
            window
                .find("workflow-animation-check")
                .label()
                .unwrap()
                .contains("1 个动画（暂不支持）")
        );
        assert!(
            window
                .find(gpui_kit::SharedString::from(format!("meta:{unknown}")))
                .value()
                .unwrap()
                .contains("动画状态未确认")
        );
    })
    .unwrap();
    let workflow = cx.update(|cx| workspace.read(cx).workflow().clone());
    cx.update(|cx| {
        AppModels::global(cx)
            .settings()
            .clone()
            .update(cx, |settings, cx| {
                settings.update(cx, |s| {
                    s.format = "png".into();
                    s.result_cache = false;
                });
            });
        workflow.update(cx, |panel, cx| {
            panel.start_with_output_dir(dir.join("out"), None, cx);
        });
    });
    wait_for_batch_to_settle(cx);
    cx.update(|cx| {
        let models = AppModels::global(cx);
        let queue = models.queue().read(cx);
        assert_eq!((models.batch().read(cx).completed(),models.batch().read(cx).failed()),(1,2));
        assert!(matches!(&queue.item(&animated).unwrap().status,ItemStatus::Error {error} if error.code == imgconvert_backend::command_error::ErrorCode::ConversionFailed && error.detail.as_deref().is_some_and(|detail| detail.contains("动画 PNG"))));
        assert!(matches!(&queue.item(&unknown).unwrap().status,ItemStatus::Error {error} if !error.detail.as_deref().is_some_and(|detail| detail.contains("动画 PNG"))));
    });
    std::fs::remove_dir_all(dir).unwrap();
}

#[gpui_kit::test]
fn precision_warnings_survive_queue_completion_and_retranslate(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!("imgconvert-b2b-precision-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("out")).unwrap();
    let source = dir.join("source.png");
    std::fs::write(&source, include_bytes!("fixtures/precision16.png")).unwrap();
    cx.update(|cx| imgconvert_gpui_queue::import::import_paths(vec![source], cx));
    wait_for_import(cx);
    let key = cx.update(|cx| {
        AppModels::global(cx)
            .queue()
            .read(cx)
            .item_at(0)
            .unwrap()
            .key
            .clone()
    });
    let workflow = cx.update(|cx| workspace.read(cx).workflow().clone());
    cx.update(|cx| {
        AppModels::global(cx)
            .settings()
            .clone()
            .update(cx, |settings, cx| {
                settings.update(cx, |s| {
                    s.format = "jpeg".into();
                    s.result_cache = false;
                });
            });
        workflow.update(cx, |panel, cx| {
            panel.start_with_output_dir(dir.join("out"), None, cx);
        });
    });
    wait_for_batch_to_settle(cx);
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().read(cx);
        let item = queue.item(&key).unwrap();
        assert!(matches!(item.status, ItemStatus::Done { .. }));
        assert!(item.warnings.contains(
            &imgconvert_backend::convert::ConvertWarning::BitDepthReduced { from: 16, to: 8 }
        ));
        assert!(
            item.warnings
                .contains(&imgconvert_backend::convert::ConvertWarning::AlphaFlattened)
        );
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        let id = gpui_kit::SharedString::from(format!("status:{key}"));
        let text = window.find(id.clone()).value().unwrap().to_owned();
        assert!(
            text.contains("16-bit to 8-bit") && text.contains("opaque background"),
            "{text}"
        );
        toggle_language(cx);
        window.render_frame(cx);
        let text = window.find(id).value().unwrap().to_owned();
        assert!(
            text.contains("16 位降至 8 位") && text.contains("不透明背景"),
            "{text}"
        );
    })
    .unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

/// Dragging the quality slider with the pointer writes the setting along the
/// track, in both directions, through Kit's own hit testing.
#[gpui_kit::test]
fn quality_slider_follows_a_pointer_drag(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    let quality = |cx: &mut TestAppContext| {
        cx.run_until_parked();
        cx.update(|cx| AppModels::global(cx).settings().read(cx).settings().quality)
    };
    let start = quality(cx);
    for (from, to, check) in [
        (0.5_f32, 0.98_f32, (|q: u8| q >= 95) as fn(u8) -> bool),
        (0.98, 0.02, |q: u8| q <= 5),
        (0.02, 0.5, |q: u8| (40..=60).contains(&q)),
    ] {
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            let bounds = window.find("settings-quality").bounds();
            let at = |fraction: f32| {
                gpui_kit::point(
                    bounds.left() + bounds.size.width * fraction,
                    bounds.center().y,
                )
            };
            window.drag(at(from), at(to), cx);
        })
        .unwrap();
        let value = quality(cx);
        assert!(check(value), "{from} -> {to}: quality {value}");
    }
    assert_ne!(start, 0);
}

/// A real Kit Select: Enter confirms the highlighted choice and writes the
/// setting; Escape closes the list and keeps the value.
#[gpui_kit::test]
fn select_confirms_with_enter_and_escape_keeps_the_value(cx: &mut TestAppContext) {
    use imgconvert_gpui_workflow::SettingsTab;

    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let overwrite = |cx: &mut TestAppContext| {
        cx.run_until_parked();
        cx.update(|cx| {
            AppModels::global(cx)
                .settings()
                .read(cx)
                .settings()
                .overwrite
        })
    };
    let before = overwrite(cx);
    cx.update_window(handle, |_, window, cx| {
        let form = workspace
            .read(cx)
            .workflow()
            .read(cx)
            .settings_form()
            .clone();
        form.update(cx, |form, cx| form.set_tab(SettingsTab::Output, cx));
        window.render_frame(cx);
        window.click("settings-overwrite", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| {
        window.press("down", cx);
        window.press("enter", cx);
    })
    .unwrap();
    let chosen = overwrite(cx);
    assert_ne!(chosen, before, "Enter confirms the next choice");
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("settings-overwrite", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| {
        window.press("down", cx);
        window.press("escape", cx);
    })
    .unwrap();
    assert_eq!(overwrite(cx), chosen, "Escape keeps the value");
    // Reopened, the same kind of keystrokes confirm (Up here: the choice is
    // now the last one), so Escape is what discarded the move above.
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("settings-overwrite", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| {
        window.press("up", cx);
        window.press("enter", cx);
    })
    .unwrap();
    assert_ne!(overwrite(cx), chosen, "the list confirms when not escaped");
}

/// With the theme set to follow the system, a platform appearance change
/// switches the glass and Kit themes; an explicit choice ignores it.
#[gpui_kit::test]
fn system_theme_follows_the_platform_appearance(cx: &mut TestAppContext) {
    use gpui_kit::WindowAppearance;
    use imgconvert_backend::settings::Theme;
    use imgconvert_gpui_shared::theme::ActiveGlass as _;

    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    let set_theme = |cx: &mut TestAppContext, theme: Theme| {
        cx.update(|cx| {
            AppModels::global(cx)
                .settings()
                .clone()
                .update(cx, |settings, cx| {
                    settings.update(cx, |settings| settings.theme = theme);
                });
        });
        cx.run_until_parked();
    };
    let dark = |cx: &mut TestAppContext| {
        cx.run_until_parked();
        cx.update(|cx| {
            (
                cx.glass().mode().is_dark(),
                gpui_kit::component::ActiveTheme::theme(cx).mode.is_dark(),
            )
        })
    };
    set_theme(cx, Theme::System);
    assert_eq!(dark(cx), (false, false), "the test platform starts light");
    cx.simulate_window_appearance_change(handle, WindowAppearance::Dark);
    assert_eq!(dark(cx), (true, true), "follows the platform to dark");
    cx.simulate_window_appearance_change(handle, WindowAppearance::Light);
    assert_eq!(dark(cx), (false, false), "and back to light");
    set_theme(cx, Theme::Light);
    cx.simulate_window_appearance_change(handle, WindowAppearance::Dark);
    assert_eq!(dark(cx), (false, false), "an explicit theme ignores it");
    cx.simulate_window_appearance_change(handle, WindowAppearance::Light);
}

/// Cancel during a real batch: the bar switches to Cancelling, the batch
/// ends as cancelled, nothing is written, and the files stay pending.
#[gpui_kit::test]
fn cancel_stops_a_running_batch_without_outputs(cx: &mut TestAppContext) {
    use imgconvert_gpui_shared::BatchPhase;

    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!("imgconvert-gpui-cancel-{}", std::process::id()));
    let out = dir.join("out");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&out).unwrap();
    let keys = ["c0", "c1", "c2"];
    cx.update(|cx| {
        let models = AppModels::global(cx).clone();
        models.queue().update(cx, |queue, cx| {
            queue.add_files(
                keys.iter()
                    .map(|key| {
                        let path = dir.join(format!("{key}.png"));
                        std::fs::write(&path, one_by_one_png()).unwrap();
                        imgconvert_backend::import::ImportScanFile {
                            path: path.to_string_lossy().into_owned(),
                            key: (*key).into(),
                            relative_dir: None,
                            metadata: None,
                        }
                    })
                    .collect(),
            );
            cx.notify();
        });
        let workflow = workspace.read(cx).workflow().clone();
        workflow.update(cx, |workflow, cx| workflow.set_output_dir(out.clone(), cx));
    });
    // Holding the execution gate parks the started batch on its thread.
    let gate = cx.update(|cx| {
        imgconvert_gpui_shared::Services::global(cx)
            .batch()
            .execution_gate()
            .handle()
    });
    let held_gate = gate.lock().unwrap();
    let previous = current_batch_id(cx);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("workflow-start", cx);
    })
    .unwrap();
    wait_until(cx, "the batch runs", |cx| {
        AppModels::global(cx).batch().read(cx).is_active()
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("workflow-cancel").visible());
        window.click("workflow-cancel", cx);
        window.render_frame(cx);
    })
    .unwrap();
    cx.update(|cx| {
        assert_eq!(
            *AppModels::global(cx).batch().read(cx).phase(),
            BatchPhase::Cancelling
        );
    });
    drop(held_gate);
    wait_for_batch_after(cx, previous);
    cx.update(|cx| {
        let models = AppModels::global(cx);
        match models.batch().read(cx).phase() {
            BatchPhase::Finished(summary) => assert!(summary.cancelled, "{summary:?}"),
            phase => panic!("expected a cancelled finish, got {phase:?}"),
        }
        let queue = models.queue().read(cx);
        for key in keys {
            let status = &queue.item(&key.into()).unwrap().status;
            assert_eq!(*status, ItemStatus::Pending, "{key} stays pending");
        }
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        let status = window.find("workflow-status").value().unwrap().to_owned();
        assert!(status.starts_with("Cancelled"), "{status}");
        assert!(window.find("workflow-start").visible());
    })
    .unwrap();
    let written = std::fs::read_dir(&out).unwrap().count();
    assert_eq!(written, 0, "no output after cancelling before any file");
    let _ = std::fs::remove_dir_all(&dir);
}

#[gpui_kit::test]
fn settings_controls_expose_native_names_roles_and_toggle_state(cx: &mut TestAppContext) {
    use imgconvert_gpui_shared::i18n::{Locale, tr};
    use imgconvert_gpui_workflow::{Section, SettingsTab};

    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let form = cx.update(|cx| {
        workspace
            .read(cx)
            .workflow()
            .read(cx)
            .settings_form()
            .clone()
    });
    for locale in [Locale::English, Locale::SimplifiedChinese] {
        cx.update(|cx| {
            imgconvert_gpui_shared::i18n::set_locale(locale);
            cx.refresh_windows();
        });
        cx.update_window(handle, |_, window, cx| {
            form.update(cx, |form, cx| form.set_format("jpeg", window, cx));
            for section in Section::ALL {
                form.update(cx, |form, cx| form.show_section(section, cx));
                window.render_frame(cx);
                let heading = window.find(section.id());
                assert_eq!(heading.role(), Some(gpui_kit::Role::Heading), "{section:?}");
                assert!(
                    heading.label().is_some_and(|label| !label.is_empty()),
                    "{section:?}"
                );
                let tab = window.find(section.tab().id());
                assert_eq!(tab.role(), Some(gpui_kit::Role::Tab), "{section:?}");
                assert_eq!(tab.checked(), Some(true), "{section:?}");
            }
            form.update(cx, |form, cx| form.show_section(Section::Output, cx));
            window.render_frame(cx);
            assert_eq!(
                window.find(Section::Output.id()).label(),
                Some(tr("settings.output_section").as_ref())
            );
            assert_eq!(window.find(SettingsTab::Format.id()).checked(), Some(false));
            form.update(cx, |form, cx| form.set_tab(SettingsTab::Format, cx));
            window.render_frame(cx);
            let quality = window.find("settings-quality");
            assert_eq!(quality.role(), Some(gpui_kit::Role::Slider));
            assert_eq!(quality.label(), Some(tr("settings.quality").as_ref()));
            let group = window.find("workflow-format");
            assert_eq!(group.role(), Some(gpui_kit::Role::RadioGroup));
            assert_eq!(group.label(), Some(tr("settings.target_format").as_ref()));
            let png = window.find("format-card:png");
            assert_eq!(png.role(), Some(gpui_kit::Role::RadioButton));
            assert_eq!(png.label(), Some("PNG"));
            assert_eq!(png.checked(), Some(false));
            window.click("format-card:png", cx);
        })
        .unwrap();
        cx.run_until_parked();
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            assert_eq!(window.find("format-card:png").checked(), Some(true));
            assert_eq!(
                AppModels::global(cx).settings().read(cx).settings().format,
                "png"
            );
            // The card group is one Tab stop; arrows move the selection.
            assert_eq!(window.find("workflow-format").focused(), Some(true));
            window.press("left", cx);
            window.render_frame(cx);
            assert_eq!(window.find("format-card:jpeg").checked(), Some(true));
            assert_eq!(
                AppModels::global(cx).settings().read(cx).settings().format,
                "jpeg"
            );
            window.press("end", cx);
            assert_eq!(
                AppModels::global(cx).settings().read(cx).settings().format,
                "avif"
            );
            window.press("left", cx);
            assert_eq!(
                AppModels::global(cx).settings().read(cx).settings().format,
                "webp"
            );
            form.update(cx, |form, cx| form.set_format("jpeg", window, cx));
            window.click(SettingsTab::Output.id(), cx);
            window.render_frame(cx);
            assert_eq!(window.find(SettingsTab::Output.id()).checked(), Some(true));
            assert!(window.find(Section::Output.id()).visible());
            // A click keeps focus on the tab list, which takes arrow keys.
            assert_eq!(window.find("settings-tabs").focused(), Some(true));
            window.press("right", cx);
            window.render_frame(cx);
            assert_eq!(
                window.find(SettingsTab::Processing.id()).checked(),
                Some(true)
            );
            window.press("home", cx);
            window.render_frame(cx);
            assert_eq!(window.find(SettingsTab::Format.id()).checked(), Some(true));
            // The format group is a real Tab stop between the tabs and quality.
            window.press("tab", cx);
            window.render_frame(cx);
            assert_ne!(window.find("settings-tabs").focused(), Some(true));
            form.update(cx, |form, cx| form.focus_format(window, cx));
            window.render_frame(cx);
            window.press("tab", cx);
            window.render_frame(cx);
            assert_eq!(window.find("settings-quality").focused(), Some(true));
            window.press("shift-tab", cx);
            window.render_frame(cx);
            assert_eq!(window.find("workflow-format").focused(), Some(true));
        })
        .unwrap();
        // A batch that starts while the group has focus keeps that focus;
        // keys wait until the batch ends.
        cx.update(|cx| {
            AppModels::global(cx)
                .batch()
                .clone()
                .update(cx, |batch, cx| {
                    batch.begin(imgconvert_backend::progress::BatchId::new(31), Vec::new());
                    cx.notify();
                });
        });
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            assert_eq!(window.find("workflow-format").focused(), Some(true));
            window.press("right", cx);
            assert_eq!(
                AppModels::global(cx).settings().read(cx).settings().format,
                "jpeg",
                "keys are ignored while busy"
            );
        })
        .unwrap();
        cx.update(|cx| {
            AppModels::global(cx)
                .batch()
                .clone()
                .update(cx, |batch, cx| {
                    *batch = imgconvert_gpui_shared::BatchModel::default();
                    cx.notify();
                });
        });
    }
}

#[gpui_kit::test]
fn quality_floor_keyboard_steps_cross_off_and_respect_limits_and_busy(cx: &mut TestAppContext) {
    use imgconvert_gpui_workflow::{Section, SliderKind};
    let _locale = locale_guard();
    let (handle, workspace) = open_workspace_sized(cx, size(px(1000.), px(2400.)));
    let form = cx.update(|cx| {
        workspace
            .read(cx)
            .workflow()
            .read(cx)
            .settings_form()
            .clone()
    });
    cx.update_window(handle, |_, window, cx| {
        form.update(cx, |form, cx| {
            form.set_format("jpeg", window, cx);
            form.show_section(Section::FormatParameters, cx);
            form.apply_slider(SliderKind::QualityFloor, 0., cx);
            form.focus_slider(SliderKind::QualityFloor, window, cx);
        });
    })
    .unwrap();
    settle_animations(cx, handle);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find(SliderKind::QualityFloor.id()).visible());
        for (key, expected) in [
            ("right", 30),
            ("right", 31),
            ("left", 30),
            ("left", 0),
            ("pageup", 30),
            ("home", 0),
            ("end", 100),
            ("right", 100),
            ("left", 99),
            ("home", 0),
            ("left", 0),
        ] {
            window.press(key, cx);
            assert_eq!(
                AppModels::global(cx)
                    .settings()
                    .read(cx)
                    .settings()
                    .jpeg_quality_floor,
                expected,
                "{key}"
            );
        }
        AppModels::global(cx)
            .queue()
            .clone()
            .update(cx, |queue, cx| {
                queue.set_importing(true);
                cx.notify();
            });
        form.update(cx, |form, cx| {
            form.apply_slider(SliderKind::QualityFloor, 31., cx);
        });
        window.render_frame(cx);
        window.press("right", cx);
        assert_eq!(
            AppModels::global(cx)
                .settings()
                .read(cx)
                .settings()
                .jpeg_quality_floor,
            0
        );
        AppModels::global(cx)
            .queue()
            .clone()
            .update(cx, |queue, cx| {
                queue.set_importing(false);
                cx.notify();
            });
    })
    .unwrap();
}

#[gpui_kit::test]
fn glass_layout_keeps_actions_visible_and_appearance_preserves_settings(cx: &mut TestAppContext) {
    use imgconvert_backend::settings::Theme;

    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace_sized(cx, size(px(1_280.), px(800.)));
    for (width, height, theme, locale) in [(760., 480.), (1_000., 640.), (1_280., 800.)]
        .into_iter()
        .flat_map(|(width, height)| {
            // Every language at the minimum size; English and Chinese at
            // the larger ones.
            let locales: &'static [Locale] = if width < 800. {
                &Locale::ALL
            } else {
                &[Locale::English, Locale::SimplifiedChinese]
            };
            [Theme::Light, Theme::Dark]
                .into_iter()
                .flat_map(move |theme| {
                    locales
                        .iter()
                        .map(move |locale| (width, height, theme, *locale))
                })
        })
    {
        cx.update(|cx| {
            AppModels::global(cx)
                .settings()
                .clone()
                .update(cx, |settings, cx| {
                    settings.update(cx, |settings| {
                        settings.theme = theme;
                        settings.locale = locale.app_locale();
                        settings.format = if theme == Theme::Dark { "png" } else { "avif" }.into();
                    });
                });
            set_locale(locale);
        });
        cx.update_window(handle, |_, window, cx| {
            window.resize(size(px(width), px(height)));
            // The test platform resizes its bounds without the OS callback.
            window.bounds_changed(cx);
        })
        .unwrap();
        cx.run_until_parked();
        settle_animations(cx, handle);
        let before = cx.update(|cx| {
            let settings = AppModels::global(cx).settings().read(cx).settings();
            (settings.format.clone(), settings.quality, settings.theme)
        });
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            let queue_panel = window.find("workspace-queue-panel").bounds();
            let settings_panel = window.find("workspace-settings-panel").bounds();
            let queue = window.find("queue-drop-target").bounds();
            let footer = window.find("workflow-action-bar").bounds();
            assert!(
                queue.bottom() <= footer.top(),
                "the queue must end above the floating capsule: {queue:?} / {footer:?}"
            );
            assert!(
                footer.left() >= queue_panel.left()
                    && footer.right() <= queue_panel.right()
                    && footer.bottom() <= queue_panel.bottom(),
                "the capsule floats inside the queue panel: {footer:?} in {queue_panel:?}"
            );
            assert!(
                queue_panel.right() <= settings_panel.left(),
                "the settings panel trails the queue panel"
            );
            assert!(
                settings_panel.right() <= px(width) && settings_panel.bottom() <= px(height),
                "settings panel {settings_panel:?} at {width}x{height}"
            );
            for id in [
                "queue-add-files",
                "queue-add-folders",
                "queue-paste",
                "workflow-start",
                "workspace-appearance",
            ] {
                let action = window.find(id);
                assert!(action.visible(), "{id} at {width}x{height} in {locale:?}");
                let bounds = action.bounds();
                assert!(
                    bounds.left() >= px(0.) && bounds.right() <= px(width),
                    "{id}: {bounds:?}"
                );
                assert!(
                    bounds.top() >= px(0.) && bounds.bottom() <= px(height),
                    "{id}: {bounds:?}"
                );
                if id.starts_with("queue-") {
                    assert!(
                        bounds.top() >= queue.top() && bounds.bottom() <= queue.bottom(),
                        "{id} must stay inside the queue, clear of the capsule: {bounds:?}"
                    );
                }
            }
            window.click("workspace-appearance", cx);
        })
        .unwrap();
        settle_animations(cx, handle);
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            let panel = window.find("appearance-panel");
            assert!(panel.visible(), "the popover opens at {width}x{height}");
            let bounds = panel.bounds();
            assert!(
                bounds.left() >= px(0.)
                    && bounds.right() <= px(width)
                    && bounds.bottom() <= px(height),
                "the popover stays in the window: {bounds:?}"
            );
            window.press("escape", cx);
        })
        .unwrap();
        settle_animations(cx, handle);
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            assert!(
                window.try_find("appearance-panel").is_none(),
                "Escape dismisses the popover"
            );
        })
        .unwrap();
        cx.update(|cx| {
            let settings = AppModels::global(cx).settings().read(cx).settings();
            assert_eq!(
                (settings.format.clone(), settings.quality, settings.theme),
                before
            );
            assert!(AppModels::global(cx).queue().read(cx).is_empty());
            assert!(!AppModels::global(cx).batch().read(cx).is_active());
        });
    }
}

#[gpui_kit::test]
fn appearance_command_preserves_a_nonempty_running_batch(cx: &mut TestAppContext) {
    use imgconvert_backend::progress::BatchId;
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!("imgconvert-cards-busy-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let source = dir.join("source.png");
    std::fs::write(&source, one_by_one_png()).unwrap();
    let (batch_before, settings_before) = cx.update(|cx| {
        let models = AppModels::global(cx).clone();
        models.queue().update(cx, |queue, cx| {
            queue.add_files(vec![imgconvert_backend::import::ImportScanFile {
                path: source.to_string_lossy().into_owned(),
                key: "card-source".into(),
                relative_dir: None,
                metadata: None,
            }]);
            cx.notify();
        });
        models.batch().update(cx, |batch, cx| {
            batch.begin(BatchId::new(919), vec!["card-source".into()]);
            cx.notify();
        });
        let settings = models.settings().read(cx).settings();
        (
            models.batch().read(cx).clone(),
            (settings.format.clone(), settings.quality, settings.theme),
        )
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("workflow-cancel").visible());
        window.click("workspace-appearance", cx);
    })
    .unwrap();
    settle_animations(cx, handle);
    cx.update(|cx| {
        let models = AppModels::global(cx);
        assert_eq!(models.batch().read(cx), &batch_before);
        let queue = models.queue().read(cx);
        assert_eq!(queue.len(), 1);
        assert_eq!(queue.item_at(0).unwrap().key.as_ref(), "card-source");
        assert_eq!(queue.item_at(0).unwrap().status, ItemStatus::Pending);
        let settings = models.settings().read(cx).settings();
        assert_eq!(
            (settings.format.clone(), settings.quality, settings.theme),
            settings_before
        );
    });
    cx.run_until_parked();
    assert_eq!(std::fs::read(&source).unwrap(), one_by_one_png());
    std::fs::remove_dir_all(dir).unwrap();
}

/// Semantic roles are necessary: a test-only label alone is not a native AX node.
#[gpui_kit::test]
fn queue_content_exposes_names_metadata_and_every_result_state(cx: &mut TestAppContext) {
    use gpui_kit::{Role, SharedString};
    use imgconvert_backend::command_error::CommandError;
    use imgconvert_backend::convert::{
        BatchProgressEvent, BatchProgressStage, ConvertResult, ConvertWarning,
    };
    use imgconvert_backend::import::{ImportAnimation, ImportImageMetadata, ImportScanFile};
    use imgconvert_gpui_shared::i18n::{tr, tr_with};

    let _locale = locale_guard();
    let (handle, _) = open_workspace(cx);
    let keys = [
        SharedString::from("readable-first"),
        SharedString::from("readable-second"),
    ];
    cx.update(|cx| {
        AppModels::global(cx)
            .queue()
            .clone()
            .update(cx, |queue, cx| {
                queue.add_files(
                    keys.iter()
                        .enumerate()
                        .map(|(index, key)| ImportScanFile {
                            key: key.to_string(),
                            path: format!("/no-real-data/photo-{index}.png"),
                            relative_dir: None,
                            metadata: Some(ImportImageMetadata {
                                animation: if index == 0 {
                                    ImportAnimation::Animated
                                } else {
                                    ImportAnimation::Unknown
                                },
                                format: "png".into(),
                                width: 2,
                                height: 3,
                                dpi_x: None,
                                dpi_y: None,
                                page_count: None,
                            }),
                        })
                        .collect(),
                );
                cx.notify();
            });
    });
    let failure =
        CommandError::file_not_found("/no-real-data/photo-0.png", "PRIVATE backend detail");
    let states = [
        (None, "status.pending", None),
        (
            Some(BatchProgressEvent::FileProgress {
                index: 0,
                percent: 42.,
                stage: BatchProgressStage::ReadingAndConverting,
            }),
            "status.running",
            Some("42%"),
        ),
        (
            Some(BatchProgressEvent::FileFinished {
                index: 0,
                result: ConvertResult {
                    input: "fixture".into(),
                    output: "fixture-output".into(),
                    in_size: 2048,
                    out_size: 1024,
                    environment_comparable: true,
                    warning: None,
                    warnings: vec![],
                    output_count: 1,
                    skipped_output_count: 0,
                },
            }),
            "status.done",
            Some("2.0 KB → 1.0 KB"),
        ),
        (
            Some(BatchProgressEvent::FileFinished {
                index: 0,
                result: ConvertResult {
                    input: "fixture".into(),
                    output: "fixture-output".into(),
                    in_size: 2048,
                    out_size: 1024,
                    environment_comparable: true,
                    warning: None,
                    warnings: vec![
                        ConvertWarning::BitDepthReduced { from: 16, to: 8 },
                        ConvertWarning::AlphaFlattened,
                    ],
                    output_count: 1,
                    skipped_output_count: 0,
                },
            }),
            "status.done",
            None,
        ),
        (
            Some(BatchProgressEvent::FileSkipped {
                index: 0,
                input: "fixture".into(),
                error: failure.clone(),
            }),
            "status.skipped",
            None,
        ),
        (
            Some(BatchProgressEvent::FileError {
                index: 0,
                input: "fixture".into(),
                error: failure,
            }),
            "status.error",
            None,
        ),
    ];
    for locale in [Locale::English, Locale::SimplifiedChinese] {
        cx.update(|cx| {
            set_locale(locale);
            cx.refresh_windows();
        });
        for (event, state_key, detail) in &states {
            cx.update(|cx| {
                AppModels::global(cx)
                    .queue()
                    .clone()
                    .update(cx, |queue, cx| {
                        queue.reset_statuses(&keys);
                        if let Some(event) = event {
                            queue.apply_batch_event(event, &keys);
                        }
                        cx.notify();
                    });
            });
            cx.update_window(handle, |_, window, cx| {
                window.render_frame(cx);
                assert_eq!(window.find("queue-title").role(), Some(Role::Heading));
                assert_eq!(
                    window.find("queue-count").value(),
                    Some(tr_with("queue.item_count", &[("count", &2)]).as_ref())
                );
                for (index, key) in keys.iter().enumerate() {
                    let name = format!("photo-{index}.png");
                    assert_eq!(window.find(key.clone()).role(), Some(Role::Group));
                    let label = window.find(SharedString::from(format!("name:{key}")));
                    assert_eq!(label.role(), Some(Role::Label));
                    assert_eq!(label.value(), Some(name.as_str()));
                    assert_eq!(label.label(), None);
                    let metadata = window.find(SharedString::from(format!("meta:{key}")));
                    assert_eq!(metadata.role(), Some(Role::Label));
                    assert_eq!(metadata.label(), None);
                    assert!(metadata.value().unwrap().contains("PNG"));
                    let animation = if index == 0 {
                        "queue.animated"
                    } else {
                        "queue.animation_unknown"
                    };
                    assert!(
                        metadata.value().unwrap().contains(tr(animation).as_ref()),
                        "{metadata:?}"
                    );
                    assert_eq!(
                        window
                            .find(SharedString::from(format!("compare:{key}")))
                            .label(),
                        Some(tr_with("queue.compare_item", &[("name", &name)]).as_ref())
                    );
                }
                let state = window.find("status:readable-first");
                assert_eq!(
                    state.role(),
                    Some(if *state_key == "status.running" {
                        Role::Group
                    } else {
                        Role::Label
                    })
                );
                let message = if *state_key == "status.running" {
                    assert_eq!(state.value(), None);
                    state.label().unwrap()
                } else {
                    assert_eq!(state.label(), None, "avoid duplicate VoiceOver speech");
                    state.value().unwrap()
                };
                assert!(message.starts_with(tr(state_key).as_ref()), "{message}");
                assert!(!message.contains("PRIVATE"));
                if let Some(detail) = detail {
                    assert!(message.contains(detail), "{message}");
                }
                if *state_key == "status.done" {
                    assert_eq!(
                        window.find("impact:readable-first").label(),
                        Some(tr_with("queue.impact_item", &[("name", &"photo-0.png")]).as_ref())
                    );
                    if let Some(BatchProgressEvent::FileFinished { result, .. }) = event
                        && !result.warnings.is_empty()
                    {
                        assert!(
                            message.contains(if locale == Locale::English {
                                "16-bit to 8-bit"
                            } else {
                                "16 位降至 8 位"
                            }),
                            "{message}"
                        );
                        assert!(
                            message.contains(tr("warning.alpha_flattened").as_ref()),
                            "{message}"
                        );
                    }
                }
                assert_eq!(
                    window.find("status:readable-second").value(),
                    Some(tr("status.pending").as_ref())
                );
            })
            .unwrap();
        }
    }
}

/// This batch's finished sizes, whether a job failed, the expected saving.
type SavingCase<'a> = (&'a [(u64, u64)], bool, Option<u64>);

/// The finished capsule names this batch's net saving from its own rows'
/// measured sizes: rows kept from an earlier batch do not count, zero
/// counts are left out, and nothing is said about a saving when the outputs
/// grew.
#[gpui_kit::test]
fn finished_batch_summary_names_the_net_saving(cx: &mut TestAppContext) {
    use gpui_kit::SharedString;
    use imgconvert_backend::command_error::CommandError;
    use imgconvert_backend::convert::{BatchProgressEvent, BatchSummary, ConvertResult};
    use imgconvert_backend::import::{ImportImageMetadata, ImportScanFile};
    use imgconvert_backend::progress::BatchId;
    use imgconvert_gpui_shared::images::format_bytes;

    let _locale = locale_guard();
    let (handle, _) = open_workspace(cx);
    let finished = |index: usize, in_size: u64, out_size: u64| BatchProgressEvent::FileFinished {
        index,
        result: ConvertResult {
            input: "fixture".into(),
            output: "fixture-output".into(),
            in_size,
            out_size,
            environment_comparable: true,
            warning: None,
            warnings: vec![],
            output_count: 1,
            skipped_output_count: 0,
        },
    };
    let scan = |key: &str| ImportScanFile {
        key: key.to_string(),
        path: format!("/no-real-data/{key}.png"),
        relative_dir: None,
        metadata: Some(ImportImageMetadata {
            animation: imgconvert_backend::import::ImportAnimation::Static,
            format: "png".into(),
            width: 2,
            height: 2,
            dpi_x: None,
            dpi_y: None,
            page_count: None,
        }),
    };
    let cases: [SavingCase; 3] = [
        (&[(2048, 1024), (1000, 1500)], false, Some(524)),
        (&[(100, 200), (300, 300)], false, None),
        (&[(1000, 1100)], true, None),
    ];
    for (sizes, with_failure, expect_saving) in cases {
        let mut jobs: Vec<SharedString> = (0..sizes.len())
            .map(|index| SharedString::from(format!("saving-{index}")))
            .collect();
        if with_failure {
            jobs.push("saving-failed".into());
        }
        let earlier: Vec<SharedString> = vec!["earlier".into()];
        cx.update(|cx| {
            let models = AppModels::global(cx).clone();
            models.queue().update(cx, |queue, cx| {
                queue.clear();
                queue.add_files(earlier.iter().chain(&jobs).map(|key| scan(key)).collect());
                // A row finished by an earlier batch with a large saving.
                queue.apply_batch_event(&finished(0, 10_000_000, 1), &earlier);
                for (index, (in_size, out_size)) in sizes.iter().enumerate() {
                    queue.apply_batch_event(&finished(index, *in_size, *out_size), &jobs);
                }
                if with_failure {
                    queue.apply_batch_event(
                        &BatchProgressEvent::FileError {
                            index: jobs.len() - 1,
                            input: "fixture".into(),
                            error: CommandError::file_not_found("/no-real-data/x.png", "detail"),
                        },
                        &jobs,
                    );
                }
                cx.notify();
            });
            models.batch().update(cx, |batch, cx| {
                batch.begin(BatchId::new(77), jobs.clone());
                batch.finish_without_summary(Some(BatchSummary {
                    total: jobs.len(),
                    completed: sizes.len(),
                    skipped: 0,
                    failed: usize::from(with_failure),
                    cancelled: false,
                }));
                cx.notify();
            });
        });
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            let status = window.find("workflow-status").value().unwrap().to_owned();
            assert!(
                status.starts_with(&format!("{} done", sizes.len())),
                "{status}"
            );
            assert!(
                !status.contains("skipped"),
                "zero counts are left out: {status}"
            );
            assert_eq!(status.contains("1 failed"), with_failure, "{status}");
            match expect_saving {
                Some(bytes) => assert!(
                    status.ends_with(&format!("saved {}", format_bytes(bytes))),
                    "{status}"
                ),
                None => assert!(!status.contains("saved"), "{status}"),
            }
        })
        .unwrap();
    }
}

/// A finished batch stops describing the queue once the queue is empty:
/// removing its last file or clearing the queue returns the capsule to
/// readiness, without the old summary, progress bar or scenario command.
#[gpui_kit::test]
fn ended_batch_leaves_the_capsule_once_its_files_leave_the_queue(cx: &mut TestAppContext) {
    use gpui_kit::SharedString;
    use imgconvert_backend::convert::{BatchProgressEvent, BatchSummary, ConvertResult};
    use imgconvert_backend::import::{ImportImageMetadata, ImportScanFile};
    use imgconvert_backend::progress::BatchId;
    use imgconvert_gpui_shared::BatchPhase;

    let _locale = locale_guard();
    let (handle, _) = open_workspace(cx);
    let scan = |key: &str| ImportScanFile {
        key: key.to_string(),
        path: format!("/no-real-data/{key}.png"),
        relative_dir: None,
        metadata: Some(ImportImageMetadata {
            animation: imgconvert_backend::import::ImportAnimation::Static,
            format: "png".into(),
            width: 2,
            height: 2,
            dpi_x: None,
            dpi_y: None,
            page_count: None,
        }),
    };
    let jobs: Vec<SharedString> = vec!["ran-0".into(), "ran-1".into()];
    let run = |cx: &mut TestAppContext| {
        cx.update(|cx| {
            let models = AppModels::global(cx).clone();
            models.queue().update(cx, |queue, cx| {
                queue.clear();
                queue.add_files(jobs.iter().map(|key| scan(key)).collect());
                for index in 0..jobs.len() {
                    queue.apply_batch_event(
                        &BatchProgressEvent::FileFinished {
                            index,
                            result: ConvertResult {
                                input: "fixture".into(),
                                output: "fixture-output".into(),
                                in_size: 2048,
                                out_size: 1024,
                                environment_comparable: true,
                                warning: None,
                                warnings: vec![],
                                output_count: 1,
                                skipped_output_count: 0,
                            },
                        },
                        &jobs,
                    );
                }
                cx.notify();
            });
            models.batch().update(cx, |batch, cx| {
                batch.begin(BatchId::new(78), jobs.clone());
                batch.finish_without_summary(Some(BatchSummary {
                    total: jobs.len(),
                    completed: jobs.len(),
                    skipped: 0,
                    failed: 0,
                    cancelled: false,
                }));
                cx.notify();
            });
        });
    };
    let capsule = |cx: &mut TestAppContext| {
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            (
                window.find("workflow-status").value().unwrap().to_owned(),
                window.a11y_node_for_test("workflow-progress").is_some(),
                window.try_find("workflow-impact").is_some(),
            )
        })
        .unwrap()
    };

    cx.update_window(handle, |_, window, _| window.simulate_a11y_activation())
        .unwrap();
    run(cx);
    let (status, progress, impact) = capsule(cx);
    assert!(status.starts_with("2 done"), "{status}");
    assert!(progress, "the finished batch shows its progress");
    assert!(impact, "the finished batch offers its scenario");

    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().clone();
        queue.update(cx, |queue, cx| {
            queue.remove(&jobs[0]);
            cx.notify();
        });
    });
    let (status, ..) = capsule(cx);
    assert!(
        status.starts_with("2 done"),
        "one of its files remains: {status}"
    );
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().clone();
        queue.update(cx, |queue, cx| {
            queue.remove(&jobs[1]);
            cx.notify();
        });
    });
    assert_eq!(
        capsule(cx),
        ("Add files to begin".to_owned(), false, false),
        "the last file of the run was removed"
    );

    run(cx);
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("queue-clear", cx);
    })
    .unwrap();
    assert_eq!(
        capsule(cx),
        ("Add files to begin".to_owned(), false, false),
        "clearing the queue clears the run's summary"
    );
    cx.update(|cx| {
        assert_eq!(
            *AppModels::global(cx).batch().read(cx).phase(),
            BatchPhase::Idle,
            "clearing forgets the ended batch"
        );
    });
}

/// A long failure reason truncates inside the row's result lane at the
/// minimum window size and an enlarged base font; it never runs into the
/// command lane.
#[gpui_kit::test]
fn long_failure_reasons_stay_clear_of_the_row_commands(cx: &mut TestAppContext) {
    use gpui_kit::SharedString;
    use imgconvert_backend::command_error::CommandError;
    use imgconvert_backend::convert::BatchProgressEvent;
    use imgconvert_backend::import::ImportScanFile;

    let _locale = locale_guard();
    let (handle, _) = open_workspace_sized(cx, size(px(760.), px(480.)));
    let jobs: Vec<SharedString> = vec!["long-reason".into()];
    cx.update(|cx| {
        AppModels::global(cx)
            .queue()
            .clone()
            .update(cx, |queue, cx| {
                queue.add_files(vec![ImportScanFile {
                    key: "long-reason".into(),
                    path: "/no-real-data/a-photo-with-a-rather-long-name.png".into(),
                    relative_dir: None,
                    metadata: None,
                }]);
                queue.apply_batch_event(
                    &BatchProgressEvent::FileError {
                        index: 0,
                        input: "fixture".into(),
                        error: CommandError::file_not_found(
                            "/no-real-data/a/very/long/path/that/keeps/going/and/going/photo.png",
                            "detail",
                        ),
                    },
                    &jobs,
                );
                cx.notify();
            });
        let font = gpui_kit::component::Theme::global(cx).font_size;
        gpui_kit::component::Theme::update(cx, |theme| theme.font_size = font * 1.15);
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        let row = window.find("long-reason").bounds();
        let status = window.find("status:long-reason").bounds();
        let compare = window.find("compare:long-reason").bounds();
        assert!(
            status.right() <= compare.left(),
            "the lane {status:?} must end before the commands {compare:?}"
        );
        assert!(status.left() >= row.left() && compare.right() <= row.right());
    })
    .unwrap();
}

/// A screen reader's press on a setting scrolled under the tab bar must
/// reach that setting, not the "Privacy" tab drawn where it used to be
/// (seen with VoiceOver on macOS before the framework fix).
#[gpui_kit::test]
fn a11y_press_on_a_setting_scrolled_under_the_tabs_reaches_the_setting(cx: &mut TestAppContext) {
    use imgconvert_gpui_workflow::SettingsTab;

    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let form = cx.update(|cx| {
        workspace
            .read(cx)
            .workflow()
            .read(cx)
            .settings_form()
            .clone()
    });
    cx.update_window(handle, |_, window, cx| {
        window.simulate_a11y_activation();
        window.render_frame(cx);
        let tabs = window.find("settings-tabs").bounds();
        let switch = window.find("switch-lossless").bounds();
        // Scroll the settings so the switch's middle sits on the tab bar.
        let lift = switch.center().y - tabs.center().y;
        window.scroll(
            "workflow-scroll",
            gpui_kit::ScrollDelta::Pixels(point(px(0.), -lift)),
            cx,
        );
        window.render_frame(cx);
        assert!(
            tabs.contains(&window.find("switch-lossless").bounds().center()),
            "precondition: the switch is under the tab bar"
        );
        assert!(window.simulate_a11y_action(
            "switch-lossless",
            gpui_kit::AccessibleAction::Click,
            cx
        ));
        assert_eq!(form.read(cx).active_tab(), SettingsTab::Format);
        // One frame applies the scroll, the next clicks the switch.
        for _ in 0..2 {
            window.simulate_next_frame(cx);
            window.render_frame(cx);
        }
        assert_eq!(form.read(cx).active_tab(), SettingsTab::Format);
        let scroll = window.find("workflow-scroll").bounds();
        let switch = window.find("switch-lossless").bounds();
        assert!(
            switch.top() >= scroll.top() && switch.bottom() <= scroll.bottom(),
            "the switch {switch:?} is scrolled into {scroll:?}"
        );
    })
    .unwrap();
    cx.update(|cx| {
        assert!(
            AppModels::global(cx)
                .settings()
                .read(cx)
                .settings()
                .lossless,
            "the press toggled the setting"
        );
    });
}

/// A screen reader's press on the header's Appearance command opens its
/// popover, as a pointer click does.
#[gpui_kit::test]
fn a11y_press_opens_the_appearance_popover(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    cx.update_window(handle, |_, window, cx| {
        window.simulate_a11y_activation();
        window.render_frame(cx);
        assert!(window.simulate_a11y_action(
            imgconvert_gpui::appearance::TRIGGER_ID,
            gpui_kit::AccessibleAction::Click,
            cx
        ));
        window.render_frame(cx);
        assert!(
            window.try_find("appearance-panel").is_some(),
            "the press opened the popover"
        );
    })
    .unwrap();
}

/// What assistive technology would be told this frame: the one-frame
/// announcement, if any, and the status line's value and live setting.
fn announcements(
    window: &mut gpui_kit::Window,
    cx: &mut gpui_kit::App,
) -> (
    Option<(String, gpui_kit::accesskit::Live)>,
    Option<String>,
    Option<gpui_kit::accesskit::Live>,
) {
    window.render_frame(cx);
    let announcement = window
        .a11y_node_for_test("workflow-announcement")
        .map(|node| {
            let live = node.live().expect("an announcement is a live region");
            let value = node.value().unwrap_or_default().to_owned();
            // Windows and Linux adapters announce a live region by its name.
            assert_eq!(node.label(), Some(value.as_str()));
            (value, live)
        });
    let status = window
        .a11y_node_for_test("workflow-status")
        .expect("the status line is in the accessibility tree");
    (
        announcement,
        status.value().map(str::to_owned),
        status.live(),
    )
}

/// Lets the frame after an announcement run, which takes it down again.
fn next_frame(window: &mut gpui_kit::Window, cx: &mut gpui_kit::App) {
    window.simulate_next_frame(cx);
    window.render_frame(cx);
}

/// The status line shows a running batch over a notice, a newer notice over
/// an ended batch's summary, and drops a notice made during the batch once
/// the batch ends.
#[gpui_kit::test]
fn status_line_orders_batch_progress_notices_and_summaries(cx: &mut TestAppContext) {
    use imgconvert_backend::progress::BatchId;

    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let batch = cx.update(|cx| AppModels::global(cx).batch().clone());
    let status = |window: &mut gpui_kit::Window, cx: &mut gpui_kit::App| {
        window.render_frame(cx);
        window.find("workflow-status").value().map(str::to_owned)
    };
    cx.update(|cx| {
        batch.update(cx, |batch, cx| {
            batch.begin(BatchId::new(61), vec!["a".into()]);
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        // With nothing queued, Start leaves a notice; the running batch
        // still owns the status line.
        workspace
            .read(cx)
            .workflow()
            .clone()
            .update(cx, |panel, cx| panel.start(window, cx));
        assert_eq!(status(window, cx).as_deref(), Some("0 of 1 done"));
    })
    .unwrap();
    cx.update(|cx| {
        batch.update(cx, |batch, cx| {
            batch.fail("boom".into());
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        assert_eq!(
            status(window, cx).as_deref(),
            Some("The batch conversion could not be completed."),
            "the notice made during the batch ended with it"
        );
        workspace
            .read(cx)
            .workflow()
            .clone()
            .update(cx, |panel, cx| panel.start(window, cx));
        assert_eq!(
            status(window, cx).as_deref(),
            Some("Add images to the queue first"),
            "a newer notice shows over the ended batch"
        );
    })
    .unwrap();
}

/// A batch's start and end are announced once each, without moving to the
/// status line; progress and later queue edits are not. The status line
/// itself always reads what it shows.
#[gpui_kit::test]
fn batch_milestones_are_announced_once(cx: &mut TestAppContext) {
    use gpui_kit::accesskit::Live;
    use imgconvert_backend::convert::BatchSummary;
    use imgconvert_backend::progress::BatchId;

    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    let (batch, queue) = cx.update(|cx| {
        let models = AppModels::global(cx);
        (models.batch().clone(), models.queue().clone())
    });
    let jobs: Vec<gpui_kit::SharedString> = vec!["a".into(), "b".into()];
    let summary = BatchSummary {
        total: 2,
        completed: 2,
        skipped: 0,
        failed: 0,
        cancelled: false,
    };
    cx.update_window(handle, |_, window, cx| {
        window.simulate_a11y_activation();
        let (announcement, status, live) = announcements(window, cx);
        assert_eq!(announcement, None, "what is already the case is not news");
        assert_eq!(status.as_deref(), Some("Add files to begin"));
        assert_eq!(live, None, "the status line itself is never live");
    })
    .unwrap();

    cx.update(|cx| {
        // The batch's files are listed, as they are when a run starts.
        queue.update(cx, |queue, cx| {
            queue.add_files(
                jobs.iter()
                    .map(|key| imgconvert_backend::import::ImportScanFile {
                        key: key.to_string(),
                        path: format!("/no-real-data/{key}.png"),
                        relative_dir: None,
                        metadata: None,
                    })
                    .collect(),
            );
            cx.notify();
        });
        batch.update(cx, |batch, cx| {
            batch.begin(BatchId::new(41), jobs.clone());
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        let (announcement, status, live) = announcements(window, cx);
        assert_eq!(
            announcement,
            Some(("Converting a batch of 2".to_owned(), Live::Polite))
        );
        assert_eq!(
            status.as_deref(),
            Some("0 of 2 done"),
            "it reads what it shows"
        );
        assert_eq!(live, None);
        next_frame(window, cx);
        assert_eq!(announcements(window, cx).0, None, "announced once");
    })
    .unwrap();

    // More renders while it runs announce nothing new.
    cx.update(|cx| batch.update(cx, |_, cx| cx.notify()));
    cx.update_window(handle, |_, window, cx| {
        assert_eq!(announcements(window, cx).0, None);
    })
    .unwrap();

    cx.update(|cx| {
        batch.update(cx, |batch, cx| {
            batch.finish_without_summary(Some(summary.clone()));
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        let (announcement, status, _) = announcements(window, cx);
        let (text, live) = announcement.expect("the finish is announced");
        assert_eq!(live, Live::Polite);
        assert_eq!(Some(text.clone()), status, "with the summary it shows");
        assert!(text.starts_with("2 done"), "{text}");
        next_frame(window, cx);
        assert_eq!(announcements(window, cx).0, None);
    })
    .unwrap();

    // Editing the queue afterwards can change the summary; it is not news.
    cx.update(|cx| queue.update(cx, |_, cx| cx.notify()));
    cx.update_window(handle, |_, window, cx| {
        let (announcement, status, _) = announcements(window, cx);
        assert_eq!(announcement, None);
        assert!(
            status.as_deref().is_some_and(|s| s.starts_with("2 done")),
            "the listed batch keeps its summary: {status:?}"
        );
    })
    .unwrap();

    // The next batch with the same outcome is announced again; begun and
    // finished between two renders, it still says that it started.
    cx.update(|cx| {
        batch.update(cx, |batch, cx| {
            batch.begin(BatchId::new(42), jobs.clone());
            batch.finish_without_summary(Some(summary.clone()));
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        let (announcement, _, _) = announcements(window, cx);
        let (text, _) = announcement.expect("a new batch's finish is news");
        assert!(
            text.starts_with("Converting a batch of 2 2 done"),
            "its start, then the same outcome: {text}"
        );
        next_frame(window, cx);
    })
    .unwrap();

    // Cancelling is announced once, then the cancelled outcome once.
    cx.update(|cx| {
        batch.update(cx, |batch, cx| {
            batch.begin(BatchId::new(43), jobs.clone());
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        assert!(announcements(window, cx).0.is_some());
        next_frame(window, cx);
    })
    .unwrap();
    cx.update(|cx| {
        batch.update(cx, |batch, cx| {
            batch.request_cancel();
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        let (announcement, _, _) = announcements(window, cx);
        assert_eq!(announcement, Some(("Cancelling…".to_owned(), Live::Polite)));
        next_frame(window, cx);
        assert_eq!(announcements(window, cx).0, None);
    })
    .unwrap();
    cx.update(|cx| {
        batch.update(cx, |batch, cx| {
            batch.finish_without_summary(Some(BatchSummary {
                completed: 1,
                cancelled: true,
                ..summary.clone()
            }));
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        let (announcement, status, _) = announcements(window, cx);
        let (text, _) = announcement.expect("the cancelled outcome is announced");
        assert_eq!(Some(text.clone()), status);
        assert!(text.starts_with("Cancelled after 1 of 2"), "{text}");
        next_frame(window, cx);
        assert_eq!(announcements(window, cx).0, None);
    })
    .unwrap();
}

/// A settings write failing is announced at once, and an error already
/// standing does not silence a batch failing after it.
#[gpui_kit::test]
fn settings_and_batch_failures_are_both_announced(cx: &mut TestAppContext) {
    use gpui_kit::accesskit::Live;
    use imgconvert_backend::progress::BatchId;

    let _locale = locale_guard();
    let dir = std::env::temp_dir().join(format!(
        "imgconvert-gpui-announce-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    cx.update(|cx| {
        let path = dir.join("settings.json");
        services::init_with_settings(cx, move || SettingsModel::from_disk(path, AppLocale::EnUs));
    });
    let (handle, _workspace) = open_workspace(cx);
    let (batch, settings) = cx.update(|cx| {
        let models = AppModels::global(cx);
        (models.batch().clone(), models.settings().clone())
    });
    cx.update_window(handle, |_, window, cx| {
        window.simulate_a11y_activation();
        assert_eq!(announcements(window, cx).0, None);
    })
    .unwrap();

    // A folder where the record belongs makes the next write fail, on every
    // platform and whoever runs the test.
    let blocker = dir.join("settings.json");
    std::fs::create_dir_all(&blocker).unwrap();
    let write = cx.update(|cx| {
        settings.update(cx, |model, cx| {
            model.update(cx, |s| s.reduce_motion = !s.reduce_motion);
            model.flush(cx)
        })
    });
    assert!(write.is_err(), "the write must fail");
    cx.update_window(handle, |_, window, cx| {
        let (announcement, status, _) = announcements(window, cx);
        let (text, live) = announcement.expect("the failed write is announced");
        assert_eq!(live, Live::Assertive);
        assert_eq!(Some(text), status);
        next_frame(window, cx);
        assert_eq!(announcements(window, cx).0, None);
    })
    .unwrap();

    // With that error still standing, a batch failing is still announced.
    cx.update(|cx| {
        batch.update(cx, |batch, cx| {
            batch.begin(BatchId::new(43), vec!["a".into()]);
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        let (announcement, _, _) = announcements(window, cx);
        assert!(announcement.is_some(), "the start is announced");
        next_frame(window, cx);
    })
    .unwrap();
    cx.update(|cx| {
        batch.update(cx, |batch, cx| {
            batch.fail("disk full".into());
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        let (announcement, _, _) = announcements(window, cx);
        let (text, live) = announcement.expect("the failure is announced");
        assert_eq!(live, Live::Assertive);
        assert_eq!(text, "The batch conversion could not be completed.");
        next_frame(window, cx);
    })
    .unwrap();

    // The error clearing on a successful write is not announced.
    std::fs::remove_dir_all(&blocker).unwrap();
    let write = cx.update(|cx| {
        settings.update(cx, |model, cx| {
            model.update(cx, |s| s.reduce_motion = !s.reduce_motion);
            model.flush(cx)
        })
    });
    assert!(write.is_ok());
    cx.update_window(handle, |_, window, cx| {
        assert_eq!(announcements(window, cx).0, None);
    })
    .unwrap();
    let _ = std::fs::remove_dir_all(&dir);
}

/// Each dialog has one way out besides Escape: its own footer button, named
/// in the interface language. Kit's corner button is not shown; its
/// accessible name is "Close" in every language.
#[gpui_kit::test]
fn dialogs_close_only_through_their_localized_button(cx: &mut TestAppContext) {
    use gpui_kit::component::WindowExt as _;

    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    for (trigger, close) in [
        ("privacy-open", "legal-close"),
        ("licenses-open", "legal-close"),
        ("plugin-diagnostics", "diagnostics-close"),
    ] {
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            window.click(trigger, cx);
        })
        .unwrap();
        cx.run_until_parked();
        // The footer moves while the dialog animates in; click it at rest.
        settle_dialog_motion(cx, handle);
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            assert!(window.has_active_dialog(cx), "{trigger} opens a dialog");
            assert!(window.find(close).visible(), "{trigger}: {close} is shown");
            assert!(
                window.try_find("close").is_none(),
                "{trigger}: no corner close button"
            );
            window.click(close, cx);
            window.render_frame(cx);
            assert!(!window.has_active_dialog(cx), "{close} closes it");
        })
        .unwrap();
        // Escape still closes it too.
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            window.click(trigger, cx);
        })
        .unwrap();
        cx.run_until_parked();
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            assert!(window.has_active_dialog(cx));
            window.press("escape", cx);
            window.render_frame(cx);
            assert!(!window.has_active_dialog(cx), "Escape closes {trigger}");
        })
        .unwrap();
    }
}

/// An opened dialog is announced by its title: Kit's modal host has the
/// dialog role but no name, so VoiceOver said only "window".
#[gpui_kit::test]
fn dialogs_are_named_after_their_titles_for_assistive_technology(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, workspace) = open_workspace(cx);
    let mut dialogs = vec![
        ("plugin-diagnostics", "Plugin diagnostics"),
        ("privacy-open", "Privacy and support"),
        ("licenses-open", "About and licenses"),
    ];
    if imgconvert_gpui_app_settings::is_visible() {
        dialogs.push(("updates-open", "Updates"));
    }
    for (trigger, title) in dialogs {
        cx.update_window(handle, |_, window, cx| {
            window.simulate_a11y_activation();
            window.render_frame(cx);
            window.click(trigger, cx);
            window.render_frame(cx);
            assert!(window.has_active_dialog(cx), "{trigger}");
            let hosts = window.a11y_nodes_with_role_for_test(gpui_kit::Role::Dialog);
            assert_eq!(hosts.len(), 1, "{trigger}: one modal host");
            assert_eq!(hosts[0].label(), Some(title), "{trigger}");
            window.close_dialog(cx);
            window.render_frame(cx);
        })
        .unwrap();
    }

    // An alert dialog (delete a saved preset) is named the same way.
    let form = cx.update(|cx| {
        workspace
            .read(cx)
            .workflow()
            .read(cx)
            .settings_form()
            .clone()
    });
    let id = cx.update(|cx| form.update(cx, |form, cx| form.save_preset("Mine", cx).unwrap()));
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click(format!("preset-delete:{id}"), cx);
        window.render_frame(cx);
        assert!(window.has_active_dialog(cx));
        let alerts = window.a11y_nodes_with_role_for_test(gpui_kit::Role::AlertDialog);
        assert_eq!(alerts.len(), 1, "one alert host");
        assert_eq!(alerts[0].label(), Some("Delete “Mine”?"));
        window.close_dialog(cx);
    })
    .unwrap();
}

/// A disabled command is announced as disabled, not only drawn that way:
/// Kit's `disabled` alone cannot tell AccessKit.
#[gpui_kit::test]
fn disabled_commands_are_disabled_for_assistive_technology(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (handle, _workspace) = open_workspace(cx);
    cx.update_window(handle, |_, window, cx| {
        window.simulate_a11y_activation();
        window.render_frame(cx);
        let start = window
            .a11y_node_for_test("workflow-start")
            .expect("Start is in the accessibility tree");
        assert!(start.is_disabled(), "nothing to convert yet");
        assert!(
            !start.supports_action(gpui_kit::AccessibleAction::Click),
            "and it cannot be pressed"
        );
        assert!(
            !start.supports_action(gpui_kit::AccessibleAction::Focus),
            "or focused"
        );
        let add = window.a11y_node_for_test("queue-add-files").unwrap();
        assert!(!add.is_disabled(), "adding files is available");
    })
    .unwrap();
    cx.update(|cx| {
        let queue = AppModels::global(cx).queue().clone();
        queue.update(cx, |queue, cx| {
            queue.add_files(vec![imgconvert_backend::import::ImportScanFile {
                path: "/no-real-data/one.png".into(),
                key: "one".into(),
                relative_dir: None,
                metadata: None,
            }]);
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        let start = window.a11y_node_for_test("workflow-start").unwrap();
        assert!(!start.is_disabled(), "a pending file can be converted");
        let card = window.a11y_node_for_test("format-card:png").unwrap();
        assert_eq!(card.role(), gpui_kit::Role::RadioButton);
        assert!(!card.is_disabled(), "formats can be chosen while idle");
    })
    .unwrap();
    // While a batch runs the format cards (radio buttons) are disabled too.
    cx.update(|cx| {
        let batch = AppModels::global(cx).batch().clone();
        batch.update(cx, |batch, cx| {
            batch.begin(
                imgconvert_backend::progress::BatchId::new(51),
                vec!["one".into()],
            );
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        let card = window.a11y_node_for_test("format-card:png").unwrap();
        assert_eq!(card.role(), gpui_kit::Role::RadioButton);
        assert!(card.is_disabled(), "no format change during a batch");
        assert!(!card.supports_action(gpui_kit::AccessibleAction::Focus));
    })
    .unwrap();
}

#[gpui_kit::test]
fn a_running_batch_holds_off_idle_sleep_until_it_settles(cx: &mut TestAppContext) {
    let _locale = locale_guard();
    let (_handle, workspace) = open_workspace(cx);
    let dir = std::env::temp_dir().join(format!("imgconvert-idle-sleep-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("out")).unwrap();
    std::fs::write(dir.join("a.png"), one_by_one_png()).unwrap();
    cx.update(|cx| {
        AppModels::global(cx)
            .settings()
            .clone()
            .update(cx, |settings, cx| {
                settings.update(cx, |settings| {
                    settings.format = "png".into();
                    settings.result_cache = false;
                })
            });
        imgconvert_gpui_queue::import::import_paths(vec![dir.join("a.png")], cx);
    });
    wait_for_import(cx);
    assert_eq!(cx.active_idle_sleep_preventions(), 0);
    let workflow = cx.update(|cx| workspace.read(cx).workflow().clone());
    cx.update(|cx| {
        workflow.update(cx, |panel, cx| {
            panel.start_with_output_dir(dir.join("out"), None, cx);
        });
    });
    assert_eq!(cx.active_idle_sleep_preventions(), 1);
    wait_for_batch_to_settle(cx);
    cx.run_until_parked();
    assert_eq!(cx.active_idle_sleep_preventions(), 0);
    std::fs::remove_dir_all(dir).ok();
}

#[gpui_kit::test]
fn preset_strip_applies_presets_and_saving_banner_opens_impact(cx: &mut TestAppContext) {
    use gpui_kit::SharedString;
    use imgconvert_backend::convert::{BatchProgressEvent, BatchSummary, ConvertResult};
    use imgconvert_backend::import::{ImportImageMetadata, ImportScanFile};
    use imgconvert_backend::progress::BatchId;

    let _locale = locale_guard();
    let (handle, workspace) = open_workspace_sized(cx, size(px(1_280.), px(800.)));

    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        for id in [
            "workspace-preset-bar",
            "preset-strip:__custom",
            "preset-strip:builtin:web-sharing",
            "preset-strip:builtin:email",
            "preset-strip:builtin:high-quality",
            "preset-strip:builtin:private-sharing",
            "preset-strip-manage",
        ] {
            assert!(window.find(id).visible(), "{id} should be visible");
        }
        window.click("preset-strip:builtin:email", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update(|cx| {
        let settings = AppModels::global(cx).settings().read(cx).settings().clone();
        assert_eq!(settings.format, "jpeg");
        assert_eq!(
            imgconvert_backend::workflow_presets::matching_workflow_preset_id(&settings).as_deref(),
            Some("builtin:email")
        );
    });

    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("preset-strip:builtin:web-sharing", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update(|cx| {
        let settings = AppModels::global(cx).settings().read(cx).settings().clone();
        assert_eq!(
            imgconvert_backend::workflow_presets::matching_workflow_preset_id(&settings).as_deref(),
            Some("builtin:web-sharing")
        );
    });

    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        window.click("preset-strip-manage", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(
            window.find("workflow-preset-name").visible(),
            "clicking manage preset reveals preset name field"
        );
        window.click("preset-strip:__custom", cx);
    })
    .unwrap();
    cx.run_until_parked();

    // Finished batch without net reduction hides saving banner.
    let jobs: Vec<SharedString> = vec!["item-a".into()];
    cx.update(|cx| {
        let models = AppModels::global(cx).clone();
        models.queue().update(cx, |queue, cx| {
            queue.add_files(vec![ImportScanFile {
                key: "item-a".into(),
                path: "/no-real-data/item-a.png".into(),
                relative_dir: None,
                metadata: Some(ImportImageMetadata {
                    animation: imgconvert_backend::import::ImportAnimation::Static,
                    format: "png".into(),
                    width: 64,
                    height: 64,
                    dpi_x: None,
                    dpi_y: None,
                    page_count: None,
                }),
            }]);
            queue.apply_batch_event(
                &BatchProgressEvent::FileFinished {
                    index: 0,
                    result: ConvertResult {
                        input: "/no-real-data/item-a.png".into(),
                        output: "/no-real-data/item-a.webp".into(),
                        in_size: 1_000,
                        out_size: 1_200,
                        environment_comparable: true,
                        warning: None,
                        warnings: vec![],
                        output_count: 1,
                        skipped_output_count: 0,
                    },
                },
                &jobs,
            );
            cx.notify();
        });
        models.batch().update(cx, |batch, cx| {
            batch.begin(BatchId::new(101), jobs.clone());
            batch.finish_without_summary(Some(BatchSummary {
                total: 1,
                completed: 1,
                skipped: 0,
                failed: 0,
                cancelled: false,
            }));
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.try_find("workflow-saving-banner").is_none());
    })
    .unwrap();

    // Finished batch with net byte reduction reveals saving banner and opens impact dialog.
    cx.update(|cx| {
        let models = AppModels::global(cx).clone();
        models.queue().update(cx, |queue, cx| {
            queue.apply_batch_event(
                &BatchProgressEvent::FileFinished {
                    index: 0,
                    result: ConvertResult {
                        input: "/no-real-data/item-a.png".into(),
                        output: "/no-real-data/item-a.webp".into(),
                        in_size: 10_000,
                        out_size: 2_000,
                        environment_comparable: true,
                        warning: None,
                        warnings: vec![],
                        output_count: 1,
                        skipped_output_count: 0,
                    },
                },
                &jobs,
            );
            cx.notify();
        });
        models.batch().update(cx, |batch, cx| {
            batch.begin(BatchId::new(102), jobs.clone());
            batch.finish_without_summary(Some(BatchSummary {
                total: 1,
                completed: 1,
                skipped: 0,
                failed: 0,
                cancelled: false,
            }));
            cx.notify();
        });
    });
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.find("workflow-saving-banner").visible());
        window.click("workflow-saving-banner", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update_window(handle, |_, window, cx| {
        window.render_frame(cx);
        assert!(window.has_active_dialog(cx));
    })
    .unwrap();
    cx.update(|cx| {
        assert!(
            workspace.read(cx).environmental_impact().is_some(),
            "clicking saving banner opens environmental impact view"
        );
    });
}
