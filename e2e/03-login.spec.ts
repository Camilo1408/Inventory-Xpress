// Límite de intentos del login propio y desbloqueo por un administrador.

import { expect, test } from "@playwright/test";
import { login, submitLogin } from "./helpers";

test("cinco claves erradas bloquean, la correcta no entra, y un administrador desbloquea", async ({ page, browser }) => {
  for (let i = 0; i < 5; i++) {
    await submitLogin(page, "empleado", `clave-errada-${i}`);
    await expect(page.getByText(/inválid|incorrect|Demasiados intentos/i).first()).toBeVisible();
  }
  await submitLogin(page, "empleado", "empleado123");
  await expect(page.getByText(/Demasiados intentos/i)).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/login");

  const admin = await (await browser.newContext()).newPage();
  await login(admin, "superadmin");
  await admin.goto("/admin/usuarios");
  const row = admin.getByRole("row").filter({ hasText: "empleado" });
  await row.getByRole("button", { name: /desbloquear/i }).click();
  await expect(row.getByRole("button", { name: /desbloquear/i })).toHaveCount(0);
  await admin.context().close();

  await submitLogin(page, "empleado", "empleado123");
  await page.waitForURL((url) => url.pathname === "/");
});
