// NORMA: las consultas de una pantalla, de un reporte o de un cierre no crecen con el número de
// productos. Una consulta por producto no se nota con 5 en local; con 200 contra una base remota
// es una espera, y dentro de una transacción Turso la corta. Toda ruta GET nueva entra sola: las
// lee de la matriz de rutas.

import { jsonRequest, routeParams, testUser } from "@/test/db"; // primero: fija la base de pruebas
import { NextRequest } from "next/server";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";

const consultas = vi.hoisted(() => ({ n: 0 }));
vi.mock("@/lib/db", async (importOriginal) => {
  const { prisma } = await importOriginal<typeof import("@/lib/db")>();
  return {
    prisma: prisma.$extends({
      query: {
        $allOperations({ args, query }) {
          consultas.n++;
          return query(args);
        },
      },
    }),
  };
});
let session: ReturnType<typeof testUser> | null = null;
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => session) }));

import { prisma } from "@/lib/db";
import { businessToday } from "@/lib/dates";
import { baseRolePermissions } from "@/lib/roles";
import { MATRIX } from "@/test/route-matrix";
import { PATCH as patchDaily } from "../daily-inventory/[id]/route";
import { POST as openDaily } from "../daily-inventory/route";

type Handler = (req: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
// `admin/*` solo existe en modo standalone.
const GETS = Object.entries(MATRIX).filter(([k]) => / GET/.test(k) && !k.startsWith("admin/"));

beforeAll(async () => {
  session = testUser([...baseRolePermissions("SUPERADMIN"), "inventory:daily:cocina:open", "inventory:daily:cocina:close"], "SUPERADMIN");
  await prisma.category.create({ data: { id: "cat", name: "Cocina", slug: "cocina" } });
  await prisma.product.create({ data: { id: "prod", name: "Harina", unit: "kg", categoryId: "cat" } });
  await prisma.dailyInventory.create({ data: { id: "vieja", date: "2026-01-10", status: "closed", categoryId: "cat", userId: "u", userName: "U" } });
});

/** `cuantos` productos más, bajo mínimo, con movimientos y en una jornada vieja. */
async function crecer(cuantos: number, prefijo: string) {
  const ids = Array.from({ length: cuantos }, (_, i) => `${prefijo}-${i}`);
  await prisma.product.createMany({ data: ids.map((id) => ({ id, name: id, unit: "kg", currentStock: 5, minStock: 8, categoryId: "cat" })) });
  await prisma.stockMovement.createMany({
    data: ids.flatMap((productId) => [1, 2, 3].map((quantity) => ({ productId, type: "ENTRY", quantity, userId: "u", userName: "U" }))),
  });
  await prisma.dailyInventoryItem.createMany({ data: ids.map((productId) => ({ dailyInventoryId: "vieja", productId, initialCount: 5, finalCount: 5 })) });
}

async function contar(fn: () => Promise<Response>, clave: string) {
  consultas.n = 0;
  const res = await fn();
  await res.arrayBuffer();
  expect(res.status, clave).toBeLessThan(300);
  return consultas.n;
}

async function medir() {
  const porRuta: Record<string, number> = {};
  for (const [clave, e] of GETS) {
    const ruta = clave.split(" ")[0];
    const mod = (await import(/* @vite-ignore */ pathToFileURL(path.resolve(__dirname, "..", ruta, "route.ts")).href)) as { GET: Handler };
    const req = new NextRequest(`http://localhost/api/${ruta}?${e.query ?? ""}`);
    porRuta[clave] = await contar(() => mod.GET(req, { params: Promise.resolve({ id: e.id ?? "" }) }), clave);
  }
  // Abrir y cerrar la jornada de hoy con todos los productos: cada uno cambia su stock.
  const productos = await prisma.product.findMany({ select: { id: true } });
  const url = "http://localhost/api/daily-inventory";
  const items = productos.map((p) => ({ productId: p.id, initialCount: 7 }));
  porRuta.abrir = await contar(
    () => openDaily(new NextRequest(jsonRequest("POST", { date: businessToday(), categoryId: "cat", items }, url))), "abrir");
  const { id } = await prisma.dailyInventory.findFirstOrThrow({ where: { status: "open" } });
  const finalCounts = productos.map((p) => ({ productId: p.id, finalCount: 6 }));
  porRuta.cerrar = await contar(
    () => patchDaily(new NextRequest(jsonRequest("PATCH", { finalCounts }, url)), routeParams(id)), "cerrar");
  expect(await prisma.stockMovement.count({ where: { source: "daily_nr_exit" } })).toBe(productos.length); // sí cerró todo
  await prisma.stockMovement.deleteMany({ where: { source: { not: null } } });
  await prisma.dailyInventory.delete({ where: { id } });
  return porRuta;
}

describe("con 10 y con 100 productos", () => {
  it("cada consulta, y abrir y cerrar una jornada, hacen los mismos viajes a la base", { timeout: 120_000 }, async () => {
    await crecer(10, "a");
    const con10 = await medir();
    await crecer(90, "b");
    const con100 = await medir();
    expect(Object.keys(con10).length).toBeGreaterThan(8);
    expect(con10.cerrar).toBeGreaterThan(5); // el contador cuenta, también dentro de la transacción
    expect(con100).toEqual(con10);
  });
});
