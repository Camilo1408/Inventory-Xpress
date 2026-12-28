// Pruebas de mutación: `pnpm test:mutation`. Cambia el código a propósito y comprueba que
// alguna prueba falle. No corre en el CI por su duración; se corre al tocar estos archivos.
/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
const config = {
  testRunner: "vitest",
  vitest: { configFile: "vitest.stryker.config.ts" },
  plugins: ["@stryker-mutator/vitest-runner"],
  mutate: [
    "src/lib/stock.ts",
    "src/lib/bottle.ts",
    "src/lib/dates.ts",
    "src/lib/daily-opening.ts",
    "src/lib/daily-close.ts",
    "src/lib/permissions.ts",
    "src/lib/quantity.ts",
  ],
  ignorePatterns: [".next", ".claude", ".local", "coverage", "docs", "e2e", "*.db", "*.pdf", "test-results", "playwright-report"],
  reporters: ["clear-text", "json"],
  jsonReporter: { fileName: "reports/mutation.json" },
  clearTextReporter: { allowColor: false, logTests: false },
  concurrency: 6,
  thresholds: { high: 90, low: 80, break: 80 },
};

export default config;
