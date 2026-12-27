// La CSP de las páginas solo deja correr los scripts con el nonce de esa petición.

import { expect, test, type APIRequestContext } from "@playwright/test";

/** Todas las políticas que trae una respuesta (dos cabeceras se aplicarían a la vez). */
async function policies(request: APIRequestContext, path: string) {
  return (await request.get(path, { maxRedirects: 0 }))
    .headersArray()
    .filter((h) => h.name.toLowerCase() === "content-security-policy")
    .flatMap((h) => h.value.split(/,\s*(?=default-src)/));
}

test("[NEG] un script inyectado en la página no se ejecuta", async ({ page }) => {
  const blocked: string[] = [];
  page.on("console", (msg) => {
    if (/Content Security Policy/i.test(msg.text())) blocked.push(msg.text());
  });
  await page.goto("/login");

  // HTML inyectado con un manejador en línea y una etiqueta <script> sin nonce.
  await page.evaluate(() => {
    const div = document.createElement("div");
    div.innerHTML = '<img src="data:image/png;base64,AA" onerror="window.__inyectado = true">';
    document.body.appendChild(div);
  });
  await expect.poll(() => blocked.join(" | ")).toMatch(/script-src/);
  expect(await page.evaluate(() => "__inyectado" in window)).toBe(false);

  // Sin 'unsafe-eval' un texto no se ejecuta como código. Se prueba con setTimeout porque el
  // depurador exime de la CSP al eval que llama la propia prueba.
  await page.evaluate(() => {
    (window.setTimeout as (code: string, ms: number) => number)("window.__evaluado = true", 0);
  });
  await expect.poll(() => blocked.filter((b) => /unsafe-eval/.test(b)).length).toBeGreaterThan(0);
  expect(await page.evaluate(() => "__evaluado" in window)).toBe(false);
});

test("[NEG] un <script> en el HTML del servidor sin el nonce correcto no se ejecuta", async ({ page }) => {
  // Simula un XSS almacenado: el servidor devuelve el script dentro del HTML.
  await page.route("**/login", async (route) => {
    const res = await route.fetch();
    const body = (await res.text()).replace(
      "</body>",
      '<script>window.__almacenado = 1</script><script nonce="adivinado">window.__almacenado = 2</script></body>',
    );
    await route.fulfill({ response: res, body });
  });
  await page.goto("/login");
  await expect(page.getByRole("button", { name: "Ingresar" })).toBeVisible();
  expect(await page.content()).toContain("__almacenado");
  expect(await page.evaluate(() => "__almacenado" in window)).toBe(false);
});

test("cada respuesta lleva una sola política: nonce en las páginas, base en API y archivos", async ({ request }) => {
  for (const path of ["/login", "/unauthorized"]) {
    const page = await policies(request, path);
    expect(page, path).toHaveLength(1);
    expect(page[0], path).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic';/);
  }
  for (const path of ["/api/products", "/api/auth/session", "/favicon.ico"]) {
    const base = await policies(request, path);
    expect(base, path).toHaveLength(1);
    expect(base[0], path).toContain("script-src 'self';");
  }
});

test("todos los scripts de la página llevan el nonce, que cambia en cada petición", async ({ page }) => {
  const res = await page.goto("/login");
  const nonce = /'nonce-([^']+)'/.exec(res!.headers()["content-security-policy"])![1];
  const nonces = await page.locator("script").evaluateAll((els) => els.map((el) => (el as HTMLScriptElement).nonce));
  expect(nonces.length).toBeGreaterThan(0);
  expect(new Set(nonces)).toEqual(new Set([nonce]));

  const again = await page.request.get("/login");
  expect(again.headers()["content-security-policy"]).not.toContain(nonce);
});
