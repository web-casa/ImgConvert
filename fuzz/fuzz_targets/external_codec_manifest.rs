// SPDX-License-Identifier: Apache-2.0

#![no_main]

use imgconvert_backend::fuzzing::fuzz_external_codec_manifest;
use libfuzzer_sys::fuzz_target;

const MAX_MANIFEST_BYTES: usize = 64 * 1024;

fuzz_target!(|data: &[u8]| {
    if data.len() <= MAX_MANIFEST_BYTES {
        fuzz_external_codec_manifest(data);
    }
});
