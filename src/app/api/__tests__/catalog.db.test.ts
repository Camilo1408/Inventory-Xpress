// Productos, categorías y perfil contra una SQLite real: cada cambio deja su auditoría, y si
// algo falla a la mitad no queda nada a medias.

import { jsonRequest, routeParams, testUser } from "@/test/db-standalone"; // primero
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import bcrypt from "bcryptjs";

let session: ReturnType<typeof testUser>;
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => session) }));

import { prisma } from "@/lib/db";
import { ALL_PERMISSION_KEYS } from "@/lib/roles";
import { GET as listProducts, POST as createProduct } from "../products/route";
import { GET as getProduct, PATCH as patchProduct, DELETE as deleteProduct } from "../products/[id]/route";
import { GET as listCategories, POST as createCategory } from "../categories/route";
import { PATCH as patchCategory, DELETE as deleteCategory } from "../categories/[id]/route";
import { PATCH as patchProfile } from "../profile/route";
import { DELETE as deleteUser, PATCH as patchUser } from "../admin/users/[id]/route";
import { POST as createRole } from "../admin/roles/route";

const PASSWORD = "clave-de-prueba";
const post = (body: unknown) => jsonRequest("POST", body);
const editProduct = (id: string, body: unknown) => patchProduct(jsonRequest("PATCH", body), routeParams(id));
const dropProduct = (id: string, query = "") =>
  deleteProduct(jsonRequest("DELETE", undefined, `http://localhost/api/products/${id}${query}`), routeParams(id));
const editCategory = (id: string, body: unknown) => patchCategory(jsonRequest("PATCH", body), routeParams(id));
const dropCategory = (id: string) => deleteCategory(jsonRequest("DELETE"), routeParams(id));
const profile = (body: object) => patchProfile(jsonRequest("PATCH", { currentPassword: PASSWORD, ...body }));
const audits = async () => (await prisma.auditLog.findMany({ orderBy: { createdAt: "asc" } })).map((a) => `${a.action}: ${a.summary}`);

/** Hace fallar la auditoría, que es lo último que escribe cada operación. */
async function withBrokenAudit(fn: () => Promise<Response>) {
  await prisma.$executeRawUnsafe(`CREATE TRIGGER no_audit BEFORE INSERT ON "AuditLog" BEGIN SELECT RAISE(ABORT, 'x'); END`);
  try {
    expect((await fn()).status).toBe(500);
  } finally {
    await prisma.$executeRawUnsafe("DROP TRIGGER no_audit");
  }
}

beforeEach(async () => {
  await prisma.auditLog.deleteMany();
  await prisma.stockMovement.deleteMany();
  await prisma.product.deleteMany();
  await prisma.category.deleteMany({ where: { parentId: { not: null } } });
  await prisma.category.deleteMany();
  await prisma.user.deleteMany();
  await prisma.role.deleteMany();
  await prisma.category.create({ data: { id: "cocina", name: "Cocina", slug: "cocina", sortOrder: 1 } });
  await prisma.category.create({ data: { id: "secos", name: "Secos", slug: "secos", parentId: "cocina" } });
  await prisma.product.create({ data: { id: "a", name: "Harina", unit: "kg", minStock: 2, categoryId: "secos" } });
  const u = await prisma.user.create({ data: { username: "jefe", role: "SUPERADMIN", passwordHash: await bcrypt.hash(PASSWORD, 4) } });
  await prisma.user.create({ data: { id: "otro", username: "otro", role: "EMPLOYEE", passwordHash: "x" } });
  session = testUser([...ALL_PERMISSION_KEYS], "SUPERADMIN");
  session.user.id = u.id;
});
afterAll(() => prisma.$disconnect());

describe("productos", () => {
  it("crear lo guarda con su auditoría y se puede leer", async () => {
    const res = await createProduct(post({ name: " Sal ", unit: "kg", categoryId: "secos", minStock: 1.23456 }));
    expect(res.status).toBe(201);
    const { product } = await res.json();
    expect(product).toMatchObject({ name: "Sal", minStock: 1.235, currentStock: 0, category: { name: "Secos" } });
    expect(await audits()).toEqual(['product.create: Creó el producto "Sal" (kg)']);
    expect((await (await getProduct(jsonRequest("GET"), routeParams(product.id))).json()).product.name).toBe("Sal");
    expect((await (await listProducts(jsonRequest("GET", undefined, "http://localhost/api/products?categoryId=secos"))).json()).products).toHaveLength(2);
  });

  it.each([[{ unit: "kg", categoryId: "secos" }], [{ name: "Sal", unit: "kg" }], [{ name: "Sal", unit: "kg", categoryId: "no-existe" }]])(
    "[NEG] crear con %j responde 400 y no crea nada", async (body) => {
      expect((await createProduct(post(body))).status).toBe(400);
      expect(await prisma.product.count()).toBe(1);
    });

  it("editar deja escrito qué cambió; guardar sin cambios no ensucia la auditoría", async () => {
    expect((await editProduct("a", { name: "Harina 000", minStock: 5, categoryId: "cocina", active: false })).status).toBe(200);
    expect(await audits()).toEqual(['product.edit: Editó el producto "Harina 000": nombre Harina → Harina 000, categoría Secos → Cocina, stock mínimo 2 → 5, desactivado']);
    await editProduct("a", { name: "Harina 000" });
    expect(await audits()).toHaveLength(1);
  });

  it("[NEG] editar uno que no existe responde 404; vacío o con categoría inexistente, 400", async () => {
    expect((await editProduct("nadie", { name: "x" })).status).toBe(404);
    expect((await editProduct("a", { name: "  " })).status).toBe(400);
    expect((await editProduct("a", { categoryId: "no-existe" })).status).toBe(400);
  });

  it("solo `active` se gobierna por products:delete, aunque lleguen claves desconocidas", async () => {
    session = testUser(["inventory:view", "inventory:products:delete"]);
    expect((await editProduct("a", { active: false, desconocida: 1 })).status).toBe(200);
    expect(await prisma.product.findUniqueOrThrow({ where: { id: "a" } })).toMatchObject({ active: false, name: "Harina" });
  });

  it("[NEG] el stock no se puede cambiar editando el producto", async () => {
    await editProduct("a", { name: "Otra", currentStock: 99 });
    expect((await prisma.product.findUniqueOrThrow({ where: { id: "a" } })).currentStock).toBe(0);
  });

  it("desactivar conserva el producto; repetirlo no audita dos veces", async () => {
    expect((await dropProduct("a")).status).toBe(200);
    await dropProduct("a");
    expect((await prisma.product.findUniqueOrThrow({ where: { id: "a" } })).active).toBe(false);
    expect(await audits()).toHaveLength(1);
  });

  it("[NEG] borrado permanente: con historial 409, sin historial lo borra y lo audita", async () => {
    const m = await prisma.stockMovement.create({ data: { productId: "a", type: "ENTRY", quantity: 0, userId: "u", userName: "u" } });
    const res = await dropProduct("a", "?mode=hard");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "HAS_HISTORY", movements: 1, dailyItems: 0 });
    await prisma.stockMovement.delete({ where: { id: m.id } });
    expect((await dropProduct("a", "?mode=hard")).status).toBe(200);
    expect(await prisma.product.count()).toBe(0);
    expect(await audits()).toEqual(['product.delete: Borró permanentemente el producto "Harina"']);
    expect((await dropProduct("a", "?mode=hard")).status).toBe(404);
  });
});

describe("propietario", () => {
  it("borra permanentemente sin la clave, que Nómina no emite; un SUPERADMIN sin ella no puede", async () => {
    const keys = ALL_PERMISSION_KEYS.filter((k) => k !== "inventory:products:hard_delete");
    session = testUser([...keys], "SUPERADMIN");
    expect((await dropProduct("a", "?mode=hard")).status).toBe(403);
    session = testUser([...keys], "PROPRIETARY");
    expect((await dropProduct("a", "?mode=hard")).status).toBe(200);
    expect(await prisma.product.count()).toBe(0);
  });
});

describe("categorías", () => {
  it("crear una raíz registra sus permisos; el orden sigue al último", async () => {
    const res = await createCategory(post({ name: "Barra" }));
    expect(res.status).toBe(201);
    expect((await res.json()).category).toMatchObject({ slug: "barra", sortOrder: 2 });
    expect((await audits()).map((a) => a.split(":")[0]).sort()).toEqual(["category.create", "category.permissions.autocreate"]);
    expect((await (await listCategories()).json()).categories.map((c: { name: string }) => c.name)).toEqual(["Cocina", "Barra"]);
  });

  it("[NEG] cinco altas simultáneas con el mismo nombre crean una", async () => {
    const codes = (await Promise.all(Array.from({ length: 5 }, () => createCategory(post({ name: "Barra" }))))).map((r) => r.status).sort();
    expect(codes).toEqual([201, 409, 409, 409, 409]);
  });

  it.each([[{ name: " " }, 400], [{ name: "x", parentId: "no-existe" }, 404], [{ name: "x", parentId: "secos" }, 400]])(
    "[NEG] crear con %j responde %d", async (body, status) => expect((await createCategory(post(body))).status).toBe(status));

  it("renombrar conserva el slug (del que dependen los permisos) y se audita", async () => {
    expect((await editCategory("cocina", { name: "Cocina fría" })).status).toBe(200);
    expect(await prisma.category.findUniqueOrThrow({ where: { id: "cocina" } })).toMatchObject({ name: "Cocina fría", slug: "cocina" });
    expect(await audits()).toEqual(['category.edit: Editó la categoría "Cocina fría": nombre "Cocina" → "Cocina fría"']);
    expect((await editCategory("nadie", { name: "x" })).status).toBe(404);
    expect((await editCategory("cocina", { name: " " })).status).toBe(400);
  });

  it("eliminar deja los productos sin categoría y dice cuántos", async () => {
    expect((await dropCategory("cocina")).status).toBe(200);
    expect(await prisma.category.count()).toBe(0);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: "a" } })).categoryId).toBeNull();
    expect((await audits())[0]).toContain("1 subcategorías; 1 productos quedaron sin categoría");
    expect((await dropCategory("cocina")).status).toBe(404);
  });
});

describe("perfil", () => {
  it("cambia usuario y contraseña, y audita sin escribir la clave", async () => {
    const res = await profile({ newUsername: "jefa", newPassword: "otra-clave-larga" });
    expect(await res.json()).toEqual({ ok: true, username: "jefa" });
    const user = await prisma.user.findUniqueOrThrow({ where: { username: "jefa" } });
    expect(await bcrypt.compare("otra-clave-larga", user.passwordHash)).toBe(true);
    expect(await audits()).toEqual(['profile.edit: Cambió sus propios datos de acceso: usuario "jefe" → "jefa", contraseña']);
  });

  it.each([
    [{ currentPassword: "" }, 400], [{ currentPassword: "mala" }, 401], [{}, 400], [{ newUsername: "a b c" }, 400],
    [{ newUsername: "otro" }, 409], [{ newPassword: "corta" }, 400],
  ])("[NEG] con %j responde %d y no cambia nada", async (body, status) => {
    expect((await profile(body)).status).toBe(status);
    expect(await prisma.user.count({ where: { username: "jefe" } })).toBe(1);
    expect(await audits()).toEqual([]);
  });
});

describe("[NEG] si falla la auditoría, el cambio no se guarda", () => {
  const product = () => prisma.product.findUnique({ where: { id: "a" } });
  it.each<[string, () => Promise<Response>, () => Promise<unknown>]>([
    ["crear producto", () => createProduct(post({ name: "Sal", unit: "kg", categoryId: "secos" })), () => prisma.product.count()],
    ["editar producto", () => editProduct("a", { name: "Otra" }), product],
    ["desactivar producto", () => dropProduct("a"), product],
    ["borrar producto", () => dropProduct("a", "?mode=hard"), product],
    ["crear categoría", () => createCategory(post({ name: "Barra" })), () => prisma.category.count()],
    ["editar categoría", () => editCategory("cocina", { name: "Otra" }), () => prisma.category.findMany()],
    ["eliminar categoría", () => dropCategory("cocina"), async () => [await prisma.category.count(), await product()]],
    ["perfil", () => profile({ newUsername: "jefa" }), () => prisma.user.findMany()],
    ["editar usuario", () => patchUser(jsonRequest("PATCH", { name: "Otra" }), routeParams("otro")), () => prisma.user.findMany()],
    ["desactivar usuario", () => deleteUser(jsonRequest("DELETE"), routeParams("otro")), () => prisma.user.findMany()],
    ["crear rol", () => createRole(post({ name: "Bodega", permissions: ["inventory:view"] })), () => prisma.role.count()],
  ])("%s", async (_, action, state) => {
    const before = await state();
    await withBrokenAudit(action);
    expect(await state()).toEqual(before);
  });
});
