// SPDX-License-Identifier: Apache-2.0

// Legacy Tauri Linux updater build entrypoint removed in Route 1 Batch 1A.
// GPUI Linux AppImage updater packaging + minisign trusted_comment signing lands in Batch 4.
console.error(
  "release-linux-updater: GPUI Linux AppImage updater packaging is scheduled for Route 1 Batch 4.",
);
process.exit(1);
