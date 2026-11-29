// SPDX-License-Identifier: Apache-2.0
// Copyright (C) 2026 ImgConvert contributors

//! Direct AppImage updater. No production configuration is implicit. Endpoint
//! and package URLs are pinned to the GitHub release host allowlist across
//! every redirect hop, downloads stream directly into a non-executable temp
//! file in the target directory while feeding prehashed Minisign verification,
//! and `trusted_comment` binds version, target architecture, and format before
//! atomic replacement.

use super::{Driver, Offer, UpdateError, VerifiedPackage};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use cargo_packager_updater::{
    RemoteRelease, UpdateFormat,
    reqwest::{self, blocking::Client, redirect},
    semver::Version,
    url::Url,
};
use minisign_verify::{PublicKey, Signature};
use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use std::time::{Duration, Instant};

const MANIFEST_LIMIT: u64 = 1024 * 1024;
const PACKAGE_LIMIT: u64 = 512 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const READ_TIMEOUT: Duration = Duration::from_mins(1);
const MANIFEST_TOTAL_TIMEOUT: Duration = Duration::from_mins(1);
const PACKAGE_TOTAL_TIMEOUT: Duration = Duration::from_mins(30);

const ALLOWED_UPDATE_HOSTS: &[&str] = &[
    "github.com",
    "api.github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TransportPolicy {
    Strict,
    #[cfg(test)]
    Loopback,
}

impl TransportPolicy {
    fn https_only(self) -> bool {
        matches!(self, Self::Strict)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TrustedMetadata {
    version: String,
    target: String,
    format: String,
}

struct ClientDriver {
    endpoint: Url,
    key: PublicKey,
    executable: PathBuf,
    transport: TransportPolicy,
}

pub(super) fn configured_driver() -> Option<Arc<dyn Driver>> {
    if option_env!("IMGCONVERT_DISABLE_UPDATER") == Some("1") || !cfg!(target_os = "linux") {
        return None;
    }
    let endpoint: Url = option_env!("IMGCONVERT_UPDATER_ENDPOINT")?.parse().ok()?;
    if validate_endpoint_url(&endpoint).is_err() {
        return None;
    }
    let key = decode(option_env!("IMGCONVERT_UPDATER_PUBKEY")?).ok()?;
    let key = PublicKey::decode(&key).ok()?;
    let executable = PathBuf::from(std::env::var_os("APPIMAGE")?);
    let app_dir = PathBuf::from(std::env::var_os("APPDIR")?);
    let canonical_app_dir = std::fs::canonicalize(app_dir).ok()?;
    let canonical_exe = std::fs::canonicalize(std::env::current_exe().ok()?).ok()?;
    if !canonical_exe.starts_with(&canonical_app_dir)
        || ensure_regular_executable(&executable).is_err()
    {
        return None;
    }
    Some(Arc::new(ClientDriver {
        endpoint,
        key,
        executable,
        transport: TransportPolicy::Strict,
    }))
}

fn is_allowed_update_host(host: &str) -> bool {
    ALLOWED_UPDATE_HOSTS
        .iter()
        .any(|allowed| host.eq_ignore_ascii_case(allowed))
}

fn validate_endpoint_url(url: &Url) -> Result<(), UpdateError> {
    validate_update_url(url, TransportPolicy::Strict)?;
    if url.query().is_some() || !url.path().ends_with("/latest-v2.json") {
        return Err(UpdateError::InvalidUrl);
    }
    Ok(())
}

fn validate_update_url(url: &Url, policy: TransportPolicy) -> Result<(), UpdateError> {
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err(UpdateError::InvalidUrl);
    }
    let Some(host) = url.host_str() else {
        return Err(UpdateError::InvalidUrl);
    };
    match policy {
        TransportPolicy::Strict => {
            if url.scheme() != "https" || url.port().is_some() || !is_allowed_update_host(host) {
                return Err(UpdateError::InvalidUrl);
            }
        }
        #[cfg(test)]
        TransportPolicy::Loopback => {
            if url.scheme() != "http" || !matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
                return Err(UpdateError::InvalidUrl);
            }
        }
    }
    Ok(())
}

fn ensure_regular_executable(path: &Path) -> Result<std::fs::Metadata, UpdateError> {
    if !path.is_absolute() || path.parent().is_none() {
        return Err(UpdateError::InstallTarget);
    }
    let meta = std::fs::symlink_metadata(path).map_err(|_| UpdateError::InstallTarget)?;
    let file_type = meta.file_type();
    if file_type.is_symlink() || !file_type.is_file() {
        return Err(UpdateError::InstallTarget);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
        if meta.permissions().mode() & 0o111 == 0 {
            return Err(UpdateError::InstallTarget);
        }
        let mut file = std::fs::File::open(path).map_err(|_| UpdateError::InstallTarget)?;
        let opened = file.metadata().map_err(|_| UpdateError::InstallTarget)?;
        // Confirm the opened descriptor matches the non-symlink target inspected
        // by `symlink_metadata`, and verify it is a real host-arch type-2 AppImage
        // rather than an arbitrary user file injected via `$APPIMAGE`.
        if opened.dev() != meta.dev() || opened.ino() != meta.ino() {
            return Err(UpdateError::InstallTarget);
        }
        let mut header = [0u8; 20];
        file.read_exact(&mut header)
            .map_err(|_| UpdateError::InstallTarget)?;
        validate_appimage_header(&header).map_err(|_| UpdateError::InstallTarget)?;
    }
    Ok(meta)
}

fn decode(value: &str) -> Result<String, UpdateError> {
    let raw = STANDARD
        .decode(value.trim())
        .map_err(|_| UpdateError::Signature)?;
    String::from_utf8(raw).map_err(|_| UpdateError::Signature)
}

fn host_target() -> String {
    format!("linux-{}", std::env::consts::ARCH)
}

fn current_version() -> Result<Version, UpdateError> {
    Version::parse(env!("CARGO_PKG_VERSION")).map_err(|_| UpdateError::Manifest)
}

fn parse_trusted_metadata(trusted_comment: &str) -> Result<TrustedMetadata, UpdateError> {
    let mut version: Option<String> = None;
    let mut target: Option<String> = None;
    let mut format: Option<String> = None;

    for token in trusted_comment.split(|c: char| c == ';' || c.is_ascii_whitespace()) {
        let Some((key, value)) = token.split_once('=') else {
            continue;
        };
        if value.is_empty() {
            return Err(UpdateError::Metadata);
        }
        let slot = match key {
            "version" => &mut version,
            "target" => &mut target,
            "format" => &mut format,
            _ => continue,
        };
        if slot.replace(value.to_string()).is_some() {
            return Err(UpdateError::Metadata);
        }
    }

    Ok(TrustedMetadata {
        version: version.ok_or(UpdateError::Metadata)?,
        target: target.ok_or(UpdateError::Metadata)?,
        format: format.ok_or(UpdateError::Metadata)?,
    })
}

fn validate_trusted_metadata(
    signature: &Signature,
    advertised_version: &str,
    expected_target: &str,
    installed_version: &Version,
) -> Result<(), UpdateError> {
    let meta = parse_trusted_metadata(signature.trusted_comment())?;
    let signed_version = Version::parse(&meta.version).map_err(|_| UpdateError::Metadata)?;
    let offer_version = Version::parse(advertised_version).map_err(|_| UpdateError::Metadata)?;
    if meta.version != advertised_version || signed_version != offer_version {
        return Err(UpdateError::Metadata);
    }
    if signed_version <= *installed_version {
        return Err(UpdateError::Metadata);
    }
    if meta.target != expected_target {
        return Err(UpdateError::Metadata);
    }
    if !meta.format.eq_ignore_ascii_case("appimage") {
        return Err(UpdateError::Metadata);
    }
    Ok(())
}

fn validate_appimage_header(header: &[u8; 20]) -> Result<(), UpdateError> {
    // Raw type-2 AppImage, never a tarball or an arbitrary signed file.
    if &header[..4] != b"\x7fELF" || &header[8..11] != b"AI\x02" {
        return Err(UpdateError::PackageFormat);
    }
    let machine: u16 = match std::env::consts::ARCH {
        "x86_64" => 62,
        "aarch64" => 183,
        _ => return Err(UpdateError::PackageFormat),
    };
    let elf_type = u16::from_le_bytes([header[16], header[17]]);
    // Require 64-bit little-endian ELF v1 executable/PIE matching host e_machine.
    if header[4..7] != [2, 1, 1]
        || !matches!(elf_type, 2 | 3)
        || header[18..20] != machine.to_le_bytes()
    {
        return Err(UpdateError::PackageFormat);
    }
    Ok(())
}

fn build_http_client(
    policy: TransportPolicy,
    read_timeout: Duration,
) -> Result<Client, UpdateError> {
    let redirect_policy = redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECTS {
            return attempt.error("too many redirects");
        }
        if validate_update_url(attempt.url(), policy).is_err() {
            return attempt.error("redirect target is not an allowed update host");
        }
        attempt.follow()
    });
    // In reqwest's blocking client, `connect_timeout` bounds TCP/TLS setup and
    // `timeout` bounds waiting for headers plus each `Response::read` chunk via
    // `thread::park_timeout` (without imposing a fixed wall-clock cap across an
    // entire 512 MiB package stream).
    Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(read_timeout)
        .https_only(policy.https_only())
        .redirect(redirect_policy)
        .build()
        .map_err(|_| UpdateError::Network)
}

fn map_request_error(error: &reqwest::Error) -> UpdateError {
    if error.is_redirect() {
        UpdateError::InvalidUrl
    } else {
        UpdateError::Network
    }
}

fn send_validated_get(
    url: Url,
    policy: TransportPolicy,
    read_timeout: Duration,
) -> Result<Option<reqwest::blocking::Response>, UpdateError> {
    validate_update_url(&url, policy)?;
    let client = build_http_client(policy, read_timeout)?;
    let response = client
        .get(url)
        .send()
        .map_err(|error| map_request_error(&error))?
        .error_for_status()
        .map_err(|_| UpdateError::Network)?;
    validate_update_url(response.url(), policy)?;
    if response.status().as_u16() == 204 {
        return Ok(None);
    }
    Ok(Some(response))
}

fn bounded_manifest_get(url: Url, policy: TransportPolicy) -> Result<Option<Vec<u8>>, UpdateError> {
    let deadline = Instant::now() + MANIFEST_TOTAL_TIMEOUT;
    let Some(response) = send_validated_get(url, policy, READ_TIMEOUT)? else {
        return Ok(None);
    };
    if response
        .content_length()
        .is_some_and(|n| n > MANIFEST_LIMIT)
    {
        return Err(UpdateError::TooLarge);
    }
    let mut source = response.take(MANIFEST_LIMIT + 1);
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        if Instant::now() > deadline {
            return Err(UpdateError::Network);
        }
        let count = source.read(&mut chunk).map_err(|_| UpdateError::Network)?;
        if count == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..count]);
        if bytes.len() as u64 > MANIFEST_LIMIT {
            return Err(UpdateError::TooLarge);
        }
    }
    Ok(Some(bytes))
}

impl ClientDriver {
    fn evaluate_manifest(
        &self,
        manifest: serde_json::Value,
        validate_host: impl FnOnce(&serde_json::Value) -> Result<(), UpdateError>,
    ) -> Result<Option<Offer>, UpdateError> {
        validate_host(&manifest)?;
        let release: RemoteRelease =
            serde_json::from_value(manifest).map_err(|_| UpdateError::Manifest)?;
        let installed = current_version()?;
        if release.version <= installed {
            return Ok(None);
        }
        let target = host_target();
        let format = release.format(&target).map_err(|_| UpdateError::Manifest)?;
        if !matches!(format, UpdateFormat::AppImage) {
            return Err(UpdateError::PackageFormat);
        }
        let url = release
            .download_url(&target)
            .map_err(|_| UpdateError::Manifest)?
            .clone();
        validate_update_url(&url, self.transport)?;
        let encoded_signature = release
            .signature(&target)
            .map_err(|_| UpdateError::Signature)?
            .clone();
        let signature =
            Signature::decode(&decode(&encoded_signature)?).map_err(|_| UpdateError::Signature)?;
        // Fail closed before offering an update if the key ID mismatches or the
        // manifest carries a legacy non-prehashed (`Ed` / `RW`) signature.
        let _ = self
            .key
            .verify_stream(&signature)
            .map_err(|_| UpdateError::Signature)?;
        validate_trusted_metadata(
            &signature,
            &release.version.to_string(),
            &target,
            &installed,
        )?;
        Ok(Some(Offer {
            version: release.version.to_string(),
            notes: release.notes.clone().unwrap_or_default(),
            url: url.to_string(),
            signature: encoded_signature,
        }))
    }
}

impl Driver for ClientDriver {
    fn check(&self) -> Result<Option<Offer>, UpdateError> {
        let Some(bytes) = bounded_manifest_get(self.endpoint.clone(), self.transport)? else {
            return Ok(None);
        };
        let manifest: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|_| UpdateError::Manifest)?;
        self.evaluate_manifest(manifest, |manifest| {
            imgconvert_platform::update_policy::validate_on_host(manifest)
                .map_err(|_| UpdateError::Manifest)
        })
    }

    fn download(
        &self,
        offer: &Offer,
        progress: &AtomicU64,
    ) -> Result<VerifiedPackage, UpdateError> {
        let url: Url = offer.url.parse().map_err(|_| UpdateError::InvalidUrl)?;
        validate_update_url(&url, self.transport)?;
        ensure_regular_executable(&self.executable)?;
        let parent = self.executable.parent().ok_or(UpdateError::InstallTarget)?;

        let signature =
            Signature::decode(&decode(&offer.signature)?).map_err(|_| UpdateError::Signature)?;
        let mut verifier = self
            .key
            .verify_stream(&signature)
            .map_err(|_| UpdateError::Signature)?;
        let installed = current_version()?;
        validate_trusted_metadata(&signature, &offer.version, &host_target(), &installed)?;

        let response =
            send_validated_get(url, self.transport, READ_TIMEOUT)?.ok_or(UpdateError::Network)?;
        if response.content_length().is_some_and(|n| n > PACKAGE_LIMIT) {
            return Err(UpdateError::TooLarge);
        }

        // Stream directly into a non-executable temp file in the destination
        // directory (zero 512 MiB RAM buffering). Dropping `staged` on any
        // error removes the unverified file automatically.
        let mut staged =
            tempfile::NamedTempFile::new_in(parent).map_err(|_| UpdateError::InstallIo)?;
        let deadline = Instant::now() + PACKAGE_TOTAL_TIMEOUT;
        let mut source = response.take(PACKAGE_LIMIT + 1);
        let mut chunk = vec![0u8; 64 * 1024];
        let mut header = [0u8; 20];
        let mut header_len = 0usize;
        let mut header_checked = false;
        let mut total = 0u64;

        loop {
            if Instant::now() > deadline {
                return Err(UpdateError::Network);
            }
            let count = source.read(&mut chunk).map_err(|_| UpdateError::Network)?;
            if count == 0 {
                break;
            }
            total = total.saturating_add(count as u64);
            if total > PACKAGE_LIMIT {
                return Err(UpdateError::TooLarge);
            }
            let slice = &chunk[..count];
            if header_len < header.len() {
                let copy = (header.len() - header_len).min(slice.len());
                header[header_len..header_len + copy].copy_from_slice(&slice[..copy]);
                header_len += copy;
            }
            if header_len == header.len() && !header_checked {
                validate_appimage_header(&header)?;
                header_checked = true;
            }
            verifier.update(slice);
            staged
                .write_all(slice)
                .map_err(|_| UpdateError::InstallIo)?;
            progress.store(total, Ordering::Relaxed);
        }

        if !header_checked {
            return Err(UpdateError::PackageFormat);
        }
        // `minisign-verify` authenticates both the Blake2b-512 payload digest
        // and the Ed25519 global signature over `signature || trusted_comment`,
        // binding the metadata checked by `validate_trusted_metadata`.
        verifier.finalize().map_err(|_| UpdateError::Signature)?;
        staged.flush().map_err(|_| UpdateError::InstallIo)?;
        staged
            .as_file()
            .sync_all()
            .map_err(|_| UpdateError::InstallIo)?;
        Ok(VerifiedPackage::staged(staged, total))
    }

    fn install(&self, package: VerifiedPackage) -> Result<(), UpdateError> {
        // Linux replacement uses rename over a fully synced file in the same
        // directory. Re-verify `symlink_metadata`, executable mode, and
        // AppImage header right before persisting, and sanitize permissions to
        // strip any group/world write bits while guaranteeing owner execute.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;

            let meta = ensure_regular_executable(&self.executable)?;
            let parent = self.executable.parent().ok_or(UpdateError::InstallTarget)?;
            let safe_mode = (meta.permissions().mode() & 0o755) | 0o700;
            let staged = package.into_staged();
            staged
                .as_file()
                .set_permissions(std::fs::Permissions::from_mode(safe_mode))
                .map_err(|_| UpdateError::InstallIo)?;
            staged
                .as_file()
                .sync_all()
                .map_err(|_| UpdateError::InstallIo)?;
            staged
                .persist(&self.executable)
                .map_err(|_| UpdateError::InstallIo)?;
            if let Ok(dir) = std::fs::File::open(parent) {
                let _ = dir.sync_all();
            }
            Ok(())
        }
        #[cfg(not(unix))]
        {
            let _ = package;
            Err(UpdateError::InstallTarget)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    const TEST_VERSION: &str = "99.0.0";

    fn server(bytes: Vec<u8>, declared: Option<u64>) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let worker = thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            let mut stream = loop {
                if let Ok((stream, _)) = listener.accept() {
                    break stream;
                }
                assert!(
                    std::time::Instant::now() < deadline,
                    "test server not contacted"
                );
                thread::sleep(Duration::from_millis(5));
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = [0; 2048];
            let _ = stream.read(&mut request).unwrap();
            write!(stream, "HTTP/1.1 200 OK\r\n").unwrap();
            if let Some(length) = declared {
                write!(stream, "Content-Length: {length}\r\n").unwrap();
            }
            write!(stream, "Connection: close\r\n\r\n").unwrap();
            let _ = stream.write_all(&bytes);
        });
        (format!("http://{address}/package"), worker)
    }

    fn redirect_server(location: String) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let worker = thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            let mut stream = loop {
                if let Ok((stream, _)) = listener.accept() {
                    break stream;
                }
                assert!(
                    std::time::Instant::now() < deadline,
                    "redirect test server not contacted"
                );
                thread::sleep(Duration::from_millis(5));
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = [0; 2048];
            let _ = stream.read(&mut request).unwrap();
            write!(
                stream,
                "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
        });
        (format!("http://{address}/redirect"), worker)
    }

    fn fixture() -> (&'static [u8], &'static str) {
        if cfg!(target_arch = "aarch64") {
            (
                include_bytes!("../tests/fixtures/aarch64.bin"),
                include_str!("../tests/fixtures/aarch64.bin.sig"),
            )
        } else {
            (
                include_bytes!("../tests/fixtures/x86_64.bin"),
                include_str!("../tests/fixtures/x86_64.bin.sig"),
            )
        }
    }

    fn other_arch_fixture() -> (&'static [u8], &'static str) {
        if cfg!(target_arch = "aarch64") {
            (
                include_bytes!("../tests/fixtures/x86_64.bin"),
                include_str!("../tests/fixtures/x86_64.bin.sig"),
            )
        } else {
            (
                include_bytes!("../tests/fixtures/aarch64.bin"),
                include_str!("../tests/fixtures/aarch64.bin.sig"),
            )
        }
    }

    fn driver(path: PathBuf) -> ClientDriver {
        ClientDriver {
            endpoint:
                "https://github.com/yeagoo/imgconvert/releases/latest/download/latest-v2.json"
                    .parse()
                    .unwrap(),
            key: PublicKey::decode(
                &decode(include_str!("../tests/fixtures/test-key.pub")).unwrap(),
            )
            .unwrap(),
            executable: path,
            transport: TransportPolicy::Loopback,
        }
    }

    fn temp_entries(dir: &Path) -> Vec<PathBuf> {
        std::fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect()
    }

    fn write_existing_appimage(path: &Path, mode: u32) -> Vec<u8> {
        let (package, _) = fixture();
        let mut old = package.to_vec();
        old[30] ^= 0xff;
        std::fs::write(path, &old).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        }
        #[cfg(not(unix))]
        let _ = mode;
        old
    }

    #[test]
    fn streams_and_verifies_prehashed_signature_before_atomic_install() {
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("ImgConvert.AppImage");
        let old = write_existing_appimage(&executable, 0o755);
        let driver = driver(executable.clone());
        let (package, signature) = fixture();
        let (url, server) = server(package.to_vec(), None);
        let offer = Offer {
            version: TEST_VERSION.into(),
            notes: String::new(),
            url,
            signature: signature.into(),
        };
        let progress = AtomicU64::new(0);
        let verified = driver.download(&offer, &progress).unwrap();
        assert_eq!(progress.load(Ordering::Relaxed), package.len() as u64);
        assert_eq!(verified.byte_len(), package.len() as u64);
        assert_eq!(std::fs::read(&executable).unwrap(), old);
        #[cfg(unix)]
        {
            driver.install(verified).unwrap();
            assert_eq!(std::fs::read(&executable).unwrap(), package);
            assert_eq!(temp_entries(dir.path()), vec![executable]);
        }
        server.join().unwrap();
    }

    #[test]
    fn tampered_download_is_rejected_and_cleans_up_staged_file() {
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("ImgConvert.AppImage");
        let old = write_existing_appimage(&executable, 0o755);
        let driver = driver(executable.clone());
        let (package, signature) = fixture();
        let mut corrupt = package.to_vec();
        corrupt[30] ^= 1;
        let (url, server) = server(corrupt, None);
        let offer = Offer {
            version: TEST_VERSION.into(),
            notes: String::new(),
            url,
            signature: signature.into(),
        };
        assert_eq!(
            driver.download(&offer, &AtomicU64::new(0)).err(),
            Some(UpdateError::Signature)
        );
        assert_eq!(std::fs::read(&executable).unwrap(), old);
        assert_eq!(temp_entries(dir.path()), vec![executable]);
        server.join().unwrap();
    }

    fn legacy_fixture_sig() -> &'static str {
        if cfg!(target_arch = "aarch64") {
            include_str!("../tests/fixtures/aarch64.legacy.bin.sig")
        } else {
            include_str!("../tests/fixtures/x86_64.legacy.bin.sig")
        }
    }

    #[test]
    fn legacy_non_prehashed_signature_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("ImgConvert.AppImage");
        write_existing_appimage(&executable, 0o755);
        let driver = driver(executable);
        let offer = Offer {
            version: TEST_VERSION.into(),
            notes: String::new(),
            url: "http://127.0.0.1:9/unused".into(),
            signature: legacy_fixture_sig().into(),
        };
        assert_eq!(
            driver.download(&offer, &AtomicU64::new(0)).err(),
            Some(UpdateError::Signature)
        );
    }

    #[test]
    fn check_accepts_prehashed_manifest_and_rejects_legacy_or_mismatched_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("ImgConvert.AppImage");
        write_existing_appimage(&executable, 0o755);
        let (_, valid_sig) = fixture();
        let target = host_target();

        let make_manifest = |version: &str, sig: &str| {
            serde_json::json!({
                "version": version,
                "notes": "Security release",
                "minimum_system_version": { "linux": "0" },
                "platforms": {
                    target.clone(): {
                        "url": "http://127.0.0.1:9/ImgConvert.AppImage",
                        "signature": sig.trim(),
                        "format": "appimage"
                    }
                }
            })
            .to_string()
            .into_bytes()
        };

        let check_served = |client: &ClientDriver, body: Vec<u8>| {
            let (url, handle) = server(body, None);
            let bytes = bounded_manifest_get(url.parse().unwrap(), client.transport)
                .unwrap()
                .unwrap();
            handle.join().unwrap();
            let manifest: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            client.evaluate_manifest(manifest, |manifest| {
                imgconvert_platform::update_policy::validate(manifest, "linux", "6.8.0", true)
                    .map_err(|_| UpdateError::Manifest)
            })
        };

        let client = driver(executable);

        // Valid prehashed manifest returns an Offer.
        let offer = check_served(&client, make_manifest(TEST_VERSION, valid_sig))
            .unwrap()
            .expect("expected offer");
        assert_eq!(offer.version, TEST_VERSION);
        assert_eq!(offer.notes, "Security release");

        // Manifest matching current package version returns Ok(None).
        assert!(
            check_served(&client, make_manifest(env!("CARGO_PKG_VERSION"), valid_sig))
                .unwrap()
                .is_none()
        );

        // Manifest carrying a legacy non-prehashed signature is rejected during check.
        assert_eq!(
            check_served(&client, make_manifest(TEST_VERSION, legacy_fixture_sig())).err(),
            Some(UpdateError::Signature)
        );

        // Manifest whose advertised version disagrees with signed trusted_comment is rejected.
        assert_eq!(
            check_served(&client, make_manifest("99.0.1", valid_sig)).err(),
            Some(UpdateError::Metadata)
        );
    }

    #[test]
    fn valid_signature_for_another_architecture_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("ImgConvert.AppImage");
        let old = write_existing_appimage(&executable, 0o755);
        let driver = driver(executable.clone());
        let (_, signature) = other_arch_fixture();
        let offer = Offer {
            version: TEST_VERSION.into(),
            notes: String::new(),
            url: "http://127.0.0.1:9/unused".into(),
            signature: signature.into(),
        };
        // Rejected by signed trusted_comment target binding before downloading.
        assert_eq!(
            driver.download(&offer, &AtomicU64::new(0)).err(),
            Some(UpdateError::Metadata)
        );
        assert_eq!(std::fs::read(&executable).unwrap(), old);
    }

    #[test]
    fn wrong_elf_architecture_header_is_rejected_independently() {
        let (other_package, _) = other_arch_fixture();
        let header: [u8; 20] = other_package[..20].try_into().unwrap();
        assert_eq!(
            validate_appimage_header(&header),
            Err(UpdateError::PackageFormat)
        );
        let mut not_appimage = header;
        not_appimage[8..11].copy_from_slice(b"NOPE"[..3].as_ref());
        assert_eq!(
            validate_appimage_header(&not_appimage),
            Err(UpdateError::PackageFormat)
        );
    }

    #[test]
    fn trusted_comment_blocks_downgrade_mismatch_and_duplicate_fields() {
        let (_, encoded) = fixture();
        let signature = Signature::decode(&decode(encoded).unwrap()).unwrap();
        let target = host_target();
        let current = Version::parse("0.4.0-alpha.1").unwrap();

        // Exact match above current version passes.
        assert_eq!(
            validate_trusted_metadata(&signature, TEST_VERSION, &target, &current),
            Ok(())
        );
        // Same-version or downgrade replay is rejected.
        let same_or_newer = Version::parse(TEST_VERSION).unwrap();
        assert_eq!(
            validate_trusted_metadata(&signature, TEST_VERSION, &target, &same_or_newer),
            Err(UpdateError::Metadata)
        );
        // Advertised version differing from signed version is rejected.
        assert_eq!(
            validate_trusted_metadata(&signature, "99.0.1", &target, &current),
            Err(UpdateError::Metadata)
        );
        // Target mismatch is rejected.
        assert_eq!(
            validate_trusted_metadata(&signature, TEST_VERSION, "linux-riscv64", &current),
            Err(UpdateError::Metadata)
        );
        // Duplicate or missing tokens in trusted_comment are rejected.
        assert_eq!(
            parse_trusted_metadata(
                "version=99.0.0;version=99.0.1;target=linux-aarch64;format=appimage"
            ),
            Err(UpdateError::Metadata)
        );
        assert_eq!(
            parse_trusted_metadata("version=99.0.0;target=linux-aarch64"),
            Err(UpdateError::Metadata)
        );
    }

    #[test]
    fn strict_url_policy_enforces_github_allowlist_https_and_clean_urls() {
        for allowed in [
            "https://github.com/yeagoo/imgconvert/releases/download/v0.4.1/ImgConvert.AppImage",
            "https://api.github.com/repos/yeagoo/imgconvert/releases/assets/123",
            "https://objects.githubusercontent.com/github-production-release-asset/1?sig=abc",
            "https://release-assets.githubusercontent.com/github-production-release-asset/1?jwt=xyz",
        ] {
            let parsed: Url = allowed.parse().unwrap();
            assert_eq!(
                validate_update_url(&parsed, TransportPolicy::Strict),
                Ok(()),
                "{allowed}"
            );
        }

        for rejected in [
            "http://github.com/yeagoo/imgconvert/releases/download/v0.4.1/ImgConvert.AppImage",
            "https://evil.example/ImgConvert.AppImage",
            "https://github.com.evil.example/ImgConvert.AppImage",
            "https://github.com:8443/yeagoo/imgconvert/releases/download/v0.4.1/ImgConvert.AppImage",
            "https://user:pass@github.com/yeagoo/imgconvert/releases/download/v0.4.1/ImgConvert.AppImage",
            "https://github.com/yeagoo/imgconvert/releases/download/v0.4.1/ImgConvert.AppImage#frag",
        ] {
            let parsed: Url = rejected.parse().unwrap();
            assert_eq!(
                validate_update_url(&parsed, TransportPolicy::Strict),
                Err(UpdateError::InvalidUrl),
                "{rejected}"
            );
        }

        assert!(
            validate_endpoint_url(
                &"https://github.com/yeagoo/imgconvert/releases/latest/download/latest-v2.json"
                    .parse()
                    .unwrap()
            )
            .is_ok()
        );
        assert_eq!(
            validate_endpoint_url(
                &"https://github.com/yeagoo/imgconvert/releases/latest/download/latest-v2.json?x=1"
                    .parse()
                    .unwrap()
            ),
            Err(UpdateError::InvalidUrl)
        );
    }

    #[test]
    fn redirect_to_disallowed_host_is_rejected_before_following() {
        let (url, server) = redirect_server("https://evil.example/ImgConvert.AppImage".into());
        assert_eq!(
            send_validated_get(
                url.parse().unwrap(),
                TransportPolicy::Loopback,
                Duration::from_secs(5),
            )
            .err(),
            Some(UpdateError::InvalidUrl)
        );
        server.join().unwrap();
    }

    #[test]
    fn stalled_body_stream_hits_per_read_timeout() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
        let worker = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 1024];
            let _ = stream.read(&mut request);
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: 1024\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
            let _ = stream.write_all(b"partial");
            let _ = stream.flush();
            let _ = stop_rx.recv_timeout(Duration::from_secs(5));
        });

        let mut response = send_validated_get(
            format!("http://{address}/stalled").parse().unwrap(),
            TransportPolicy::Loopback,
            Duration::from_millis(120),
        )
        .unwrap()
        .unwrap();
        let mut buf = [0u8; 64];
        let first = response.read(&mut buf).unwrap();
        assert!(first > 0);
        assert!(response.read(&mut buf).is_err());

        let _ = stop_tx.send(());
        worker.join().unwrap();
    }

    #[test]
    fn oversize_response_is_rejected_before_reading_the_payload() {
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("ImgConvert.AppImage");
        write_existing_appimage(&executable, 0o755);
        let driver = driver(executable.clone());
        let (_, signature) = fixture();
        let (url, server) = server(Vec::new(), Some(PACKAGE_LIMIT + 1));
        let offer = Offer {
            version: TEST_VERSION.into(),
            notes: String::new(),
            url,
            signature: signature.into(),
        };
        assert_eq!(
            driver.download(&offer, &AtomicU64::new(0)).err(),
            Some(UpdateError::TooLarge)
        );
        assert_eq!(temp_entries(dir.path()), vec![executable]);
        server.join().unwrap();
    }

    #[test]
    fn manifest_without_length_is_bounded_too() {
        let (url, server) = server(vec![b' '; (MANIFEST_LIMIT as usize) + 64], None);
        assert_eq!(
            bounded_manifest_get(url.parse().unwrap(), TransportPolicy::Loopback),
            Err(UpdateError::TooLarge)
        );
        server.join().unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symlink_executable_is_rejected_in_download_and_install() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real.AppImage");
        let link = dir.path().join("link.AppImage");
        let real_bytes = write_existing_appimage(&real, 0o755);
        std::os::unix::fs::symlink(&real, &link).unwrap();

        assert_eq!(
            ensure_regular_executable(&link).err(),
            Some(UpdateError::InstallTarget)
        );

        let driver = driver(link.clone());
        let (_, signature) = fixture();
        let offer = Offer {
            version: TEST_VERSION.into(),
            notes: String::new(),
            url: "http://127.0.0.1:9/unused".into(),
            signature: signature.into(),
        };
        assert_eq!(
            driver.download(&offer, &AtomicU64::new(0)).err(),
            Some(UpdateError::InstallTarget)
        );

        let staged = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
        assert_eq!(
            driver.install(VerifiedPackage::staged(staged, 0)),
            Err(UpdateError::InstallTarget)
        );
        assert_eq!(std::fs::read(&real).unwrap(), real_bytes);
    }

    #[cfg(unix)]
    #[test]
    fn non_executable_or_non_appimage_target_is_rejected() {
        use std::os::unix::fs::PermissionsExt as _;

        let dir = tempfile::tempdir().unwrap();
        let non_exec = dir.path().join("ImgConvert.AppImage");
        write_existing_appimage(&non_exec, 0o644);
        assert_eq!(
            ensure_regular_executable(&non_exec).err(),
            Some(UpdateError::InstallTarget)
        );

        let shell_script = dir.path().join("bashrc");
        std::fs::write(&shell_script, b"#!/bin/sh\necho user config\n").unwrap();
        std::fs::set_permissions(&shell_script, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            ensure_regular_executable(&shell_script).err(),
            Some(UpdateError::InstallTarget)
        );
    }

    #[cfg(unix)]
    #[test]
    fn install_sanitizes_overly_permissive_target_mode() {
        use std::os::unix::fs::PermissionsExt as _;

        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("ImgConvert.AppImage");
        write_existing_appimage(&executable, 0o777);
        let driver = driver(executable.clone());
        let (package, signature) = fixture();
        let (url, server) = server(package.to_vec(), None);
        let offer = Offer {
            version: TEST_VERSION.into(),
            notes: String::new(),
            url,
            signature: signature.into(),
        };
        let verified = driver.download(&offer, &AtomicU64::new(0)).unwrap();
        driver.install(verified).unwrap();
        let installed_mode = std::fs::metadata(&executable).unwrap().permissions().mode() & 0o777;
        assert_eq!(installed_mode, 0o755);
        server.join().unwrap();
    }
}
