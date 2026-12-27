import { defineConfig, devices } from "@playwright/test";

// Pruebas E2E de navegador. Corren contra el build de producción en modo standalone, con una
// SQLite efímera y los usuarios demo de la semilla (ver e2e/start-server.mjs).
//
//   pnpm build        (con NEXT_PUBLIC_FEATURE_COCKTAILS y NEXT_PUBLIC_FEATURE_DAILY_INV en "true")
//   pnpm test:e2e
//
// E2E_CHANNEL=chrome usa el Chrome instalado en vez del Chromium de Playwright.

const PORT = process.env.E2E_PORT ?? "3180";
const baseURL = `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  // Todas las pruebas comparten una base: un solo worker y en orden, para que no se pisen.
  workers: 1,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  timeout: 45_000,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL,
    channel: process.env.E2E_CHANNEL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "node e2e/start-server.mjs",
    url: `${baseURL}/login`,
    reuseExistingServer: false,
    timeout: 180_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
