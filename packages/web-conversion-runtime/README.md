# ImgConvert Web conversion runtime

`@imgconvert/web-conversion-runtime` owns the browser-native codec adapters and Worker executors
shared by the Web app and Chromium extension. It has no dependency on Svelte, WXT, browser
extension APIs, routing, or PWA state.

The root export contains only lightweight archive protocol and filename helpers. Codec executors
use explicit worker-only subpaths so importing the root cannot pull WASM or PDF.js into an
application's initial bundle:

- `@imgconvert/web-conversion-runtime/workers/raster`
- `@imgconvert/web-conversion-runtime/workers/svg`
- `@imgconvert/web-conversion-runtime/workers/pdf`
- `@imgconvert/web-conversion-runtime/workers/archive`

Each application keeps a thin worker entrypoint that calls the matching `register*Worker(self)`
function. The application also keeps the direct Vite/WXT-recognized
`new Worker(new URL(..., import.meta.url), { type: "module" })` constructor.

PDF.js retains its legacy build for the compatibility polyfills used by supported browsers.
The pinned pnpm patch in `patches/pdfjs-dist@6.5.438.patch` replaces only its bundled core-js
`Object.create` module with native `Object.create`, available in all supported browsers. This
removes obsolete IE/WSH ActiveX and script-iframe fallbacks cited in Chrome Web Store's Red
Titanium rejection of extension 0.3.3. It applies to both the PDF API and PDF worker; PDF parsing,
rendering, and the remaining compatibility polyfills are unchanged. Review this patch and run the
extension readability checks plus PDF conversion smoke tests when upgrading PDF.js.
