import { readdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { login, watchPage } from "./helpers";

test.describe("Cabeceras de seguridad (I-H6)", () => {
  for (const ruta of ["/login", "/api/health"]) {
    test(`${ruta} las envía todas`, async ({ request }) => {
      const h = (await request.get(ruta)).headers();
      expect(h["strict-transport-security"]).toBe("max-age=63072000; includeSubDomains; preload");
      expect(h["x-frame-options"]).toBe("DENY");
      expect(h["x-content-type-options"]).toBe("nosniff");
      expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
      expect(h["permissions-policy"]).toBe("camera=(self), microphone=(), geolocation=()");
      expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
    });
  }
});

// NORMA: toda pantalla cabe en un celular de 375 px, donde se hace el conteo. La lista sale de
// src/app: una pantalla nueva entra sola.
const APP = path.resolve(__dirname, "../src/app/(dashboard)");
const pantallas = (readdirSync(APP, { recursive: true }) as string[])
  .map((f) => "/" + f.replace(/\\/g, "/"))
  .filter((f) => f.endsWith("/page.tsx"))
  .map((f) => f.slice(0, -"/page.tsx".length) || "/")
  .sort();

/** Píxeles que se sale hacia los lados la página, o su contenido si se desliza por dentro. */
const desborde = (page: Page) =>
  page.evaluate(() =>
    Math.max(...[document.documentElement, ...document.querySelectorAll("main")].map((el) => el.scrollWidth - el.clientWidth)),
  );

test.describe("Celular de 375 px", () => {
  test.use({ viewport: { width: 375, height: 667 }, isMobile: true, hasTouch: true });

  test("todas las pantallas caben", async ({ page }) => {
    test.setTimeout(150_000);
    const watch = watchPage(page);
    await page.goto("/login");
    expect(await desborde(page)).toBe(0);
    await login(page, "superadmin");
    const { category } = await (await page.request.post("/api/categories", { data: { name: `Celular ${Date.now()}` } })).json();
    const { product } = await (
      await page.request.post("/api/products", { data: { name: "Aceite de oliva extra virgen botella grande", unit: "botella", categoryId: category.id } })
    ).json();

    expect(pantallas.length).toBeGreaterThan(10);
    const anchas: string[] = [];
    for (const ruta of [...pantallas, `/inventario-diario?categoria=${category.slug}`]) {
      const res = await page.goto(ruta.replace("[id]", product.id));
      expect(res!.status(), ruta).toBe(200);
      await page.waitForLoadState("networkidle");
      const px = await desborde(page);
      if (px > 0) anchas.push(`${ruta}: ${px} px`);
    }
    expect(anchas, "pantallas que se desbordan en el celular").toEqual([]);
    watch.expectClean();
  });
});
