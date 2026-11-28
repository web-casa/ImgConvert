// SPDX-License-Identifier: Apache-2.0

#![no_main]

use imgconvert_backend::fuzzing::fuzz_import_scan_bytes;
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    fuzz_import_scan_bytes(data);
});
