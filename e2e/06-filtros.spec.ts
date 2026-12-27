import { expect, test } from "@playwright/test";
import { login } from "./helpers";

test("[NEG] direcciones con página o fecha mal escritas no rompen la pantalla", async ({ page }) => {
  await login(page, "superadmin");
  for (const path of ["/movimientos/historial?page=abc", "/auditoria?page=x&from=hoy&to=2026-02-31", "/inventario-diario?date=2026-99-99"]) {
    expect((await page.goto(path))?.status(), path).toBe(200);
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toBeVisible();
  }
});
