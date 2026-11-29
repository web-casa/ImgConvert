// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

//! Offline documents owned by app-settings. Text stays selectable and copyable;
//! opening a document never starts a request or accesses user files.

use std::ops::Range;
use std::sync::{Arc, OnceLock};

use gpui_kit::base::Link;
use gpui_kit::component::button::Button;
use gpui_kit::component::input::{IndentInline, OutdentInline, Textarea, TextareaState};
use gpui_kit::component::{ActiveTheme as _, WindowExt as _, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, AppContext as _, Context, Entity, Focusable as _, InteractiveElement as _, IntoElement,
    ParentElement as _, Render, Role, SharedString, StatefulInteractiveElement as _, Styled as _,
    Subscription, TestSupportExt as _, Window, canvas, div,
};
use gpui_kit::{Global, KeyBinding};
use imgconvert_gpui_shared::AppModels;
use imgconvert_gpui_shared::a11y::dialog_title;
use imgconvert_gpui_shared::i18n::{Locale, tr, tr_with};
use imgconvert_gpui_shared::theme::GlassStyled as _;

gpui_kit::actions!(imgconvert_legal, [OpenSupport]);

struct LegalKeymap;
impl Global for LegalKeymap {}
const SUPPORT_URL: &str = "https://github.com/web-casa/ImgConvert/issues";

fn install_keymap(cx: &mut App) {
    if cx.has_global::<LegalKeymap>() {
        return;
    }
    // Dialog binds Enter to Confirm. Give its external link a nearer command
    // context so activating support cannot confirm or close the dialog.
    cx.bind_keys([
        KeyBinding::new("enter", OpenSupport, Some("LegalSupport")),
        KeyBinding::new("space", OpenSupport, Some("LegalSupport")),
    ]);
    cx.set_global(LegalKeymap);
}

const PRIVACY_ENGLISH: &str = include_str!("../../../../../PRIVACY.en.md");
const PRIVACY_CHINESE: &str = include_str!("../../../../../PRIVACY.md");
const LICENSES: &str = include_str!("../../../THIRD_PARTY_LICENSES.md");

#[derive(Clone, Copy)]
enum DocumentKind {
    Privacy,
    Licenses,
}

impl DocumentKind {
    fn text(self, locale: Locale) -> &'static str {
        match self {
            // The policy is written in English and Chinese; Chinese readers
            // of either script get the Chinese text, everyone else English.
            Self::Privacy => match locale {
                Locale::SimplifiedChinese | Locale::TraditionalChinese => PRIVACY_CHINESE,
                _ => PRIVACY_ENGLISH,
            },
            Self::Licenses => LICENSES,
        }
    }

    fn title(self) -> SharedString {
        tr(match self {
            Self::Privacy => "legal.privacy_title",
            Self::Licenses => "legal.licenses_title",
        })
    }
}

/// Maximum byte span exposed per frame to assistive technology for huge
/// documents like `THIRD_PARTY_LICENSES.md` (~2.3 MiB), preventing per-frame
/// multi-megabyte copies while keeping the visible reading viewport spoken.
const MAX_A11Y_WINDOW_BYTES: usize = 16 * 1024;
const A11Y_CONTEXT_LINES: usize = 8;
const INITIAL_A11Y_LINES: usize = 64;

fn licenses_line_starts() -> &'static [usize] {
    static STARTS: OnceLock<Vec<usize>> = OnceLock::new();
    STARTS.get_or_init(|| {
        let mut starts = vec![0];
        for (idx, byte) in LICENSES.bytes().enumerate() {
            if byte == b'\n' {
                starts.push(idx + 1);
            }
        }
        if starts.last().copied() != Some(LICENSES.len()) {
            starts.push(LICENSES.len());
        }
        starts
    })
}

fn a11y_byte_range(
    kind: DocumentKind,
    locale: Locale,
    visible_rows: Option<Range<usize>>,
) -> Range<usize> {
    let text = kind.text(locale);
    if text.len() <= MAX_A11Y_WINDOW_BYTES || !matches!(kind, DocumentKind::Licenses) {
        return 0..text.len();
    }
    let starts = licenses_line_starts();
    let line_count = starts.len().saturating_sub(1);
    if line_count == 0 {
        return 0..text.len().min(MAX_A11Y_WINDOW_BYTES);
    }
    let rows = visible_rows.unwrap_or(0..INITIAL_A11Y_LINES);
    let start_line = rows
        .start
        .saturating_sub(A11Y_CONTEXT_LINES)
        .min(line_count.saturating_sub(1));
    let end_line = rows
        .end
        .saturating_add(A11Y_CONTEXT_LINES)
        .max(start_line + 1)
        .min(line_count);
    let start = starts[start_line];
    let mut end = starts[end_line];
    if end.saturating_sub(start) > MAX_A11Y_WINDOW_BYTES {
        end = text.floor_char_boundary(start + MAX_A11Y_WINDOW_BYTES);
        if end <= start {
            end = text.ceil_char_boundary((start + 1).min(text.len()));
        }
    }
    start..end
}

struct A11yCache {
    locale: Locale,
    byte_range: Range<usize>,
    value: SharedString,
    char_lengths: Arc<[u8]>,
}

pub struct LegalDialog {
    kind: DocumentKind,
    document: Entity<TextareaState>,
    locale: Locale,
    locale_sync_pending: bool,
    a11y_cache: Option<A11yCache>,
    _subscriptions: Vec<Subscription>,
}

impl LegalDialog {
    fn new(kind: DocumentKind, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let locale = Locale::current();
        let document = cx.new(|cx| TextareaState::new(window, cx).default_value(kind.text(locale)));
        let mut subscriptions = vec![cx.observe(&document, |this, _, cx| {
            if this.a11y_cache_stale(cx) {
                cx.notify();
            }
        })];
        if let Some(settings) = cx
            .try_global::<AppModels>()
            .map(|models| models.settings().clone())
        {
            subscriptions.push(cx.observe_in(&settings, window, |this, _, window, cx| {
                this.sync_locale(window, cx);
            }));
        }
        Self {
            kind,
            document,
            locale,
            locale_sync_pending: false,
            a11y_cache: None,
            _subscriptions: subscriptions,
        }
    }

    fn sync_locale(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let locale = Locale::current();
        if self.locale == locale {
            return;
        }
        self.locale = locale;
        self.a11y_cache = None;
        if matches!(self.kind, DocumentKind::Privacy) {
            self.document.update(cx, |state, cx| {
                state.set_value(self.kind.text(locale), window, cx);
            });
        }
        cx.notify();
    }

    fn a11y_cache_stale(&self, cx: &App) -> bool {
        let Some(cache) = &self.a11y_cache else {
            return false;
        };
        let visible_rows = self.document.read(cx).visible_row_range();
        let byte_range = a11y_byte_range(self.kind, self.locale, visible_rows);
        cache.locale != self.locale || cache.byte_range != byte_range
    }

    fn a11y_window(&mut self, cx: &App) -> (Range<usize>, SharedString, Arc<[u8]>) {
        let visible_rows = self.document.read(cx).visible_row_range();
        let byte_range = a11y_byte_range(self.kind, self.locale, visible_rows);
        if let Some(cache) = &self.a11y_cache
            && cache.locale == self.locale
            && cache.byte_range == byte_range
        {
            return (
                cache.byte_range.clone(),
                cache.value.clone(),
                Arc::clone(&cache.char_lengths),
            );
        }
        let slice = &self.kind.text(self.locale)[byte_range.clone()];
        let value = SharedString::from(slice.to_owned());
        let char_lengths: Arc<[u8]> = slice.chars().map(|c| c.len_utf8() as u8).collect();
        self.a11y_cache = Some(A11yCache {
            locale: self.locale,
            byte_range: byte_range.clone(),
            value: value.clone(),
            char_lengths: Arc::clone(&char_lengths),
        });
        (byte_range, value, char_lengths)
    }

    /// The exact bundled document retained by the read-only control.
    pub fn text(&self, cx: &App) -> SharedString {
        self.document.read(cx).value()
    }
}

impl Render for LegalDialog {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.locale != Locale::current() && !self.locale_sync_pending {
            self.locale_sync_pending = true;
            cx.defer_in(window, |this, window, cx| {
                this.locale_sync_pending = false;
                this.sync_locale(window, cx);
            });
        }
        // Resolved window geometry bounds the reading surface at the minimum
        // window size, while rem bounds its comfortable size and follows zoom.
        let ring = cx.theme().ring;
        let height = (window.viewport_size().height * 0.45).min(window.rem_size() * 24.);
        let document_focus = self.document.focus_handle(cx);
        let a11y_window = window.is_a11y_active().then(|| self.a11y_window(cx));
        let published_range = a11y_window.as_ref().map(|(range, _, _)| range.clone());
        let accessible_value = a11y_window.as_ref().map(|(_, value, _)| value.clone());
        let a11y_probe = published_range.map(|published_range| {
            let kind = self.kind;
            let locale = self.locale;
            let document = self.document.clone();
            let view = cx.entity().downgrade();
            // Runs after `Textarea`'s prepaint has updated `visible_row_range()`.
            // If scrolling moved the viewport during this frame, schedule a
            // single follow-up render so the published a11y text matches the
            // newly laid-out viewport instead of lagging one frame behind.
            canvas(
                |_, _, _| {},
                move |_, (), _, cx| {
                    let actual_range =
                        a11y_byte_range(kind, locale, document.read(cx).visible_row_range());
                    if actual_range != published_range {
                        let view = view.clone();
                        cx.defer(move |cx| {
                            let _ = view.update(cx, |_, cx| cx.notify());
                        });
                    }
                },
            )
            .size_0()
        });
        v_flex()
            .id("legal-dialog")
            .test_support()
            .min_w_0()
            .gap_3()
            .child(
                div()
                    .text_sm()
                    .text_color(cx.theme().muted_foreground)
                    .child(match self.kind {
                        DocumentKind::Privacy => tr("legal.offline_policy"),
                        DocumentKind::Licenses => {
                            tr_with("legal.version", &[("version", &env!("CARGO_PKG_VERSION"))])
                        }
                    }),
            )
            .child(
                div()
                    .id("legal-document")
                    .test_support()
                    // Kit 0.7.1 paints the textarea frame and its editor as
                    // separate nodes. The wrapper carries the single announced
                    // text node bound to the editor's real keyboard focus; the
                    // inner textarea is presentational, and the wrapper is
                    // explicitly read-only. Input behavior is unchanged.
                    .role(Role::MultilineTextInput)
                    .track_focus(&document_focus)
                    .aria_label(self.kind.title())
                    .when_some(accessible_value, |document, value| {
                        document.aria_value(value)
                    })
                    // VoiceOver treats a value-only read-only text node as
                    // empty. Expose the visible reading window as a cached
                    // synthetic text run so its characters and UTF-8 offsets
                    // are available for speech without copying megabytes per frame.
                    .a11y_synthetic_children(move |builder| {
                        builder.parent_node().set_read_only();
                        let Some((_, value, char_lengths)) = a11y_window else {
                            return;
                        };
                        let mut run = gpui_kit::accesskit::Node::new(Role::TextRun);
                        run.set_value(value.as_ref());
                        run.set_character_lengths(char_lengths.as_ref());
                        let id = builder.synthetic_node_id(0);
                        builder.push_child(id, run);
                    })
                    // The input context binds Tab to indentation even when
                    // read-only. Route those actions to normal dialog traversal.
                    .on_action(|_: &IndentInline, window, cx| {
                        if let Ok(action) = cx.build_action("root::Tab", None) {
                            window.dispatch_action(action, cx);
                        } else {
                            window.focus_next(cx);
                        }
                    })
                    .on_action(|_: &OutdentInline, window, cx| {
                        if let Ok(action) = cx.build_action("root::TabPrev", None) {
                            window.dispatch_action(action, cx);
                        } else {
                            window.focus_prev(cx);
                        }
                    })
                    .child(
                        Textarea::new(&self.document)
                            .readonly(true)
                            .h(height)
                            .role(None::<Role>),
                    )
                    .children(a11y_probe),
            )
            .child(
                // The locked Component Link predates keyboard activation;
                // Base Link owns the current focus and accessibility behavior.
                Link::new("legal-support")
                    .accessibility_label(tr("legal.support"))
                    .child(tr("legal.support"))
                    .text_color(cx.theme().link)
                    .text_decoration_1()
                    .text_decoration_color(cx.theme().link)
                    .cursor_pointer()
                    .p_1()
                    .rounded(cx.theme().radius)
                    .border_1()
                    .border_color(cx.theme().border.opacity(0.))
                    .focus_visible(move |style| style.border_color(ring))
                    .key_context("LegalSupport")
                    .on_action(|_: &OpenSupport, _, cx| cx.open_url(SUPPORT_URL))
                    .href(SUPPORT_URL)
                    .open_with(|url, _, _, cx| cx.open_url(url)),
            )
    }
}

fn open(kind: DocumentKind, window: &mut Window, cx: &mut App) -> Entity<LegalDialog> {
    install_keymap(cx);
    let view = cx.new(|cx| LegalDialog::new(kind, window, cx));
    let content = view.clone();
    window.open_dialog(cx, move |dialog, window, cx| {
        dialog
            .glass_dialog(cx)
            // The footer's own close button is the one way out besides
            // Escape: Kit's corner button is named "Close" in every language.
            .close_button(false)
            .title(dialog_title(kind.title()))
            .w(
                (window.rem_size() * 40.)
                    .min(window.viewport_size().width - window.rem_size() * 2.),
            )
            .content({
                let content = content.clone();
                move |body, _, _| body.child(content.clone())
            })
            .footer(
                Button::new("legal-close")
                    .outline()
                    .label(tr("legal.close"))
                    .on_click(|_, window, cx| window.close_dialog(cx)),
            )
    });
    // The modal host's focus handle has no readable content. Put initial
    // keyboard/AX focus on the retained reading control after Root saves the
    // trigger, so VoiceOver enters the document and dismissal restores it.
    view.update(cx, |view, cx| {
        view.document
            .update(cx, |document, cx| document.focus(window, cx));
    });
    view
}

pub fn open_privacy(window: &mut Window, cx: &mut App) -> Entity<LegalDialog> {
    open(DocumentKind::Privacy, window, cx)
}

pub fn open_licenses(window: &mut Window, cx: &mut App) -> Entity<LegalDialog> {
    open(DocumentKind::Licenses, window, cx)
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui_kit::test::TestWindowExt as _;
    use gpui_kit::{Bounds, TestAppContext, WindowBounds, WindowOptions, px, size};

    struct Host;
    impl Render for Host {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div()
        }
    }

    #[gpui_kit::test]
    fn complete_license_document_scrolls_to_the_end_and_fits_a_zoomed_small_window(
        cx: &mut TestAppContext,
    ) {
        let (handle, view) = cx.update(|cx| {
            imgconvert_gpui_shared::services::init_with_settings(cx, || {
                imgconvert_gpui_shared::SettingsModel::in_memory(
                    imgconvert_platform::settings::Settings::default(),
                )
            });
            gpui_kit::init(cx);
            // Dialogs paint with the product's glass tokens, as in the app.
            imgconvert_gpui_shared::theme::install(cx);
            let (handle, _) = gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                        gpui_kit::Point::default(),
                        size(px(760.), px(480.)),
                    ))),
                    ..Default::default()
                },
                cx,
                |_, cx| cx.new(|_| Host),
            )
            .unwrap();
            let view = handle
                .update(cx, |_, window, cx| open_licenses(window, cx))
                .unwrap();
            (handle, view)
        });
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            window.click("legal-document", cx);
            let before = view.read(cx).document.read(cx).scroll_offset();
            let end_key = if cfg!(target_os = "macos") {
                "cmd-down"
            } else {
                "ctrl-end"
            };
            window.press(end_key, cx);
            window.render_frame(cx);
            let document = view.read(cx).document.read(cx);
            assert_eq!(document.cursor(), LICENSES.len());
            assert!(
                document.scroll_offset().y < before.y,
                "the visible viewport moved to the end"
            );
            assert!(document.visible_row_range().unwrap().start > 0);
            let font = gpui_kit::component::Theme::global(cx).font_size;
            gpui_kit::component::Theme::update(cx, |theme| theme.font_size = font * 1.15);
            window.render_frame(cx);
            let body = window.find("legal-document").bounds();
            let close = window.find("legal-close").bounds();
            assert!(body.right() < window.viewport_size().width);
            assert!(body.bottom() < close.origin.y);
            assert!(close.bottom() < window.viewport_size().height);
        })
        .unwrap();
    }

    #[gpui_kit::test]
    fn licenses_a11y_window_is_bounded_and_cached(cx: &mut TestAppContext) {
        let first = a11y_byte_range(DocumentKind::Licenses, Locale::English, Some(0..20));
        let later = a11y_byte_range(DocumentKind::Licenses, Locale::English, Some(500..520));
        assert!(first.len() <= MAX_A11Y_WINDOW_BYTES);
        assert!(later.len() <= MAX_A11Y_WINDOW_BYTES);
        assert!(
            later.start > first.start,
            "scrolled viewport must advance the a11y slice"
        );
        let privacy = a11y_byte_range(DocumentKind::Privacy, Locale::English, Some(0..20));
        assert_eq!(privacy, 0..PRIVACY_ENGLISH.len());

        let (handle, view) = cx.update(|cx| {
            imgconvert_gpui_shared::services::init_with_settings(cx, || {
                imgconvert_gpui_shared::SettingsModel::in_memory(
                    imgconvert_platform::settings::Settings::default(),
                )
            });
            gpui_kit::init(cx);
            imgconvert_gpui_shared::theme::install(cx);
            let (handle, _) =
                gpui_kit::open_window(WindowOptions::default(), cx, |_, cx| cx.new(|_| Host))
                    .unwrap();
            let view = handle
                .update(cx, |_, window, cx| open_licenses(window, cx))
                .unwrap();
            (handle, view)
        });
        cx.update_window(handle, |_, window, cx| {
            window.simulate_a11y_activation();
            window.render_frame(cx);
            let (r1, v1, l1) = view.update(cx, |this, cx| this.a11y_window(cx));
            let (r2, v2, l2) = view.update(cx, |this, cx| this.a11y_window(cx));
            assert_eq!(r1, r2);
            assert!(v1.len() <= MAX_A11Y_WINDOW_BYTES);
            assert!(v1.len() < LICENSES.len());
            assert!(
                Arc::ptr_eq(&l1, &l2),
                "steady frames must reuse the cached character-length buffer"
            );
            assert_eq!(v1, v2);
        })
        .unwrap();
    }

    #[gpui_kit::test]
    fn scrolling_licenses_publishes_updated_a11y_text_after_layout(cx: &mut TestAppContext) {
        let (handle, view) = cx.update(|cx| {
            imgconvert_gpui_shared::services::init_with_settings(cx, || {
                imgconvert_gpui_shared::SettingsModel::in_memory(
                    imgconvert_platform::settings::Settings::default(),
                )
            });
            gpui_kit::init(cx);
            imgconvert_gpui_shared::theme::install(cx);
            let (handle, _) = gpui_kit::open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                        gpui_kit::Point::default(),
                        size(px(760.), px(480.)),
                    ))),
                    ..Default::default()
                },
                cx,
                |_, cx| cx.new(|_| Host),
            )
            .unwrap();
            let view = handle
                .update(cx, |_, window, cx| open_licenses(window, cx))
                .unwrap();
            (handle, view)
        });
        let initial_value = cx
            .update_window(handle, |_, window, cx| {
                window.simulate_a11y_activation();
                window.render_frame(cx);
                window.find("legal-document").value().unwrap().to_owned()
            })
            .unwrap();
        // Scroll via mouse wheel so `Textarea` updates `last_layout.visible_range`
        // during prepaint after `LegalDialog::render` has already run.
        cx.update_window(handle, |_, window, cx| {
            let bounds = window.find("legal-document").bounds();
            let event = gpui_kit::ScrollWheelEvent {
                position: bounds.center(),
                delta: gpui_kit::ScrollDelta::Pixels(gpui_kit::point(px(0.), px(-24_000.))),
                ..Default::default()
            };
            window.dispatch_event(gpui_kit::PlatformInput::ScrollWheel(event), cx);
            window.render_frame(cx);
        })
        .unwrap();
        // Let the post-layout probe's deferred refresh render and settle.
        cx.run_until_parked();
        cx.update_window(handle, |_, window, cx| {
            window.render_frame(cx);
            let visible_rows = view
                .read(cx)
                .document
                .read(cx)
                .visible_row_range()
                .expect("laid out after wheel scroll");
            assert!(visible_rows.start > 0, "wheel scroll must move viewport");
            let expected_range =
                a11y_byte_range(DocumentKind::Licenses, Locale::English, Some(visible_rows));
            let published = window.find("legal-document").value().unwrap().to_owned();
            assert_ne!(
                published, initial_value,
                "published a11y value must not lag behind the scrolled viewport"
            );
            assert_eq!(published, &LICENSES[expected_range]);
        })
        .unwrap();
    }
}
