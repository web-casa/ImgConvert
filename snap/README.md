<!-- SPDX-License-Identifier: Apache-2.0 -->

# Snap Store packaging

ImgConvert is packaged as a strict `core24` desktop snap. The GNOME extension
provides the GTK/WebKit runtime and enables GTK's portal-aware native file
chooser. `home` grants access to non-hidden files under the user's home
directory; `removable-media` is optional and may require a manual connection.
Select an output folder before converting: a portal-selected input file (in
particular one from a hidden directory or removable media) does not by itself
grant permission to create a sibling output. The snap does not request classic
confinement, network, background-service, or system-control interfaces.

The Store build uses Snapcraft's custom lifecycle with Rustup pinned to Rust
1.100.1. The custom lifecycle clears the GNOME SDK library path before invoking
host-linked build tools and enables Tauri's production custom protocol so the
embedded frontend is loaded instead of the development URL. It compiles out
both the Tauri updater and host external-codec discovery. Snap Store refreshes
deliver application updates.

Build and validate from a clean checkout:

```bash
version="$(node -p 'require("./package.json").version')"
snapcraft pack
pnpm run release:snap:verify -- --artifact="imgconvert_${version}_amd64.snap"
sudo snap install --dangerous "./imgconvert_${version}_amd64.snap"
```

Publishing is intentionally manual. Reserve `imgconvert` in the Snap Store,
export a package-scoped login, and save its complete content as the repository
secret `SNAP_STORE_LOGIN`:

```bash
snapcraft export-login \
  --snaps=imgconvert \
  --acls=package_access,package_push,package_update,package_release \
  --channels=edge,candidate,stable \
  snap-store-login.txt
```

Run the `Snap Store Release` workflow with an immutable tag. Keep
`publish_snap=false` for a build-only smoke run. Publish to `edge` first; move
to `candidate` or `stable` only after the installed snap passes the conversion
smoke test.

Store-facing title, description, website, and contact values are mirrored in
`snap/store-listing.json` and checked against `snap/snapcraft.yaml`. After an
approved copy-only change, run the `Snap Store Metadata` workflow to update the
public listing without publishing another binary revision.
