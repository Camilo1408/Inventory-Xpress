import { expect, test, type Page } from "@playwright/test";
import { login, watchPage } from "./helpers";

/** Categoría nueva con un producto sin stock, para que cada prueba tenga su propia jornada. */
async function newCategory(page: Page, label: string) {
  const name = `${label} ${Date.now()}`;
  const { category } = await (await page.request.post("/api/categories", { data: { name } })).json();
  const { product } = await (
    await page.request.post("/api/products", { data: { name: `Harina ${name}`, unit: "kg", categoryId: category.id } })
  ).json();
  return {
    url: `/inventario-diario?categoria=${category.slug}`,
    row: page.getByRole("row").filter({ hasText: product.name }).first(),
    entry: (quantity: number) => page.request.post("/api/movements", { data: { productId: product.id, type: "ENTRY", quantity } }),
    exit: (quantity: number) => page.request.post("/api/movements", { data: { productId: product.id, type: "EXIT", quantity } }),
    stock: async () => (await (await page.request.get(`/api/products/${product.id}`)).json()).product.currentStock,
  };
}

/** Abre la jornada contando 8 donde el sistema decía 0. */
async function open(page: Page, cat: Awaited<ReturnType<typeof newCategory>>) {
  await page.goto(cat.url);
  await cat.row.getByRole("textbox").fill("8");
  await page.getByRole("button", { name: "Iniciar inventario del día" }).click();
  await page.getByRole("button", { name: "Confirmar y ajustar stock" }).click();
  await expect(page.getByText("Inventario del día iniciado")).toBeVisible();
  expect(await cat.stock()).toBe(8);
}

test("abrir, cerrar, reabrir y volver a cerrar una jornada deja el stock en el conteo", async ({ page }) => {
  const watch = watchPage(page);
  await login(page, "superadmin");
  const cat = await newCategory(page, "Jornada");
  await open(page, cat);

  // Se esperan 5 (8 − 3) y se cuentan 4: falta uno, que se registra como salida.
  await cat.exit(3);
  await page.goto(cat.url);
  await cat.row.getByRole("textbox").last().fill("4");
  await page.getByRole("button", { name: "Confirmar y cerrar jornada" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirmar y cerrar" }).click();
  await expect(page.getByText("Jornada cerrada correctamente")).toBeVisible();
  expect(await cat.stock()).toBe(4);

  await page.getByRole("button", { name: "Reabrir" }).click();
  await page.getByLabel(/Justificación/).fill("Conteo equivocado");
  await page.getByRole("button", { name: "Confirmar reapertura" }).click();
  await expect(page.getByText("Inventario reabierto")).toBeVisible();

  // Ahora sobran: la entrada no registrada exige motivo y hora.
  await page.goto(cat.url);
  await cat.row.getByRole("textbox").last().fill("6");
  await cat.row.getByRole("textbox").nth(1).fill("");
  await page.getByRole("button", { name: "Confirmar y cerrar jornada" }).click();
  await expect(page.getByText(/Justifica la entrada no registrada/)).toBeVisible();
  await page.getByPlaceholder("Motivo (por qué no se registró)").last().fill("Llegó un pedido");
  await page.locator('input[type="time"]:visible').fill("10:30");
  await page.getByRole("button", { name: "Confirmar y cerrar jornada" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirmar y cerrar" }).click();
  await expect(page.getByText("Jornada cerrada correctamente")).toBeVisible();
  expect(await cat.stock()).toBe(6);
  watch.expectClean();
});

test("una salida NR mayor que lo que había pide justificar la diferencia, aunque el conteo esté vacío", async ({ page }) => {
  await login(page, "superadmin");
  const cat = await newCategory(page, "Vacío");
  await open(page, cat);
  // Había 8, se escriben 9 de salida y el conteo queda vacío, que cuenta como 0: falta explicar 1.
  await cat.row.getByRole("textbox").nth(1).fill("9");
  await expect(page.getByText(/Justifica la entrada NR de Harina .*\+1/)).toBeVisible();
  await page.getByRole("button", { name: "Confirmar y cerrar jornada" }).click();
  await expect(page.getByText(/Justifica la entrada no registrada de Harina/)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Corregida la salida, cierra sin pedir nada más.
  await cat.row.getByRole("textbox").nth(1).fill("8");
  await expect(page.getByText(/Justifica la entrada NR de Harina/)).toHaveCount(0);
  await cat.row.getByRole("textbox").last().fill("0");
  await page.getByRole("button", { name: "Confirmar y cerrar jornada" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Confirmar y cerrar" }).click();
  await expect(page.getByText("Jornada cerrada correctamente")).toBeVisible();
  expect(await cat.stock()).toBe(0);
});

test("descartar una jornada abierta devuelve el stock y deja volver a abrirla", async ({ page }) => {
  await login(page, "superadmin");
  const cat = await newCategory(page, "Descarte");
  await open(page, cat);
  await page.getByRole("button", { name: "Descartar jornada" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("Se abrió por error");
  await dialog.getByRole("button", { name: "Descartar jornada" }).click();
  await expect(page.getByText("Jornada descartada")).toBeVisible();
  expect(await cat.stock()).toBe(0);
  await expect(page.getByRole("button", { name: "Iniciar inventario del día" })).toBeVisible();
});

test("un empleado abre y cierra, pero no descarta ni reabre", async ({ page, browser }) => {
  await login(page, "superadmin");
  const cat = await newCategory(page, "Empleado");
  const employee = await (await browser.newContext()).newPage();
  await login(employee, "empleado");
  const own = { ...cat, row: employee.getByRole("row").filter({ hasText: "Harina" }).first() };
  await open(employee, own);
  await expect(employee.getByRole("button", { name: "Descartar jornada" })).toHaveCount(0);
  await own.row.getByRole("textbox").last().fill("8");
  await employee.getByRole("button", { name: "Confirmar y cerrar jornada" }).click();
  await employee.getByRole("dialog").getByRole("button", { name: "Confirmar y cerrar" }).click();
  await expect(employee.getByText("Jornada cerrada correctamente")).toBeVisible();
  await expect(employee.getByRole("button", { name: "Reabrir" })).toHaveCount(0);
  expect(await cat.stock()).toBe(8);
  await employee.context().close();
});

test("corregir el conteo inicial por debajo de las salidas del día se rechaza y dice por qué", async ({ page }) => {
  await login(page, "superadmin");
  const cat = await newCategory(page, "Negativo");
  await cat.entry(10);
  await cat.exit(6); // stock 4; al inicio del día había 0
  await page.goto(cat.url);
  await cat.row.getByRole("textbox").fill("1"); // 1 + 10 − 6 = 5: no hay aviso
  await page.getByRole("button", { name: "Iniciar inventario del día" }).click();
  await expect(page.getByRole("button", { name: "Confirmar y ajustar stock" })).toBeVisible();
  await expect(page.getByText(/quedaría en/)).toHaveCount(0);
  await page.getByRole("button", { name: "Confirmar y ajustar stock" }).click();
  await expect(page.getByText("Inventario del día iniciado")).toBeVisible();
  expect(await cat.stock()).toBe(5);

  // Salen las 5 que hay: con un inicial de 0 ya no alcanzan.
  await cat.exit(5);
  await page.goto(cat.url);
  await page.getByRole("button", { name: "Editar conteo inicial" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox").fill("0");
  await expect(dialog.getByText(/quedaría en -1/)).toBeVisible();
  await dialog.getByRole("button", { name: "Guardar corrección" }).click();
  await expect(dialog.getByText(/No se puede guardar la corrección: Harina .* quedaría en -1 kg \(salidas registradas: 11 kg\)/)).toBeVisible();
  expect(await cat.stock()).toBe(0);

  // El diálogo conserva lo escrito: se corrige y se guarda.
  await dialog.getByRole("textbox").fill("2");
  await dialog.getByRole("button", { name: "Guardar corrección" }).click();
  await expect(page.getByText("Conteo inicial corregido")).toBeVisible();
  expect(await cat.stock()).toBe(1);
});

test("abrir contando menos de lo que ya salió se rechaza y deja corregir el conteo", async ({ page }) => {
  await login(page, "superadmin");
  const cat = await newCategory(page, "Apertura");
  await open(page, cat); // cuenta 8 donde había 0
  await cat.exit(6);
  // Se descarta la de hoy para volver a abrirla con la salida ya hecha.
  await page.goto(cat.url);
  await page.getByRole("button", { name: "Descartar jornada" }).click();
  await page.getByRole("dialog").getByRole("textbox").fill("Volver a contar");
  await page.getByRole("dialog").getByRole("button", { name: "Descartar jornada" }).click();
  await expect(page.getByText("Jornada descartada")).toBeVisible();

  await expect(page.getByRole("button", { name: "Iniciar inventario del día" })).toBeVisible();
  await cat.row.getByRole("textbox").fill("2"); // 2 − 6
  await page.getByRole("button", { name: "Iniciar inventario del día" }).click();
  await expect(page.getByRole("dialog").getByText(/quedaría en -4/)).toBeVisible();
  await page.getByRole("button", { name: "Confirmar y ajustar stock" }).click();
  await expect(page.getByRole("dialog").getByText(/No se puede abrir la jornada: Harina/)).toBeVisible();

  await page.getByRole("button", { name: "Volver y revisar" }).click();
  await cat.row.getByRole("textbox").fill("6");
  await page.getByRole("button", { name: "Iniciar inventario del día" }).click();
  await page.getByRole("button", { name: "Confirmar y ajustar stock" }).click();
  await expect(page.getByText("Inventario del día iniciado")).toBeVisible();
  expect(await cat.stock()).toBe(0);
});
