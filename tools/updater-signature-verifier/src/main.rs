// SPDX-License-Identifier: Apache-2.0

//! Verify GPUI updater artifacts with the exact prehashed Minisign streaming
//! and `trusted_comment` rules enforced by `imgconvert-gpui-app-settings`.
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
    let public_key = read_public_key()?;
    let artifact_directory = options
        .bundle_root
        .clone()
        .unwrap_or_else(|| default_artifact_directory(&options.profile));
    let artifacts = updater_artifacts(&artifact_directory)?;

    for artifact in &artifacts {
        verify_artifact(&public_key, artifact, &options)?;
        println!("Verified updater signature: {}", artifact.display());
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
        && profile
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

fn is_valid_semver(value: &str) -> bool {
    let (core, rest) = match value.split_once(['-', '+']) {
        Some((core, rest)) if !rest.is_empty() => (core, Some(rest)),
        Some(_) => return false,
        None => (value, None),
    };
    let mut parts = core.split('.');
    let valid_part = |part: Option<&str>| {
        let Some(part) = part else {
            return false;
        };
        if part.is_empty() || (part.len() > 1 && part.starts_with('0')) {
            return false;
        }
        part.bytes().all(|b| b.is_ascii_digit())
    };
    if !(valid_part(parts.next())
        && valid_part(parts.next())
        && valid_part(parts.next())
        && parts.next().is_none())
    {
        return false;
    }
    if let Some(rest) = rest {
        return rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'));
    }
    true
}

fn read_public_key() -> Result<PublicKey, String> {
    let (label, encoded) = match env::var("IMGCONVERT_UPDATER_PUBKEY") {
        Ok(value) if !value.trim().is_empty() => ("IMGCONVERT_UPDATER_PUBKEY", value),
        _ => (
            "TAURI_UPDATER_PUBKEY",
            env::var("TAURI_UPDATER_PUBKEY").map_err(|_| {
                "IMGCONVERT_UPDATER_PUBKEY or TAURI_UPDATER_PUBKEY is required to verify updater signatures"
                    .to_string()
            })?,
        ),
    };
    let decoded = base64_to_string(&encoded, label)?;
    PublicKey::decode(&decoded)
        .map_err(|error| format!("cannot decode updater public key: {error}"))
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
    let mut chunk = [0u8; 64 * 1024];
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
        verifier.update(&chunk[..count]);
    }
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
    use super::{verify_artifact, Options, PublicKey, DEFAULT_PROFILE, STANDARD};
    use base64::Engine as _;
    use std::{fs, path::PathBuf};

    const PUBLIC_KEY: &str = "untrusted comment: minisign public key: 5453455443474D49\nRWRJTUdDVEVTVG6MOW7KG71wGpFn+Pn4AZq95x0/0P44sF985REuQJ17";
    const PREHASHED_SIGNATURE: &str = "untrusted comment: signature from imgconvert test key\nRURJTUdDVEVTVBUqcw9tgZhNrSpiPvOcNSLHOhK2hmv9Hmxh3nd9hZQ6KSUuBUlLwBVGZVq+/5KvXZHN4cnkNkqaxhWOz8KYFws=\ntrusted comment: timestamp:1792315702\tfile:ImgConvert.AppImage\tversion=99.0.0\ttarget=linux-x86_64\tformat=appimage\nCcD9fSPt4o+asYKYB3UjHMH7odNNfVoOJq3H+VNaROaywUz9rThHhWGgfdDtN0A6PLBRcTh30Jb+U4ADhMnkBQ==";
    const LEGACY_SIGNATURE: &str = "untrusted comment: signature from imgconvert test key\nRWRJTUdDVEVTVP7N0/fUE6liu89+/GaVyWRfjK6Q505Qm6gKKkWg+VZYNhmaz97g3X6x5rmiUP1bYS2jDy+FK5nrfPAL6TOcAww=\ntrusted comment: timestamp:1792315702\tfile:ImgConvert.AppImage\tversion=99.0.0\ttarget=linux-x86_64\tformat=appimage\nVupIs+Zx3iit2zvLMRg0tJ4XR5v3Zierxra8rhPIZ0OMFJtu1XHl00yGITLSIhkYJ5tbby7JkW3J3IPmgKSFDQ==";
    const MISSING_METADATA_SIGNATURE: &str = "untrusted comment: signature from imgconvert test key\nRURJTUdDVEVTVBUqcw9tgZhNrSpiPvOcNSLHOhK2hmv9Hmxh3nd9hZQ6KSUuBUlLwBVGZVq+/5KvXZHN4cnkNkqaxhWOz8KYFws=\ntrusted comment: timestamp:1792315702\tfile:ImgConvert.AppImage\n4+uromZiwdU5Hb4ZZ+pdLtviJ8+IQ30O/fba7nBRvRUYKKeP9sF+nj6GqpBhJBd8QknTUk4WH6gY3WA1bJ4mDQ==";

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
    fn verifies_prehashed_signature_and_trusted_metadata() {
        let directory = temp_test_directory();
        let artifact = directory.join("ImgConvert.AppImage");
        fs::write(&artifact, b"test").unwrap();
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
        fs::write(&artifact, b"changed").unwrap();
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
        fs::write(&artifact, b"test").unwrap();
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
        fs::write(&artifact, b"test").unwrap();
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
