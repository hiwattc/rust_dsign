import { defineConfig } from "vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

// WebView2 and WKWebView both support woff2: drop the .woff fallbacks from
// @fontsource CSS so they are not copied into the bundle.
const woff2Only = {
  name: "dsign-woff2-only",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    if (id.includes("@fontsource") && id.endsWith(".css")) {
      return code.replace(/,\s*url\([^)]*\.woff\)\s*format\(['"]woff['"]\)/g, "");
    }
  },
};

export default defineConfig(() => ({
  plugins: [woff2Only],
  // Desktop app: the bundle is read from local disk, so the 500 kB web heuristic does not apply.
  build: { chunkSizeWarningLimit: 3000 },
  clearScreen: false,
  server: {
    port: 5791,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 5792 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
  },
}));
