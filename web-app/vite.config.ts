import { copyFile, mkdir, readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig, type Plugin } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

const configDirectory = dirname(fileURLToPath(import.meta.url));
const runtimeRequire = createRequire(
  resolve(configDirectory, "../packages/web-conversion-runtime/package.json"),
);
const pdfCmapsDirectory = resolve(
  dirname(runtimeRequire.resolve("pdfjs-dist/package.json")),
  "cmaps",
);

function pdfCmapsPlugin(): Plugin {
  const serveCmap = (
    urlPath: string | undefined,
    res: {
      end(body?: Uint8Array): void;
      setHeader(name: string, value: string): void;
      statusCode: number;
    },
    next: () => void,
  ): void => {
    const match = urlPath?.match(/^\/convert\/cmaps\/([A-Za-z0-9._-]+\.bcmap)$/u);
    const filename = match?.[1];
    if (!filename) {
      next();
      return;
    }
    void readFile(join(pdfCmapsDirectory, filename))
      .then((bytes) => {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/octet-stream");
        res.end(bytes);
      })
      .catch(() => next());
  };

  return {
    name: "imgconvert-bundle-pdf-cmaps",
    configureServer(server) {
      server.middlewares.use((req, res, next) => serveCmap(req.url, res, next));
    },
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => serveCmap(req.url, res, next));
    },
    async writeBundle(options) {
      const outDir = options.dir ? resolve(options.dir) : resolve(configDirectory, "dist");
      const targetDir = join(outDir, "cmaps");
      await mkdir(targetDir, { recursive: true });
      const entries = (await readdir(pdfCmapsDirectory)).filter((name) => name.endsWith(".bcmap"));
      await Promise.all(
        entries.map((name) => copyFile(join(pdfCmapsDirectory, name), join(targetDir, name))),
      );
    },
  };
}

export default defineConfig({
  base: "/convert/",
  plugins: [svelte(), pdfCmapsPlugin()],
  preview: {
    host: "127.0.0.1",
    port: 4175,
    strictPort: true,
  },
  server: {
    host: "0.0.0.0",
    port: 4174,
    strictPort: true,
  },
});
