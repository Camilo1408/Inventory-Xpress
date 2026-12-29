// Matriz ruta × rol. Cada método de cada ruta de la API declara aquí a quién deja pasar.
// `runRouteMatrix` llama al handler real contra una SQLite real con cada perfil y comprueba:
//   sin sesión ⇒ 401 · sin acceso o sin permiso ⇒ 403 · con permiso ⇒ ni 401, ni 403, ni 5xx.
// Una ruta o método nuevo sin declarar hace fallar la prueba.

import { readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { testUser } from "./db";

type Mode = "integrated" | "standalone";
type Profile = "desactivado" | "lector" | "empleado" | "admin" | "superadmin";
type Entry = {
  allow: Profile[] | Record<Mode, Profile[]>;
  body?: unknown;
  query?: string;
  id?: string;
};

const EVERYONE: Profile[] = ["lector", "empleado", "admin", "superadmin"];
const OPERATORS: Profile[] = ["empleado", "admin", "superadmin"];
const ADMINS: Profile[] = ["admin", "superadmin"];
const SUPER: Profile[] = ["superadmin"];
// Solo existen en standalone; en integrated responden 404 a todos.
const STANDALONE_ONLY = /^(admin\/|profile$)/;
// Sin sesión a propósito, con el motivo.
const PUBLIC: Record<string, string> = {
  "auth/[...nextauth]": "es el propio inicio de sesión",
  "health": "la consulta el monitor externo; solo dice ok o error (health.db.test.ts)",
  "cron/audit-purge": "la llama Vercel con CRON_SECRET (audit-purge.db.test.ts)",
};

const item = { productId: "prod" };

/** Clave: "<ruta> <MÉTODO>", con un sufijo libre tras "#" para probar variantes. */
export const MATRIX: Record<string, Entry> = {
  "admin/users GET": { allow: SUPER },
  "admin/users POST": { allow: SUPER, body: {} },
  "admin/users/[id] PATCH": { allow: SUPER, id: "u-otro", body: { name: "x" } },
  "admin/users/[id] DELETE": { allow: SUPER, id: "u-otro" },
  "admin/users/[id]/unlock POST": { allow: SUPER, id: "u-otro" },
  "admin/roles GET": { allow: SUPER },
  "admin/roles POST": { allow: SUPER, body: { name: "Rol" } },
  "admin/roles/[id] PATCH": { allow: SUPER, id: "rol", body: { name: "x" } },
  "admin/roles/[id] DELETE": { allow: SUPER, id: "rol" },
  "alerts GET": { allow: EVERYONE },
  "alerts/shopping-list GET": { allow: EVERYONE },
  "categories GET": { allow: EVERYONE },
  "categories POST": { allow: SUPER, body: { name: "Nueva" } },
  "categories/[id] PATCH": { allow: SUPER, id: "cat", body: { name: "x" } },
  "categories/[id] DELETE": { allow: SUPER, id: "cat" },
  // En integrated la categoría se concede con su clave; los admin la operan por su rol.
  "daily-inventory GET": { allow: { integrated: ADMINS, standalone: EVERYONE }, query: "categoryId=cat&date=2026-01-10" },
  "daily-inventory POST": {
    allow: { integrated: ADMINS, standalone: OPERATORS },
    body: { date: "2026-01-12", categoryId: "cat", items: [{ ...item, initialCount: 1 }] },
  },
  "daily-inventory/[id] PATCH": { allow: { integrated: ADMINS, standalone: OPERATORS }, id: "abierta", body: { finalCounts: [{ ...item, finalCount: 1 }] } },
  "daily-inventory/[id] PATCH#reabrir": { allow: ADMINS, id: "cerrada", body: { action: "reopen", reason: "x" } },
  "daily-inventory/[id] PATCH#conteo inicial": { allow: ADMINS, id: "abierta", body: { action: "editInitial", initialCounts: [{ ...item, initialCount: 2 }] } },
  "daily-inventory/[id] DELETE": { allow: ADMINS, id: "abierta", body: { reason: "x" } },
  "inventory-permissions GET": { allow: ADMINS },
  "movements GET": { allow: EVERYONE },
  "movements POST": { allow: OPERATORS, body: { ...item, type: "ENTRY", quantity: 1 } },
  "movements POST#ajuste": { allow: ADMINS, body: { ...item, type: "ADJUSTMENT", quantity: 1 } },
  "movements/[id] PATCH": { allow: ADMINS, id: "mov", body: { notes: "x" } },
  "movements/[id] DELETE": { allow: ADMINS, id: "mov" },
  "products GET": { allow: EVERYONE },
  "products POST": { allow: SUPER, body: { name: "x", unit: "kg", categoryId: "cat" } },
  "products/[id] GET": { allow: EVERYONE, id: "prod" },
  "products/[id] PATCH": { allow: SUPER, id: "prod", body: { name: "x" } },
  "products/[id] PATCH#desactivar": { allow: ADMINS, id: "prod", body: { active: false } },
  "products/[id] DELETE": { allow: ADMINS, id: "prod" },
  "products/[id] DELETE#permanente": { allow: SUPER, id: "prod", query: "mode=hard" },
  "profile PATCH": { allow: EVERYONE, body: {} },
  "reports GET": { allow: ADMINS, query: "period=day" },
  "upload POST": { allow: SUPER, body: "esto no es una imagen" },
};

const API_DIR = path.resolve(__dirname, "../app/api");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

const routes = readdirSync(API_DIR, { recursive: true, encoding: "utf8" })
  .map((f) => f.replace(/\\/g, "/"))
  .filter((f) => f.endsWith("/route.ts"))
  .map((f) => f.replace(/\/route\.ts$/, ""));

type Handler = (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
const load = (route: string) =>
  import(/* @vite-ignore */ pathToFileURL(path.join(API_DIR, route, "route.ts")).href) as Promise<Record<string, Handler>>;

export function runRouteMatrix(mode: Mode, setSession: (s: ReturnType<typeof testUser> | null) => void) {
  // Diferidos: `@/lib/db` debe cargarse después de fijar la base de pruebas.
  const deps = async () => ({
    prisma: (await import("@/lib/db")).prisma,
    roles: await import("@/lib/roles"),
  });

  async function sessionFor(profile: Profile) {
    const { roles } = await deps();
    if (profile === "desactivado") {
      const off = testUser([], "ADMIN"); // conserva su rol: es justo lo que no debe bastar
      off.user.inventoryAccess = false;
      return off;
    }
    const role = { lector: "EMPLOYEE", empleado: "EMPLOYEE", admin: "ADMIN", superadmin: "SUPERADMIN" }[profile];
    return testUser(profile === "lector" ? ["inventory:view"] : roles.baseRolePermissions(role), role);
  }

  beforeEach(async () => {
    const { prisma } = await deps();
    await prisma.auditLog.deleteMany();
    await prisma.stockMovement.deleteMany();
    await prisma.dailyInventory.deleteMany();
    await prisma.product.deleteMany();
    await prisma.category.deleteMany();
    await prisma.user.deleteMany();
    await prisma.role.deleteMany();
    await prisma.category.create({ data: { id: "cat", name: "Cocina", slug: "cocina" } });
    await prisma.product.create({ data: { id: "prod", name: "Harina", unit: "kg", currentStock: 5, categoryId: "cat" } });
    await prisma.stockMovement.create({ data: { id: "mov", productId: "prod", type: "ENTRY", quantity: 5, userId: "u", userName: "U" } });
    for (const [id, date, status] of [["abierta", "2026-01-10", "open"], ["cerrada", "2026-01-11", "closed"]]) {
      await prisma.dailyInventory.create({
        data: { id, date, status, categoryId: "cat", userId: "u", userName: "U", items: { create: [{ productId: "prod", initialCount: 5 }] } },
      });
    }
    await prisma.user.create({ data: { id: "u-otro", username: "otro", passwordHash: "x" } });
    await prisma.role.create({ data: { id: "rol", name: "Rol base", slug: "rol-base" } });
  });

  async function call(key: string, entry: Entry) {
    const [route, method] = key.split("#")[0].split(" ");
    const handler = (await load(route))[method];
    const { NextRequest } = await import("next/server");
    const req = new NextRequest(`http://localhost/api/${route}?${entry.query ?? ""}`, {
      method,
      ...(entry.body === undefined ? {} : { body: typeof entry.body === "string" ? entry.body : JSON.stringify(entry.body) }),
    });
    return (await handler(req, { params: Promise.resolve({ id: entry.id ?? "" }) })).status;
  }

  it("toda ruta y método está declarado en la matriz (y no sobra ninguno)", async () => {
    const declared = new Set(Object.keys(MATRIX).map((k) => k.split("#")[0]));
    const real: string[] = [];
    for (const route of routes.filter((r) => !(r in PUBLIC))) {
      const mod = await load(route);
      real.push(...METHODS.filter((m) => m in mod).map((m) => `${route} ${m}`));
    }
    expect(real.length).toBeGreaterThanOrEqual(25);
    expect([...declared].sort()).toEqual(real.sort());
  });

  describe.each(Object.entries(MATRIX))("%s", (key, entry) => {
    if (mode === "integrated" && STANDALONE_ONLY.test(key.split(" ")[0])) {
      it("no existe en integrated: 404 incluso para un superadmin", async () => {
        setSession(await sessionFor("superadmin"));
        expect(await call(key, entry)).toBe(404);
      });
      return;
    }
    const allow = Array.isArray(entry.allow) ? entry.allow : entry.allow[mode];

    it("sin sesión ⇒ 401", async () => {
      setSession(null);
      expect(await call(key, entry)).toBe(401);
    });

    it.each<Profile>(["desactivado", "lector", "empleado", "admin", "superadmin"])("%s", async (profile) => {
      setSession(await sessionFor(profile));
      const status = await call(key, entry);
      if (!allow.includes(profile)) return expect(status).toBe(403);
      expect([401, 403]).not.toContain(status);
      expect(status).toBeLessThan(500);
    });
  });
}
