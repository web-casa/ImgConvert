# SPDX-License-Identifier: Apache-2.0

PNPM ?= pnpm
CARGO ?= cargo
RUST_GPUI ?= cargo +1.100.1

.PHONY: check frontend rust security test gpui-test release-linux verify-linux-bundles linux-checksums smoke-linux-deb smoke-linux-deb-docker smoke-linux-deb-debian smoke-linux-rpm-docker smoke-linux-appimage-docker smoke-linux-docker verify-flatpak format

check: frontend rust security

frontend:
	$(PNPM) run quality:frontend

rust:
	$(PNPM) run quality:rust

security:
	$(PNPM) run quality:security

test:
	$(PNPM) run test
	$(CARGO) test --workspace
	$(RUST_GPUI) test --manifest-path apps/gpui/Cargo.toml --workspace -- --test-threads=1

gpui-test:
	$(RUST_GPUI) test --manifest-path apps/gpui/Cargo.toml --workspace -- --test-threads=1

release-linux:
	$(PNPM) run release:linux

verify-linux-bundles:
	$(PNPM) run release:linux:verify

linux-checksums:
	$(PNPM) run release:linux:checksums

smoke-linux-deb:
	$(PNPM) run release:linux:smoke:deb

smoke-linux-deb-docker:
	$(PNPM) run release:linux:smoke:deb:docker

smoke-linux-deb-debian:
	$(PNPM) run release:linux:smoke:deb:debian

smoke-linux-rpm-docker:
	$(PNPM) run release:linux:smoke:rpm:docker

smoke-linux-appimage-docker:
	$(PNPM) run release:linux:smoke:appimage:docker

smoke-linux-docker:
	$(PNPM) run release:linux:smoke:docker

verify-flatpak:
	$(PNPM) run release:flatpak:verify

format:
	$(PNPM) run format
	$(CARGO) fmt --all
	$(RUST_GPUI) fmt --manifest-path apps/gpui/Cargo.toml --all
