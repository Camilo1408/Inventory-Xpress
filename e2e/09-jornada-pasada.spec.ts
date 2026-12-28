import { expect, test, type Page } from "@playwright/test";
import { login, watchPage } from "./helpers";

test("reabrir y volver a cerrar la jornada de ayer no pisa lo que se contó hoy", async ({ page }) => {
  const watch = watchPage(page);
  await login(page, "superadmin");
  const name = `Pasada ${Date.now()}`;
  const { category } = await (await page.request.post("/api/categories", { data: { name } })).json();
  const { product } = await (
    await page.request.post("/api/products", { data: { name: `Harina ${name}`, unit: "kg", categoryId: category.id } })
  ).json();
  const stock = async () => (await (await page.request.get(`/api/products/${product.id}`)).json()).product.currentStock;

  const base = `/inventario-diario?categoria=${category.slug}`;
  const row = (p: Page) => p.getByRole("row").filter({ hasText: product.name }).first();
  // Fecha de negocio: hora de Colombia (UTC−5) y la jornada empieza a las 6:00.
  const day = async (offset: number, initial: number, final: number) => {
    const date = new Date(Date.now() - 11 * 3600_000 - offset * 86_400_000).toISOString().slice(0, 10);
    const opened = await page.request.post("/api/daily-inventory", {
      data: { date, categoryId: category.id, items: [{ productId: product.id, initialCount: initial }] },
    });
    const { inventory } = await opened.json();
    const closed = await page.request.patch(`/api/daily-inventory/${inventory.id}`, { data: { finalCounts: [{ productId: product.id, finalCount: final }] } });
    expect(closed.ok()).toBe(true);
    return date;
  };
  const yesterday = await day(1, 10, 8);
  await day(0, 8, 5);

  await page.goto(`${base}&date=${yesterday}`);
  await page.getByRole("button", { name: "Reabrir" }).click();
  await page.getByLabel(/Justificación/).fill("Revisar");
  await page.getByRole("button", { name: "Confirmar reapertura" }).click();
  await expect(page.getByText("Inventario reabierto").first()).toBeVisible();
  await page.goto(`${base}&date=${yesterday}`);
  await row(page).getByRole("textbox").last().fill("7");
  await page.getByRole("button", { name: "Confirmar y cerrar jornada" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirmar y cerrar" }).click();
  await expect(page.getByText("Jornada cerrada correctamente")).toBeVisible();
  expect(await stock()).toBe(5);
  watch.expectClean();
});
