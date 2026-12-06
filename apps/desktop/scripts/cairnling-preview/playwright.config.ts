import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
export default defineConfig({
  testDir: "../../tests/desktop-pet",
  outputDir: "../../out/cairnling-test-results",
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  use: {
    baseURL: "http://127.0.0.1:4181",
    viewport: { width: 1280, height: 1100 },
    launchOptions: { executablePath: process.env.CAIRNLING_CHROMIUM_PATH },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    command: process.env.CAIRNLING_TEST_PRODUCTION
      ? "vite build --config scripts/cairnling-preview/vite.config.ts && vite preview --config scripts/cairnling-preview/vite.config.ts --host 127.0.0.1 --port 4181 --strictPort"
      : "vite --config scripts/cairnling-preview/vite.config.ts --host 127.0.0.1 --port 4181 --strictPort",
    url: "http://127.0.0.1:4181",
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
