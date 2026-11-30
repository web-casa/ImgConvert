import { registerPdfWorker } from "@imgconvert/web-conversion-runtime/workers/pdf";

registerPdfWorker(self, {
  cMapUrl: new URL(`${import.meta.env.BASE_URL}cmaps/`, self.location.origin).href,
});
