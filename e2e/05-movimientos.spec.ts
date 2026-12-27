import { expect, test } from "@playwright/test";
import { login } from "./helpers";

test("[NEG] si se pierde la respuesta, reintentar no registra el movimiento dos veces", async ({ page }) => {
  await login(page, "superadmin");
  const name = `Doble envío ${Date.now()}`;
  const { categories } = await (await page.request.get("/api/categories")).json();
  const categoryId = categories[0].id;
  const created = await page.request.post("/api/products", { data: { name, unit: "kg", categoryId } });
  expect(created.status()).toBe(201);

  await page.goto("/movimientos");
  await page.getByPlaceholder("Buscar producto...").fill(name);
  await page.getByRole("listitem").filter({ hasText: name }).click();
  await page.getByLabel(/Cantidad/).fill("5");

  // La primera petición llega al servidor, pero su respuesta se pierde.
  await page.route("**/api/movements", async (route) => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  const submit = page.getByRole("button", { name: "Registrar movimiento" });
  await submit.click();
  await expect(page.getByText("no se registrará dos veces")).toBeVisible();
  await submit.click();
  await expect(page.getByText("Movimiento registrado. Stock: 5 kg")).toBeVisible();

  // Otro movimiento idéntico, ya confirmado el anterior, sí es uno nuevo.
  await page.getByPlaceholder("Buscar producto...").fill(name);
  await page.getByRole("listitem").filter({ hasText: name }).click();
  await page.getByLabel(/Cantidad/).fill("5");
  await submit.click();
  await expect(page.getByText("Movimiento registrado. Stock: 10 kg")).toBeVisible();
});
