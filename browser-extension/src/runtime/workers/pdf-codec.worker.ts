import { registerPdfWorker } from "@imgconvert/web-conversion-runtime/workers/pdf";

registerPdfWorker(self, {
  cMapUrl: new URL("/cmaps/", self.location.origin).href,
});
