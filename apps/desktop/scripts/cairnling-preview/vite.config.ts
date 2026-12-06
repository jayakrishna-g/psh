import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react(), tailwindcss()],
  cacheDir: "../../out/cairnling-preview-cache",
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("../../src/renderer/src", import.meta.url)),
      "@shared": fileURLToPath(new URL("../../src/shared", import.meta.url)),
    },
  },
  server: { host: "127.0.0.1", port: 4179, strictPort: true },
  build: { outDir: "../../out/cairnling-preview", emptyOutDir: true },
});
