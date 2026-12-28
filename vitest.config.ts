import { configDefaults, defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: {
    // Algunas pruebas abren procesos (Prisma, scripts): con la máquina cargada pasan de 5 s.
    testTimeout: 20_000,
    environment: "node",
    // .claude/worktrees guarda copias del repo: sin esto Vitest las contaría dos veces.
    // e2e/ son pruebas de navegador de Playwright, no de Vitest.
    exclude: [...configDefaults.exclude, ".claude/**", ".stryker-tmp/**", "e2e/**"],
    // Crea la base SQLite plantilla de las pruebas de integración (*.db.test.ts).
    globalSetup: ["./vitest.global-setup.ts"],
    // `pnpm test:coverage`: cobertura de la lógica de negocio y de las rutas de la API.
    coverage: {
      provider: "v8",
      include: ["src/lib/**", "src/app/api/**"],
      exclude: ["**/__tests__/**"],
      reporter: ["text-summary", "json-summary"],
      // Umbral de no retroceso: el CI falla si la cobertura baja. Meta: 80 % en src/lib y
      // 70 % en las rutas. Estos números se suben cuando la cobertura suba, nunca se bajan.
      thresholds: {
        lines: 94,
        "src/lib/**": { lines: 92, branches: 86 },
        "src/app/api/**": { lines: 95, branches: 80 },
      },
    },
  },
});
