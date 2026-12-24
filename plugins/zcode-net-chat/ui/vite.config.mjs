// The panel's build. One HTML file comes out, with the script and the styles inlined: the plugin
// sandbox allows no external resource (see scripts/build-panel.mjs). The output goes straight to
// ui/panel.html, which is committed — both hosts ship that file and neither runs a build.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { viteSingleFile } from "vite-plugin-singlefile";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  root: here("."),
  plugins: [
    vue(),
    // The page is the product: named panel.html, as the extension registers it (entry "ui/panel.html").
    viteSingleFile({ outputFileName: "panel.html", removeViteModuleLoader: true }),
  ],
  build: {
    // Vite refuses an outDir that is the root itself, and ui/ holds the sources; so the product
    // is built into a side directory and scripts/build-panel.mjs moves panel.html up from there.
    outDir: here(".build"),
    emptyOutDir: true,
    cssCodeSplit: false,
    // The panel runs in the Electron/Chromium of the two hosts; nothing older has to be met.
    target: "es2020",
    chunkSizeWarningLimit: 100_000,
    minify: "esbuild",
  },
  // The sources live under the plugin, the dependencies at the repository root; the latter is
  // where Vite looks for them, as `npm install` put them there. The runtime-only build of Vue:
  // every template is compiled at build time from a .vue file, and the runtime compiler — which
  // works through `new Function`, forbidden by the sandbox CSP — is left out of the page.
  resolve: { alias: { vue: here("../../../node_modules/vue/dist/vue.runtime.esm-bundler.js") } },
});
