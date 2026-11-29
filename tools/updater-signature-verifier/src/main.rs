// SPDX-License-Identifier: Apache-2.0

//! Verify GPUI Linux AppImage updater artifacts with the exact prehashed
//! Minisign streaming, `trusted_comment`, and ELF target architecture rules
//! enforced by `imgconvert-gpui-app-settings`.
//!
//! Public keys and `.sig` files use an outer base64 wrapper around the
//! Minisign text. Streaming verification (`PublicKey::verify_stream`) rejects
//! legacy non-prehashed (`Ed`) signatures and avoids loading large AppImages
//! into memory.

use base64::{engine::general_purpose::STANDARD, Engine as _};
use minisign_verify::{PublicKey, Signature};
use std::{
    env,
    fs::{self, File},
    io::Read as _,
    path::{Path, PathBuf},
    process,
};

const DEFAULT_PROFILE: &str = "release";
const DEFAULT_BUNDLE_SUBDIR: [&str; 5] = ["apps", "gpui", "target", "release", "bundle"];
// Current direct in-app updater channel targets Linux AppImages only.
const ALLOWED_TARGETS: [&str; 2] = ["linux-x86_64", "linux-aarch64"];

struct Options {
    profile: String,
    bundle_root: Option<PathBuf>,
    expected_version: Option<String>,
    expected_target: Option<String>,
    expected_format: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TrustedMetadata {
    version: String,
    target: String,
    format: String,
}

fn default_artifact_directory(profile: &str) -> PathBuf {
    PathBuf::from(DEFAULT_BUNDLE_SUBDIR[0])
        .join(DEFAULT_BUNDLE_SUBDIR[1])
        .join(DEFAULT_BUNDLE_SUBDIR[2])
        .join(profile)
        .join(DEFAULT_BUNDLE_SUBDIR[4])
        .join("appimage")
}

fn main() {
    if let Err(error) = run() {
        eprintln!("verify-updater-signatures: {error}");
        process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let options = parse_options()?;
    let (key_source, public_key) = read_public_key()?;
    let artifact_directory = options
        .bundle_root
        .clone()
        .unwrap_or_else(|| default_artifact_directory(&options.profile));
    let artifacts = updater_artifacts(&artifact_directory)?;

    for artifact in &artifacts {
        verify_artifact(&public_key, artifact, &options)?;
        println!(
            "Verified updater signature ({key_source}): {}",
            artifact.display()
        );
    }

    Ok(())
}

fn parse_options() -> Result<Options, String> {
    let mut options = Options {
        profile: DEFAULT_PROFILE.to_string(),
        bundle_root: None,
        expected_version: None,
        expected_target: None,
        expected_format: None,
    };

    for argument in env::args().skip(1) {
        if argument == "--" {
            continue;
        }
        if argument == "--help" {
            println!(
                "Usage: verify_updater_signatures [--profile=release] [--bundle-root=PATH] \
                 [--expected-version=SEMVER] [--expected-target=TARGET] [--expected-format=appimage]"
            );
            process::exit(0);
        }
        if let Some(profile) = argument.strip_prefix("--profile=") {
            if !is_safe_profile(profile) {
                return Err(format!("invalid profile: {profile}"));
            }
            options.profile = profile.to_string();
            continue;
        }
        if let Some(bundle_root) = argument.strip_prefix("--bundle-root=") {
            if bundle_root.is_empty() {
                return Err("--bundle-root must not be empty".to_string());
            }
            options.bundle_root = Some(PathBuf::from(bundle_root));
            continue;
        }
        if let Some(version) = argument.strip_prefix("--expected-version=") {
            if !is_valid_semver(version) {
                return Err(format!("invalid --expected-version: {version}"));
            }
            options.expected_version = Some(version.to_string());
            continue;
        }
        if let Some(target) = argument.strip_prefix("--expected-target=") {
            if !ALLOWED_TARGETS.contains(&target) {
                return Err(format!("invalid --expected-target: {target}"));
            }
            options.expected_target = Some(target.to_string());
            continue;
        }
        if let Some(format) = argument.strip_prefix("--expected-format=") {
            if !format.eq_ignore_ascii_case("appimage") {
                return Err(format!("invalid --expected-format: {format}"));
            }
            options.expected_format = Some(format.to_string());
            continue;
        }
        return Err(format!("unknown argument: {argument}"));
    }

    Ok(options)
}

fn is_safe_profile(profile: &str) -> bool {
    !profile.is_empty()
        && !profile.starts_with('.')
        && !profile.contains("..")
        && profile
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

fn is_valid_numeric_ident(ident: &str) -> bool {
    ident == "0"
        || (!ident.is_empty()
            && !ident.starts_with('0')
            && ident.bytes().all(|b| b.is_ascii_digit()))
}

fn is_valid_prerelease(pre: &str) -> bool {
    !pre.is_empty()
        && pre.split('.').all(|ident| {
            if ident.is_empty() {
                return false;
            }
            if ident.bytes().all(|b| b.is_ascii_digit()) {
                return is_valid_numeric_ident(ident);
            }
            ident
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

fn is_valid_build(build: &str) -> bool {
    !build.is_empty()
        && build.split('.').all(|ident| {
            !ident.is_empty()
                && ident
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

/// Validates strict SemVer 2.0.0 syntax (`MAJOR.MINOR.PATCH[-PRERELEASE][+BUILD]`).
fn is_valid_semver(value: &str) -> bool {
    let (without_build, build) = match value.split_once('+') {
        Some((head, tail)) => (head, Some(tail)),
        None => (value, None),
    };
    let (core, pre) = match without_build.split_once('-') {
        Some((head, tail)) => (head, Some(tail)),
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let valid_core = parts.next().is_some_and(is_valid_numeric_ident)
        && parts.next().is_some_and(is_valid_numeric_ident)
        && parts.next().is_some_and(is_valid_numeric_ident)
        && parts.next().is_none();
    if !valid_core {
        return false;
    }
    if let Some(pre) = pre {
        if !is_valid_prerelease(pre) {
            return false;
        }
    }
    if let Some(build) = build {
        if !is_valid_build(build) {
            return false;
        }
    }
    true
}

fn resolve_public_key_env(
    primary: Result<String, env::VarError>,
    legacy: Result<String, env::VarError>,
) -> Result<(&'static str, String), String> {
    match primary {
        Ok(value) => {
            if value.trim().is_empty() {
                return Err(
                    "IMGCONVERT_UPDATER_PUBKEY is set but empty; refusing to fall back to TAURI_UPDATER_PUBKEY"
                        .to_string(),
                );
            }
            Ok(("IMGCONVERT_UPDATER_PUBKEY", value))
        }
        Err(env::VarError::NotUnicode(_)) => Err(
            "IMGCONVERT_UPDATER_PUBKEY is not valid UTF-8; refusing to fall back to TAURI_UPDATER_PUBKEY"
                .to_string(),
        ),
        Err(env::VarError::NotPresent) => match legacy {
            Ok(value) if !value.trim().is_empty() => Ok(("TAURI_UPDATER_PUBKEY", value)),
            Ok(_) => Err("TAURI_UPDATER_PUBKEY is set but empty".to_string()),
            Err(env::VarError::NotUnicode(_)) => {
                Err("TAURI_UPDATER_PUBKEY is not valid UTF-8".to_string())
            }
            Err(env::VarError::NotPresent) => Err(
                "IMGCONVERT_UPDATER_PUBKEY or TAURI_UPDATER_PUBKEY is required to verify updater signatures"
                    .to_string(),
            ),
        },
    }
}

fn read_public_key() -> Result<(&'static str, PublicKey), String> {
    let (label, encoded) = resolve_public_key_env(
        env::var("IMGCONVERT_UPDATER_PUBKEY"),
        env::var("TAURI_UPDATER_PUBKEY"),
    )?;
    let decoded = base64_to_string(&encoded, label)?;
    let key = PublicKey::decode(&decoded)
        .map_err(|error| format!("cannot decode updater public key: {error}"))?;
    Ok((label, key))
}

fn updater_artifacts(directory: &Path) -> Result<Vec<PathBuf>, String> {
    let entries = fs::read_dir(directory).map_err(|error| {
        format!(
            "cannot read updater artifact directory {}: {error}",
            directory.display()
        )
    })?;
    let mut artifacts = Vec::new();

    for entry in entries {
        let entry = entry.map_err(|error| {
            format!(
                "cannot inspect updater artifact directory {}: {error}",
                directory.display()
            )
        })?;
        let file_type = entry.file_type().map_err(|error| {
            format!(
                "cannot inspect updater artifact {}: {error}",
                entry.path().display()
            )
        })?;
        let artifact = entry.path();
        if file_type.is_file()
            && artifact
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(".AppImage"))
        {
            artifacts.push(artifact);
        }
    }

    artifacts.sort();
    if artifacts.len() != 1 {
        return Err(format!(
            "expected exactly one updater AppImage in {}, found {}",
            directory.display(),
            artifacts.len()
        ));
    }
    Ok(artifacts)
}

fn parse_trusted_metadata(trusted_comment: &str) -> Result<TrustedMetadata, String> {
    let mut version: Option<String> = None;
    let mut target: Option<String> = None;
    let mut format: Option<String> = None;

    for token in trusted_comment.split(|c: char| c == ';' || c.is_ascii_whitespace()) {
        let Some((key, value)) = token.split_once('=') else {
            continue;
        };
        if value.is_empty() {
            return Err(format!(
                "updater signature trusted comment has empty value for {key}"
            ));
        }
        let slot = match key {
            "version" => &mut version,
            "target" => &mut target,
            "format" => &mut format,
            _ => continue,
        };
        if slot.replace(value.to_string()).is_some() {
            return Err(format!(
                "updater signature trusted comment duplicates {key}"
            ));
        }
    }

    let version = version
        .ok_or_else(|| "updater signature trusted comment is missing version=".to_string())?;
    let target =
        target.ok_or_else(|| "updater signature trusted comment is missing target=".to_string())?;
    let format =
        format.ok_or_else(|| "updater signature trusted comment is missing format=".to_string())?;
    if !is_valid_semver(&version) {
        return Err(format!(
            "updater signature trusted comment has invalid SemVer version={version}"
        ));
    }
    if !ALLOWED_TARGETS.contains(&target.as_str()) {
        return Err(format!(
            "updater signature trusted comment has unsupported target={target}"
        ));
    }
    if !format.eq_ignore_ascii_case("appimage") {
        return Err(format!(
            "updater signature trusted comment has unsupported format={format}"
        ));
    }
    Ok(TrustedMetadata {
        version,
        target,
        format,
    })
}

fn validate_appimage_header(header: &[u8; 20], target: &str) -> Result<(), String> {
    if &header[..4] != b"\x7fELF" || &header[8..11] != b"AI\x02" {
        return Err("updater artifact is not a type-2 AppImage ELF binary".to_string());
    }
    let expected_machine: u16 = match target {
        "linux-x86_64" => 62,
        "linux-aarch64" => 183,
        _ => return Err(format!("unsupported updater target {target}")),
    };
    let elf_type = u16::from_le_bytes([header[16], header[17]]);
    if header[4..7] != [2, 1, 1] || !matches!(elf_type, 2 | 3) {
        return Err("updater artifact has an invalid 64-bit little-endian ELF header".to_string());
    }
    if header[18..20] != expected_machine.to_le_bytes() {
        return Err(format!(
            "updater artifact ELF architecture does not match signed target {target}"
        ));
    }
    Ok(())
}

fn verify_artifact(
    public_key: &PublicKey,
    artifact: &Path,
    options: &Options,
) -> Result<(), String> {
    let signature_path = PathBuf::from(format!("{}.sig", artifact.display()));
    let encoded_signature = fs::read_to_string(&signature_path).map_err(|error| {
        format!(
            "cannot read updater signature {}: {error}",
            signature_path.display()
        )
    })?;
    let decoded_signature = base64_to_string(&encoded_signature, "updater signature")?;
    let signature = Signature::decode(&decoded_signature).map_err(|error| {
        format!(
            "cannot decode updater signature {}: {error}",
            signature_path.display()
        )
    })?;
    let mut verifier = public_key.verify_stream(&signature).map_err(|error| {
        format!(
            "updater signature must be a valid prehashed signature for {}: {error}",
            artifact.display()
        )
    })?;
    let meta = parse_trusted_metadata(signature.trusted_comment())?;
    if let Some(expected) = &options.expected_version {
        if &meta.version != expected {
            return Err(format!(
                "updater signature version {} does not match expected {expected}",
                meta.version
            ));
        }
    }
    if let Some(expected) = &options.expected_target {
        if &meta.target != expected {
            return Err(format!(
                "updater signature target {} does not match expected {expected}",
                meta.target
            ));
        }
    }
    if let Some(expected) = &options.expected_format {
        if !meta.format.eq_ignore_ascii_case(expected) {
            return Err(format!(
                "updater signature format {} does not match expected {expected}",
                meta.format
            ));
        }
    }

    let mut file = File::open(artifact).map_err(|error| {
        format!(
            "cannot open updater artifact {}: {error}",
            artifact.display()
        )
    })?;
    let mut chunk = vec![0u8; 64 * 1024];
    let mut header = [0u8; 20];
    let mut header_len = 0usize;
    loop {
        let count = file.read(&mut chunk).map_err(|error| {
            format!(
                "cannot read updater artifact {}: {error}",
                artifact.display()
            )
        })?;
        if count == 0 {
            break;
        }
        let slice = &chunk[..count];
        if header_len < header.len() {
            let copy = (header.len() - header_len).min(slice.len());
            header[header_len..header_len + copy].copy_from_slice(&slice[..copy]);
            header_len += copy;
        }
        verifier.update(slice);
    }
    if header_len < header.len() {
        return Err(format!(
            "updater artifact {} is too small to be an AppImage",
            artifact.display()
        ));
    }
    validate_appimage_header(&header, &meta.target)?;
    verifier.finalize().map_err(|error| {
        format!(
            "updater signature does not verify for {}: {error}",
            artifact.display()
        )
    })
}

fn base64_to_string(encoded: &str, label: &str) -> Result<String, String> {
    let decoded = STANDARD
        .decode(encoded.trim())
        .map_err(|error| format!("{label} is not valid base64: {error}"))?;
    String::from_utf8(decoded).map_err(|error| format!("{label} is not UTF-8: {error}"))
}

#[cfg(test)]
mod tests {
    use super::{
        is_safe_profile, is_valid_semver, resolve_public_key_env, verify_artifact, Options,
        PublicKey, DEFAULT_PROFILE, STANDARD,
    };
    use base64::Engine as _;
    use std::{env, fs, path::PathBuf};

    const PUBLIC_KEY: &str = "untrusted comment: minisign public key: 5453455443474D49\nRWRJTUdDVEVTVOQQLGhPqmf3j1Tb7OsnWcTdZB3beQIGxHGQtUYzsz/v";
    const PREHASHED_SIGNATURE: &str = "untrusted comment: signature from imgconvert test key\nRURJTUdDVEVTVIcq7eKBAotfimLt/Lrolh/SJ2iOc1b1qrtqWaccCUGJvpmnlAbD1Ly8wrPvw3BLWmolktt0axpDR4XgMZvNiwk=\ntrusted comment: timestamp:1792315702\tfile:ImgConvert.AppImage\tversion=99.0.0\ttarget=linux-x86_64\tformat=appimage\niswgpSh971riIW+w8nikWA5MOml6o5aovHk/sUs0WsaR0m/+Q05iKrG85zYuNirNCDOodzsrf9F1Vb1X0lBCDw==";
    const LEGACY_SIGNATURE: &str = "untrusted comment: signature from imgconvert test key\nRWRJTUdDVEVTVDzRTI+fRgshCrXG5o1ZfGhituo7yDVoJEJC3QQ2a2WgrTubrrluhnA0S8QttSMYQEuq4Db3eOn8I9wZAQfGmA0=\ntrusted comment: timestamp:1792315702\tfile:ImgConvert.AppImage\tversion=99.0.0\ttarget=linux-x86_64\tformat=appimage\naX3+7sycF+3o2xIzdwA5Oa9HoCy5J6yLIwumv59nKnGCQH7+LozBH4UAQCnROsg573+Jy5jO0P2IDYEopnNZDg==";
    const MISSING_METADATA_SIGNATURE: &str = "untrusted comment: signature from imgconvert test key\nRURJTUdDVEVTVIcq7eKBAotfimLt/Lrolh/SJ2iOc1b1qrtqWaccCUGJvpmnlAbD1Ly8wrPvw3BLWmolktt0axpDR4XgMZvNiwk=\ntrusted comment: timestamp:1792315702\tfile:ImgConvert.AppImage\ntPnT91ZG/qTJlIayAYXh4Shr8O/+BQBE+Z8d6VCoNkAvuGLeTmvwFdkfOhY6JqdsvNOESnegDMHdHJ/0/gUhAQ==";
    const ARM_SIGNED_AS_X86_SIGNATURE: &str = "untrusted comment: signature from imgconvert test key\nRURJTUdDVEVTVACGO8I7o4r90hZUhcuwF7/2H95u1ae65JUFc9JEG5F/7PgTHuy+3JBO1iuMTknV1sL15WgqeJVk3nua9JFiIAg=\ntrusted comment: timestamp:1792315702\tfile:ImgConvert.AppImage\tversion=99.0.0\ttarget=linux-x86_64\tformat=appimage\nDBP2Hs1pqo4bjorTCFIuBCzbatt4eynF6p+PaLQV0YpyXaBtCQxzrJ2KWme2sWNW54vvLFDlNEbOaQ2bShIOBQ==";

    fn synthetic_appimage(machine: u16) -> Vec<u8> {
        let mut hdr = vec![0u8; 24];
        hdr[0..4].copy_from_slice(b"\x7fELF");
        hdr[4..7].copy_from_slice(&[2, 1, 1]);
        hdr[8..11].copy_from_slice(b"AI\x02");
        hdr[16..18].copy_from_slice(&2u16.to_le_bytes());
        hdr[18..20].copy_from_slice(&machine.to_le_bytes());
        hdr
    }

    fn default_options() -> Options {
        Options {
            profile: DEFAULT_PROFILE.to_string(),
            bundle_root: None,
            expected_version: None,
            expected_target: None,
            expected_format: None,
        }
    }

    #[test]
    fn verifies_prehashed_signature_trusted_metadata_and_elf_target() {
        let directory = temp_test_directory();
        let artifact = directory.join("ImgConvert.AppImage");
        fs::write(&artifact, synthetic_appimage(62)).unwrap();
        fs::write(
            format!("{}.sig", artifact.display()),
            STANDARD.encode(PREHASHED_SIGNATURE),
        )
        .unwrap();
        let public_key = PublicKey::decode(PUBLIC_KEY).unwrap();
        let mut options = default_options();
        options.expected_version = Some("99.0.0".to_string());
        options.expected_target = Some("linux-x86_64".to_string());
        options.expected_format = Some("appimage".to_string());

        verify_artifact(&public_key, &artifact, &options).unwrap();
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn rejects_a_changed_updater_artifact() {
        let directory = temp_test_directory();
        let artifact = directory.join("ImgConvert.AppImage");
        let mut tampered = synthetic_appimage(62);
        tampered[23] ^= 1;
        fs::write(&artifact, tampered).unwrap();
        fs::write(
            format!("{}.sig", artifact.display()),
            STANDARD.encode(PREHASHED_SIGNATURE),
        )
        .unwrap();
        let public_key = PublicKey::decode(PUBLIC_KEY).unwrap();

        let error = verify_artifact(&public_key, &artifact, &default_options()).unwrap_err();

        assert!(error.contains("does not verify"), "{error}");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn rejects_legacy_non_prehashed_signature() {
        let directory = temp_test_directory();
        let artifact = directory.join("ImgConvert.AppImage");
        fs::write(&artifact, synthetic_appimage(62)).unwrap();
        fs::write(
            format!("{}.sig", artifact.display()),
            STANDARD.encode(LEGACY_SIGNATURE),
        )
        .unwrap();
        let public_key = PublicKey::decode(PUBLIC_KEY).unwrap();

        let error = verify_artifact(&public_key, &artifact, &default_options()).unwrap_err();

        assert!(error.contains("prehashed"), "{error}");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn rejects_missing_or_mismatched_trusted_comment_metadata() {
        let directory = temp_test_directory();
        let artifact = directory.join("ImgConvert.AppImage");
        fs::write(&artifact, synthetic_appimage(62)).unwrap();
        let public_key = PublicKey::decode(PUBLIC_KEY).unwrap();

        fs::write(
            format!("{}.sig", artifact.display()),
            STANDARD.encode(MISSING_METADATA_SIGNATURE),
        )
        .unwrap();
        let error = verify_artifact(&public_key, &artifact, &default_options()).unwrap_err();
        assert!(error.contains("missing version="), "{error}");

        fs::write(
            format!("{}.sig", artifact.display()),
            STANDARD.encode(PREHASHED_SIGNATURE),
        )
        .unwrap();
        let mut options = default_options();
        options.expected_version = Some("99.0.1".to_string());
        let error = verify_artifact(&public_key, &artifact, &options).unwrap_err();
        assert!(error.contains("does not match expected 99.0.1"), "{error}");

        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn rejects_aarch64_binary_signed_with_x86_64_target() {
        let directory = temp_test_directory();
        let artifact = directory.join("ImgConvert.AppImage");
        fs::write(&artifact, synthetic_appimage(183)).unwrap();
        fs::write(
            format!("{}.sig", artifact.display()),
            STANDARD.encode(ARM_SIGNED_AS_X86_SIGNATURE),
        )
        .unwrap();
        let public_key = PublicKey::decode(PUBLIC_KEY).unwrap();

        let error = verify_artifact(&public_key, &artifact, &default_options()).unwrap_err();
        assert!(error.contains("ELF architecture does not match"), "{error}");
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn rejects_traversal_profiles_malformed_semver_and_empty_primary_pubkey_env() {
        assert!(is_safe_profile("release"));
        assert!(is_safe_profile("release-lto_1"));
        assert!(!is_safe_profile("."));
        assert!(!is_safe_profile(".."));
        assert!(!is_safe_profile(".hidden"));
        assert!(!is_safe_profile("a..b"));

        assert!(is_valid_semver("0.4.0-alpha.1"));
        assert!(is_valid_semver("1.2.3+build.45"));
        assert!(!is_valid_semver("1.2.3-+"));
        assert!(!is_valid_semver("1.2.3-.."));
        assert!(!is_valid_semver("1.2.3-01"));
        assert!(!is_valid_semver("1.2.3+"));

        // Explicit empty IMGCONVERT_UPDATER_PUBKEY must fail closed, never fall back.
        let err = resolve_public_key_env(Ok("   ".to_string()), Ok("legacy-key".to_string()))
            .unwrap_err();
        assert!(err.contains("refusing to fall back"), "{err}");

        // Only NotPresent falls back to legacy TAURI_UPDATER_PUBKEY.
        let (label, val) =
            resolve_public_key_env(Err(env::VarError::NotPresent), Ok("legacy-key".to_string()))
                .unwrap();
        assert_eq!(label, "TAURI_UPDATER_PUBKEY");
        assert_eq!(val, "legacy-key");
    }

    fn temp_test_directory() -> PathBuf {
        let directory = std::env::temp_dir().join(format!(
            "imgconvert-verify-updater-signatures-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&directory).unwrap();
        directory
    }
}
