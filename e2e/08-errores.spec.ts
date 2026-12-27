// Si una pantalla falla, la persona ve un código para reportar y no el detalle del error.

import path from "node:path";
import { expect, test } from "@playwright/test";
import { createClient } from "@libsql/client";
import { login } from "./helpers";

test("una pantalla que falla muestra un código y se recupera con Reintentar", async ({ page }) => {
  await login(page, "superadmin");
  const db = createClient({ url: `file:${path.resolve("e2e.db")}` });
  await db.execute(`ALTER TABLE "AuditLog" RENAME TO "AuditLog_aparte"`);
  try {
    await page.goto("/auditoria");
    await expect(page.getByRole("alert").filter({ hasText: "No se pudo cargar esta pantalla" })).toContainText(/reporta el código \w+/);
    await expect(page.getByText(/AuditLog|prisma|SQL/i)).toHaveCount(0);
    await expect(page.getByRole("navigation").first()).toBeVisible(); // el menú sigue disponible
  } finally {
    await db.execute(`ALTER TABLE "AuditLog_aparte" RENAME TO "AuditLog"`);
    db.close();
  }
  await page.getByRole("button", { name: "Reintentar" }).click();
  await expect(page.getByRole("heading", { name: /auditor/i }).first()).toBeVisible();
});
