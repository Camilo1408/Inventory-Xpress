import { expect, test } from "@playwright/test";
import { login } from "./helpers";

test("[NEG] un empleado no llega a las pantallas de administración, ni escribiendo la dirección", async ({ page }) => {
  await login(page, "empleado");
  for (const path of ["/admin/usuarios", "/admin/roles", "/admin/categorias", "/reportes", "/auditoria"]) {
    await page.goto(path);
    expect(new URL(page.url()).pathname, path).toBe("/");
  }
});

test("[NEG] un usuario desactivado pierde el acceso en su siguiente pantalla, con la sesión abierta", async ({ page, browser }) => {
  await login(page, "empleado");
  const admin = await (await browser.newContext()).newPage();
  await login(admin, "superadmin");
  await admin.goto("/admin/usuarios");
  const row = admin.getByRole("row").filter({ hasText: "empleado" });
  await row.getByTitle("Desactivar").click();
  await expect(row.getByText("Inactivo")).toBeVisible();
  try {
    for (const path of ["/productos", "/movimientos/historial", "/inventario-diario"]) {
      await page.goto(path);
      expect(new URL(page.url()).pathname, path).toBe("/unauthorized");
    }
    expect((await page.request.get("/api/products")).status()).toBe(403);
    await page.getByRole("link", { name: "Iniciar sesión con otra cuenta" }).click();
    await page.waitForURL("**/login");
  } finally {
    await row.getByTitle("Activar").click();
    await expect(row.getByText("Activo", { exact: true })).toBeVisible();
    await admin.context().close();
  }
});
