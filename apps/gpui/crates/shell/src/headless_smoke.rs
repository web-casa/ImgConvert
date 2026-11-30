// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

//! Headless package smoke tests and platform codec benchmarks triggered by
//! environment variables before the GPUI windowing stack initializes.
//!
//! Contract:
//! - `IMGCONVERT_PATH_CONVERT_SMOKE`: convert an existing input path through
//!   `imgconvert-backend` and verify magic/dimensions.
//! - `IMGCONVERT_PACKAGE_CONVERT_SMOKE`: encode a synthetic 16x16 image to the
//!   requested writable formats inside a packaged binary.
//! - `IMGCONVERT_PLATFORM_BENCHMARK` / `IMGCONVERT_AVIF_BENCHMARK`: emit
//!   newline-delimited JSON timing samples for AVIF/WebP encoding.
//! - Exit code `70` on failure so installer/package smoke scripts can
//!   distinguish codec/runtime smoke failures from launcher errors.

use std::path::PathBuf;
use std::time::Instant;

use imgconvert_backend::convert;
use imgconvert_backend::instance_lock::{self, AcquireOutcome, InstanceInfo};
use imgconvert_backend::settings::{self, AppLocale};
use imgconvert_backend::{paths, write_journal};
use imgconvert_core::{EncodeOptions, Format, ImageData, codec_for};

const MAX_PLATFORM_BENCHMARK_PIXELS: u64 = 33_177_600;
const MAX_PLATFORM_BENCHMARK_ITERATIONS: u32 = 100;

/// Checks headless smoke/benchmark environment flags and runs them before GPUI
/// starts. Returns `true` when a headless mode ran and the process should exit.
pub fn maybe_run() -> bool {
    if std::env::var_os("IMGCONVERT_PATH_CONVERT_SMOKE").is_some() {
        if let Err(error) = run_path_conversion_smoke() {
            eprintln!("imgconvert path conversion smoke failed: {error}");
            std::process::exit(70);
        }
        return true;
    }
    if std::env::var_os("IMGCONVERT_PACKAGE_CONVERT_SMOKE").is_some() {
        if let Err(error) = run_package_conversion_smoke() {
            eprintln!("imgconvert package conversion smoke failed: {error}");
            std::process::exit(70);
        }
        return true;
    }
    if std::env::var_os("IMGCONVERT_SETTINGS_PATHS_SMOKE").is_some() {
        if let Err(error) = run_settings_paths_smoke() {
            eprintln!("imgconvert settings paths smoke failed: {error}");
            std::process::exit(70);
        }
        return true;
    }
    if std::env::var_os("IMGCONVERT_PLATFORM_BENCHMARK").is_some()
        || std::env::var_os("IMGCONVERT_AVIF_BENCHMARK").is_some()
    {
        if let Err(error) = run_platform_benchmark() {
            eprintln!("imgconvert platform benchmark failed: {error}");
            std::process::exit(70);
        }
        return true;
    }
    false
}

fn run_package_conversion_smoke() -> Result<(), String> {
    let source = ImageData::new(16, 16, smoke_rgba()).map_err(|error| error.to_string())?;
    let source_png = codec_for(Format::Png)
        .encode(&source, &EncodeOptions::default())
        .map_err(|error| error.to_string())?;
    let formats = smoke_formats(|name| std::env::var(name).ok())?;
    let out_dir = smoke_output_dir()?;
    let mut verified = Vec::new();

    for format in formats {
        let options = EncodeOptions {
            quality: 82,
            avif_speed: 10,
            ..Default::default()
        };
        let encoded =
            imgconvert_core::convert(&source_png, format, &options).map_err(|e| e.to_string())?;
        if Format::from_magic(&encoded) != Some(format) {
            return Err(format!("{} output magic mismatch", format.id()));
        }
        let probe = imgconvert_core::probe(&encoded).map_err(|error| error.to_string())?;
        if probe.width != 16 || probe.height != 16 {
            return Err(format!(
                "{} output dimensions mismatch: {}x{}",
                format.id(),
                probe.width,
                probe.height
            ));
        }
        let output = out_dir.join(format!("smoke.{}", format.default_extension()));
        std::fs::write(&output, encoded)
            .map_err(|error| format!("write {} failed: {error}", output.display()))?;
        verified.push(format.id());
    }

    println!(
        "imgconvert package conversion smoke passed: {}",
        verified.join(",")
    );
    Ok(())
}

fn smoke_rgba() -> Vec<u8> {
    let mut rgba = Vec::with_capacity(16 * 16 * 4);
    for y in 0..16u8 {
        for x in 0..16u8 {
            rgba.extend_from_slice(&[
                x.saturating_mul(16),
                y.saturating_mul(16),
                x.wrapping_add(y).saturating_mul(8),
                255,
            ]);
        }
    }
    rgba
}

fn smoke_formats(get_env: impl Fn(&str) -> Option<String>) -> Result<Vec<Format>, String> {
    let raw = get_env("IMGCONVERT_PACKAGE_CONVERT_SMOKE_FORMATS")
        .unwrap_or_else(|| "jpeg,webp,png,avif".to_string());
    let mut formats = Vec::new();
    for item in raw
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
    {
        let format = parse_smoke_format(item)?;
        if !formats.contains(&format) {
            formats.push(format);
        }
    }
    if formats.is_empty() {
        return Err("no smoke formats requested".to_string());
    }
    Ok(formats)
}

fn parse_smoke_format(value: &str) -> Result<Format, String> {
    match value.to_ascii_lowercase().as_str() {
        "jpeg" | "jpg" => Ok(Format::Jpeg),
        "png" => Ok(Format::Png),
        "webp" => Ok(Format::WebP),
        "avif" => Ok(Format::Avif),
        other => Err(format!("unsupported smoke format: {other}")),
    }
}

fn smoke_output_dir() -> Result<PathBuf, String> {
    let dir = std::env::var_os("IMGCONVERT_PACKAGE_CONVERT_SMOKE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::temp_dir().join(format!("imgconvert-package-smoke-{}", std::process::id()))
        });
    std::fs::create_dir_all(&dir)
        .map_err(|error| format!("create smoke output dir {} failed: {error}", dir.display()))?;
    Ok(dir)
}

fn run_path_conversion_smoke() -> Result<(), String> {
    let input = std::env::var("IMGCONVERT_PATH_CONVERT_SMOKE_INPUT")
        .map_err(|_| "IMGCONVERT_PATH_CONVERT_SMOKE_INPUT is required".to_string())?;
    let format =
        std::env::var("IMGCONVERT_PATH_CONVERT_SMOKE_FORMAT").unwrap_or_else(|_| "png".to_string());
    let target = parse_smoke_format(&format)?;
    let out_dir = path_smoke_output_dir()?;

    let options = convert::path_conversion_smoke_options(
        input,
        Some(out_dir.to_string_lossy().to_string()),
        format,
    );
    let result = convert::convert(&options).map_err(|error| error.to_string())?;
    let output = PathBuf::from(&result.output);
    let bytes = std::fs::read(&output)
        .map_err(|error| format!("read smoke output {} failed: {error}", output.display()))?;
    if Format::from_magic(&bytes) != Some(target) {
        return Err(format!("{} output magic mismatch", target.id()));
    }
    let probe = imgconvert_core::probe(&bytes).map_err(|error| error.to_string())?;
    if probe.width == 0 || probe.height == 0 {
        return Err(format!("{} output has invalid dimensions", target.id()));
    }

    println!(
        "imgconvert path conversion smoke passed: input={} output={} format={} size={} dimensions={}x{}",
        result.input,
        result.output,
        target.id(),
        result.out_size,
        probe.width,
        probe.height
    );
    Ok(())
}

fn path_smoke_output_dir() -> Result<PathBuf, String> {
    let dir = std::env::var_os("IMGCONVERT_PATH_CONVERT_SMOKE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::temp_dir().join(format!("imgconvert-path-smoke-{}", std::process::id()))
        });
    std::fs::create_dir_all(&dir).map_err(|error| {
        format!(
            "create path smoke output dir {} failed: {error}",
            dir.display()
        )
    })?;
    Ok(dir)
}

struct SettingsPathsSmokeTargets {
    platform_app_data_dir: PathBuf,
    app_data_dir: PathBuf,
    settings_file: PathBuf,
    backup_file: PathBuf,
    instance_lock_file: PathBuf,
    write_journal_dir: PathBuf,
    isolated_override: bool,
}

fn resolve_settings_paths_smoke_targets(
    override_dir: Option<PathBuf>,
) -> Result<SettingsPathsSmokeTargets, String> {
    let platform_app_data_dir =
        paths::app_data_dir().ok_or_else(|| "platform reported no app_data_dir".to_string())?;
    if let Some(dir) = override_dir.filter(|path| !path.as_os_str().is_empty()) {
        let settings_file = dir.join("settings.json");
        let backup_file = settings::backup_path(&settings_file);
        let instance_lock_file = dir.join("instance.lock");
        let write_journal_dir = dir.join(write_journal::JOURNAL_DIR_NAME);
        return Ok(SettingsPathsSmokeTargets {
            platform_app_data_dir,
            app_data_dir: dir,
            settings_file,
            backup_file,
            instance_lock_file,
            write_journal_dir,
            isolated_override: true,
        });
    }
    let settings_file =
        paths::settings_file().ok_or_else(|| "platform reported no settings_file".to_string())?;
    let backup_file = settings::backup_path(&settings_file);
    let instance_lock_file = paths::instance_lock_file()
        .ok_or_else(|| "platform reported no instance_lock_file".to_string())?;
    let write_journal_dir = platform_app_data_dir.join(write_journal::JOURNAL_DIR_NAME);
    Ok(SettingsPathsSmokeTargets {
        app_data_dir: platform_app_data_dir.clone(),
        platform_app_data_dir,
        settings_file,
        backup_file,
        instance_lock_file,
        write_journal_dir,
        isolated_override: false,
    })
}

fn run_settings_paths_smoke() -> Result<(), String> {
    let override_dir = std::env::var_os("IMGCONVERT_SETTINGS_PATHS_SMOKE_DIR").map(PathBuf::from);
    let SettingsPathsSmokeTargets {
        platform_app_data_dir,
        app_data_dir,
        settings_file,
        backup_file,
        instance_lock_file,
        write_journal_dir,
        isolated_override,
    } = resolve_settings_paths_smoke_targets(override_dir)?;

    std::fs::create_dir_all(&app_data_dir).map_err(|error| {
        format!(
            "create app_data_dir {} failed: {error}",
            app_data_dir.display()
        )
    })?;

    let seed_legacy = std::env::var("IMGCONVERT_SETTINGS_PATHS_SMOKE_SEED_LEGACY")
        .is_ok_and(|value| matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true"));
    if seed_legacy && !settings_file.exists() {
        let seed_doc = serde_json::json!({
            "settings": {
                "format": "webp",
                "quality": 77
            },
            "legacySmokeMarker": "v0.3.1-seed"
        });
        std::fs::write(
            &settings_file,
            serde_json::to_vec_pretty(&seed_doc).map_err(|error| error.to_string())?,
        )
        .map_err(|error| {
            format!(
                "seed legacy settings {} failed: {error}",
                settings_file.display()
            )
        })?;
    }

    let existed_before_save = settings_file.exists();
    let mut loaded = settings::load(&settings_file, AppLocale::EnUs)
        .map_err(|error| format!("load settings {} failed: {error}", settings_file.display()))?;
    settings::save(&settings_file, &loaded.settings, &mut loaded.document)
        .map_err(|error| format!("save settings {} failed: {error}", settings_file.display()))?;

    let reloaded = settings::load(&settings_file, AppLocale::EnUs).map_err(|error| {
        format!(
            "reload settings {} failed: {error}",
            settings_file.display()
        )
    })?;

    let lock_info = InstanceInfo::new("gpui", env!("CARGO_PKG_VERSION"));
    let instance_lock_acquired = match instance_lock::acquire(&instance_lock_file, lock_info) {
        Ok(AcquireOutcome::Acquired(_lock)) => true,
        Ok(AcquireOutcome::HeldByOther(_)) => {
            return Err(format!(
                "instance lock at {} is held by another process",
                instance_lock_file.display()
            ));
        }
        Err(error) => {
            return Err(format!(
                "acquire instance lock {} failed: {error}",
                instance_lock_file.display()
            ));
        }
    };

    std::fs::create_dir_all(&write_journal_dir).map_err(|error| {
        format!(
            "create write_journal dir {} failed: {error}",
            write_journal_dir.display()
        )
    })?;
    let journal_probe = write_journal_dir.join(format!("smoke-{}.probe", std::process::id()));
    std::fs::write(&journal_probe, b"ok\n").map_err(|error| {
        format!(
            "write journal probe {} failed: {error}",
            journal_probe.display()
        )
    })?;
    let _ = std::fs::remove_file(&journal_probe);

    let canonical_app_data =
        std::fs::canonicalize(&app_data_dir).unwrap_or_else(|_| app_data_dir.clone());
    let canonical_settings =
        std::fs::canonicalize(&settings_file).unwrap_or_else(|_| settings_file.clone());
    let canonical_backup = backup_file
        .exists()
        .then(|| std::fs::canonicalize(&backup_file).unwrap_or_else(|_| backup_file.clone()));
    let canonical_lock =
        std::fs::canonicalize(&instance_lock_file).unwrap_or_else(|_| instance_lock_file.clone());
    let canonical_journal =
        std::fs::canonicalize(&write_journal_dir).unwrap_or_else(|_| write_journal_dir.clone());

    println!(
        "{}",
        serde_json::json!({
            "event": "settings-paths-smoke",
            "platformAppDataDir": platform_app_data_dir.to_string_lossy(),
            "isolatedOverride": isolated_override,
            "appDataDir": app_data_dir.to_string_lossy(),
            "canonicalAppDataDir": canonical_app_data.to_string_lossy(),
            "settingsFile": settings_file.to_string_lossy(),
            "canonicalSettingsFile": canonical_settings.to_string_lossy(),
            "preGpuiBackupFile": backup_file.to_string_lossy(),
            "canonicalPreGpuiBackupFile": canonical_backup.as_ref().map(|p| p.to_string_lossy().into_owned()),
            "preGpuiBackupExists": backup_file.is_file(),
            "existedBeforeSave": existed_before_save,
            "instanceLockFile": instance_lock_file.to_string_lossy(),
            "canonicalInstanceLockFile": canonical_lock.to_string_lossy(),
            "instanceLockAcquired": instance_lock_acquired,
            "writeJournalDir": write_journal_dir.to_string_lossy(),
            "canonicalWriteJournalDir": canonical_journal.to_string_lossy(),
            "writeJournalWritable": true,
            "settingsFormat": reloaded.settings.format,
            "settingsQuality": reloaded.settings.quality,
            "legacySmokeMarker": reloaded.document.get("legacySmokeMarker").and_then(|v| v.as_str()),
            "appdataEnv": std::env::var("APPDATA").ok(),
            "localAppDataEnv": std::env::var("LOCALAPPDATA").ok(),
        })
    );
    Ok(())
}

fn run_platform_benchmark() -> Result<(), String> {
    let get_env = |name: &str| std::env::var(name).ok();
    let legacy_avif = std::env::var_os("IMGCONVERT_AVIF_BENCHMARK").is_some()
        && std::env::var_os("IMGCONVERT_PLATFORM_BENCHMARK").is_none();
    let width = env_u32_first(
        &[
            "IMGCONVERT_PLATFORM_BENCHMARK_WIDTH",
            "IMGCONVERT_AVIF_BENCHMARK_WIDTH",
        ],
        1024,
        &get_env,
    )?;
    let height = env_u32_first(
        &[
            "IMGCONVERT_PLATFORM_BENCHMARK_HEIGHT",
            "IMGCONVERT_AVIF_BENCHMARK_HEIGHT",
        ],
        768,
        &get_env,
    )?;
    validate_benchmark_dimensions(width, height)?;
    let iterations = env_u32_first(
        &[
            "IMGCONVERT_PLATFORM_BENCHMARK_ITERATIONS",
            "IMGCONVERT_AVIF_BENCHMARK_ITERATIONS",
        ],
        3,
        &get_env,
    )?
    .min(MAX_PLATFORM_BENCHMARK_ITERATIONS);
    let quality = env_u8_in_range(
        "IMGCONVERT_PLATFORM_BENCHMARK_QUALITY",
        82,
        1,
        100,
        &get_env,
    )?;
    let formats = env_benchmark_formats(if legacy_avif { "avif" } else { "avif,webp" }, &get_env)?;
    let avif_speeds = env_u8_list_first(
        &[
            "IMGCONVERT_PLATFORM_BENCHMARK_AVIF_SPEEDS",
            "IMGCONVERT_AVIF_BENCHMARK_SPEEDS",
        ],
        &[8, 10],
        10,
        "speed",
        &get_env,
    )?;
    let webp_methods = env_u8_list_first(
        &["IMGCONVERT_PLATFORM_BENCHMARK_WEBP_METHODS"],
        &[4, 6],
        6,
        "method",
        &get_env,
    )?;
    let source = ImageData::new(width, height, benchmark_rgba(width, height)?)
        .map_err(|error| error.to_string())?;
    let source_png = codec_for(Format::Png)
        .encode(&source, &EncodeOptions::default())
        .map_err(|error| error.to_string())?;

    println!(
        "{}",
        serde_json::json!({
            "event": "start",
            "width": width,
            "height": height,
            "iterations": iterations,
            "quality": quality,
            "formats": formats.iter().map(|format| format.id()).collect::<Vec<_>>(),
            "avifSpeeds": avif_speeds,
            "webpMethods": webp_methods,
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
        })
    );

    for format in formats {
        match format {
            Format::Avif => {
                for speed in &avif_speeds {
                    for iteration in 1..=iterations {
                        let options = EncodeOptions {
                            quality,
                            avif_speed: *speed,
                            ..Default::default()
                        };
                        let sample = benchmark_convert_sample(&source_png, format, &options)?;
                        println!(
                            "{}",
                            serde_json::json!({
                                "event": "sample",
                                "format": format.id(),
                                "speed": speed,
                                "iteration": iteration,
                                "milliseconds": sample.milliseconds,
                                "megapixelsPerSecond": sample.megapixels_per_second(width, height),
                                "bytes": sample.bytes,
                                "quality": quality,
                            })
                        );
                    }
                }
            }
            Format::WebP => {
                for method in &webp_methods {
                    for iteration in 1..=iterations {
                        let options = EncodeOptions {
                            quality,
                            webp_method: *method,
                            ..Default::default()
                        };
                        let sample = benchmark_convert_sample(&source_png, format, &options)?;
                        println!(
                            "{}",
                            serde_json::json!({
                                "event": "sample",
                                "format": format.id(),
                                "method": method,
                                "iteration": iteration,
                                "milliseconds": sample.milliseconds,
                                "megapixelsPerSecond": sample.megapixels_per_second(width, height),
                                "bytes": sample.bytes,
                                "quality": quality,
                            })
                        );
                    }
                }
            }
            _ => return Err(format!("unsupported benchmark format: {}", format.id())),
        }
    }

    println!("{}", serde_json::json!({"event": "finished"}));
    Ok(())
}

struct BenchmarkSample {
    milliseconds: f64,
    bytes: usize,
}

impl BenchmarkSample {
    fn megapixels_per_second(&self, width: u32, height: u32) -> f64 {
        let megapixels = f64::from(width) * f64::from(height) / 1_000_000.0;
        if self.milliseconds > 0.0 {
            megapixels / (self.milliseconds / 1000.0)
        } else {
            0.0
        }
    }
}

fn benchmark_convert_sample(
    source_png: &[u8],
    format: Format,
    options: &EncodeOptions,
) -> Result<BenchmarkSample, String> {
    let started = Instant::now();
    let encoded =
        imgconvert_core::convert(source_png, format, options).map_err(|error| error.to_string())?;
    Ok(BenchmarkSample {
        milliseconds: started.elapsed().as_secs_f64() * 1000.0,
        bytes: encoded.len(),
    })
}

fn benchmark_rgba(width: u32, height: u32) -> Result<Vec<u8>, String> {
    validate_benchmark_dimensions(width, height)?;
    let pixels = u64::from(width)
        .checked_mul(u64::from(height))
        .and_then(|pixels| usize::try_from(pixels).ok())
        .ok_or_else(|| "benchmark dimensions overflow".to_string())?;
    let mut rgba = Vec::with_capacity(
        pixels
            .checked_mul(4)
            .ok_or_else(|| "benchmark RGBA buffer overflow".to_string())?,
    );
    for y in 0..height {
        for x in 0..width {
            let gradient = ((x ^ y) & 0xff) as u8;
            rgba.extend_from_slice(&[
                ((u64::from(x) * 255) / u64::from(width)) as u8,
                ((u64::from(y) * 255) / u64::from(height)) as u8,
                gradient,
                255,
            ]);
        }
    }
    Ok(rgba)
}

fn validate_benchmark_dimensions(width: u32, height: u32) -> Result<(), String> {
    if width == 0 || height == 0 {
        return Err("benchmark dimensions must be positive".to_string());
    }
    let pixels = u64::from(width)
        .checked_mul(u64::from(height))
        .ok_or_else(|| "benchmark dimensions overflow".to_string())?;
    if pixels > MAX_PLATFORM_BENCHMARK_PIXELS {
        return Err(format!(
            "benchmark image is too large: {pixels} pixels > {MAX_PLATFORM_BENCHMARK_PIXELS}"
        ));
    }
    Ok(())
}

fn env_u32_first(
    names: &[&str],
    default: u32,
    get_env: &impl Fn(&str) -> Option<String>,
) -> Result<u32, String> {
    for name in names {
        if let Some(value) = get_env(name) {
            return parse_positive_u32(name, &value);
        }
    }
    Ok(default)
}

fn parse_positive_u32(name: &str, value: &str) -> Result<u32, String> {
    let parsed = value
        .trim()
        .parse::<u32>()
        .map_err(|error| format!("{name} must be a positive integer: {error}"))?;
    if parsed == 0 {
        Err(format!("{name} must be a positive integer"))
    } else {
        Ok(parsed)
    }
}

fn env_u8_in_range(
    name: &str,
    default: u8,
    min: u8,
    max: u8,
    get_env: &impl Fn(&str) -> Option<String>,
) -> Result<u8, String> {
    let Some(raw) = get_env(name) else {
        return Ok(default);
    };
    let value = raw
        .trim()
        .parse::<u8>()
        .map_err(|error| format!("{name} must be an integer {min}-{max}: {error}"))?;
    if (min..=max).contains(&value) {
        Ok(value)
    } else {
        Err(format!("{name} must be {min}-{max}: {value}"))
    }
}

fn env_u8_list_first(
    names: &[&str],
    default: &[u8],
    max: u8,
    label: &str,
    get_env: &impl Fn(&str) -> Option<String>,
) -> Result<Vec<u8>, String> {
    let Some((name, raw)) = names
        .iter()
        .find_map(|name| get_env(name).map(|raw| (*name, raw)))
    else {
        return Ok(default.to_vec());
    };
    let mut values = Vec::new();
    for item in raw
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
    {
        let value = item
            .parse::<u8>()
            .map_err(|error| format!("{name} contains invalid {label} {item}: {error}"))?;
        if value > max {
            return Err(format!("{name} {label} must be 0-{max}: {value}"));
        }
        if !values.contains(&value) {
            values.push(value);
        }
    }
    if values.is_empty() {
        Err(format!("{name} must include at least one {label}"))
    } else {
        Ok(values)
    }
}

fn env_benchmark_formats(
    default: &str,
    get_env: &impl Fn(&str) -> Option<String>,
) -> Result<Vec<Format>, String> {
    let raw = get_env("IMGCONVERT_PLATFORM_BENCHMARK_FORMATS").unwrap_or_else(|| default.into());
    let mut formats = Vec::new();
    for item in raw
        .split(',')
        .map(str::trim)
        .filter(|item| !item.is_empty())
    {
        let format = parse_smoke_format(item)?;
        if !matches!(format, Format::Avif | Format::WebP) {
            return Err(format!("unsupported benchmark format: {}", format.id()));
        }
        if !formats.contains(&format) {
            formats.push(format);
        }
    }
    if formats.is_empty() {
        Err("IMGCONVERT_PLATFORM_BENCHMARK_FORMATS must include at least one format".to_string())
    } else {
        Ok(formats)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoke_format_parser_accepts_current_writable_formats() {
        assert_eq!(parse_smoke_format("jpg").unwrap(), Format::Jpeg);
        assert_eq!(parse_smoke_format("png").unwrap(), Format::Png);
        assert!(parse_smoke_format("heic").is_err());
    }

    #[test]
    fn benchmark_rgba_rejects_invalid_or_excessive_dimensions() {
        assert!(benchmark_rgba(0, 1).is_err());
        assert!(benchmark_rgba(64, 64).is_ok());
        assert!(validate_benchmark_dimensions(100_000, 100_000).is_err());
    }

    #[test]
    fn env_speeds_deduplicates_and_rejects_out_of_range_values() {
        let ok = |name: &str| (name == "SPEEDS").then(|| "8,10,8".to_string());
        let bad = |name: &str| (name == "SPEEDS").then(|| "11".to_string());

        assert_eq!(
            env_u8_list_first(&["SPEEDS"], &[6], 10, "speed", &ok).unwrap(),
            vec![8, 10]
        );
        assert!(env_u8_list_first(&["SPEEDS"], &[6], 10, "speed", &bad).is_err());
    }

    #[test]
    fn benchmark_formats_are_limited_to_avif_and_webp() {
        let ok = |name: &str| {
            (name == "IMGCONVERT_PLATFORM_BENCHMARK_FORMATS").then(|| "avif,webp,avif".to_string())
        };
        let bad = |name: &str| {
            (name == "IMGCONVERT_PLATFORM_BENCHMARK_FORMATS").then(|| "jpeg".to_string())
        };

        assert_eq!(
            env_benchmark_formats("avif", &ok).unwrap(),
            vec![Format::Avif, Format::WebP]
        );
        assert!(env_benchmark_formats("avif", &bad).is_err());
    }

    #[test]
    fn settings_paths_smoke_override_isolates_all_files_while_reporting_platform_dir() {
        let isolated = std::env::temp_dir().join("imgconvert-smoke-override-unit-test");
        let targets = resolve_settings_paths_smoke_targets(Some(isolated.clone())).unwrap();
        assert!(targets.isolated_override);
        assert_eq!(targets.app_data_dir, isolated);
        assert_eq!(targets.settings_file, isolated.join("settings.json"));
        assert_eq!(targets.backup_file, isolated.join("settings.json.pre-gpui"));
        assert_eq!(targets.instance_lock_file, isolated.join("instance.lock"));
        assert_eq!(
            targets.write_journal_dir,
            isolated.join(write_journal::JOURNAL_DIR_NAME)
        );
        assert!(
            targets
                .platform_app_data_dir
                .to_string_lossy()
                .contains("com.ivmm.imgconvert")
        );
    }
}
