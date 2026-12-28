// Recorrido de humo: cada pantalla carga sin errores de JavaScript ni de consola (incluidos
// los bloqueos de la CSP) y sin respuestas 5xx.

import { expect, test } from "@playwright/test";
import { login, watchPage } from "./helpers";

const ALL_PAGES = [
  "/", "/productos", "/productos/nuevo", "/movimientos", "/movimientos/historial", "/alertas",
  "/inventario-diario", "/inventario-diario?categoria=cocina", "/reportes", "/auditoria", "/perfil",
  "/admin/categorias", "/admin/usuarios", "/admin/roles",
];
const EMPLOYEE_PAGES = ["/", "/productos", "/movimientos", "/movimientos/historial", "/alertas", "/inventario-diario", "/perfil"];

for (const [who, pages] of [["superadmin", ALL_PAGES], ["empleado", EMPLOYEE_PAGES]] as const) {
  test(`${who} abre todas sus pantallas sin errores`, async ({ page }) => {
    test.setTimeout(120_000);
    const watch = watchPage(page);
    await login(page, who);
    for (const path of pages) {
      const res = await page.goto(path);
      expect(res!.status(), path).toBe(200);
      expect(new URL(page.url()).pathname, path).toBe(path.split("?")[0]);
      await expect(page.locator("h1").first(), path).toBeVisible();
      await page.waitForLoadState("networkidle");
    }
    watch.expectClean();
  });
}
