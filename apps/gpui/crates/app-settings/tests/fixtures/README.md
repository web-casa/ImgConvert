# Updater signature fixtures

Generated for ImgConvert under Apache-2.0 with an ephemeral test-only Ed25519
Minisign key (the private key is discarded immediately after generation). Only
the public key, signatures and synthetic payloads are kept.

- `aarch64.bin.sig` and `x86_64.bin.sig` are prehashed (`ED`) Minisign
  signatures whose `trusted comment` binds `version=99.0.0`,
  `target=linux-<arch>`, and `format=appimage`.
- `aarch64.legacy.bin.sig` and `x86_64.legacy.bin.sig` are legacy non-prehashed
  (`Ed`) Minisign signatures under the same key and trusted comment used to
  verify fail-closed rejection of non-prehashed signatures.
- The payloads contain an ELF/AppImage-shaped header but are **not executable
  packages**. They test streaming prehashed verification, trusted-comment
  binding, corruption rejection and atomic replacement.
