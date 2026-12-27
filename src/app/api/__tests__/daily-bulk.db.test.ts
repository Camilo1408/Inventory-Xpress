// Abrir y cerrar una categoría grande hace un número fijo de consultas: con una por producto,
// el cierre se acerca al límite de unos 5 s que Turso pone a una transacción.

import { jsonRequest, routeParams, testUser } from "@/test/db"; // primero
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createClient } from "@libsql/client";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => testUser(["inventory:view"], "SUPERADMIN")) }));

import { bulkUpdate } from "@/lib/bulk-update";
import { businessToday } from "@/lib/dates";
import { prisma } from "@/lib/db";
import { POST as openDaily } from "../daily-inventory/route";
import { PATCH as patchDaily } from "../daily-inventory/[id]/route";

const N = 60;
const ids = Array.from({ length: N }, (_, i) => `p${i}`);
const next = (method: string, body: unknown) => new NextRequest(jsonRequest(method, body, "http://localhost/api/x"));

let queries = 0;
beforeAll(async () => {
  // Cuenta lo que se ejecuta dentro de una transacción, en el cliente libSQL.
  const client = createClient({ url: "file::memory:" });
  const probe = await client.transaction("write");
  const proto = Object.getPrototypeOf(probe) as { execute: (...args: unknown[]) => unknown };
  await probe.rollback();
  client.close();
  const original = proto.execute;
  proto.execute = function (...args) { queries++; return original.apply(this, args); };

  await prisma.category.create({ data: { id: "c", name: "C", slug: "c" } });
  await prisma.product.createMany({ data: ids.map((id) => ({ id, name: id, unit: "u", currentStock: 10, categoryId: "c" })) });
});
afterAll(() => prisma.$disconnect());

const count = async (run: () => Promise<Response>) => {
  queries = 0;
  const res = await run();
  expect(res.ok).toBe(true);
  expect(queries).toBeGreaterThan(5); // el contador funciona
  return { queries, body: await res.json() };
};

it("[NEG] abrir, cerrar y recerrar 60 productos no hace una consulta por producto, y el stock queda bien", async () => {
  const opened = await count(() => openDaily(next("POST", { date: businessToday(), categoryId: "c", items: ids.map((productId) => ({ productId, initialCount: 9.5 })) })));
  expect(opened.queries).toBeLessThan(25);
  const params = () => routeParams(opened.body.inventory.id);
  const close = (final: number) => () => patchDaily(next("PATCH", { finalCounts: ids.map((productId) => ({ productId, finalCount: final })) }), params());

  expect((await count(close(5.123))).queries).toBeLessThan(25);
  await patchDaily(next("PATCH", { action: "reopen", reason: "x" }), params());
  expect((await count(close(4))).queries).toBeLessThan(25);

  const products = await prisma.product.findMany({ include: { movements: true, dailyItems: true } });
  for (const p of products) {
    expect(p.currentStock).toBe(4);
    expect(p.movements.map((m) => [m.source, m.quantity]).sort()).toEqual([["daily_nr_exit", -5.5], ["daily_open_adjust", -0.5]]);
    expect(p.dailyItems[0]).toMatchObject({ initialCount: 9.5, finalCount: 4, unregisteredExit: 5.5, unregisteredEntry: 0 });
    expect(p.updatedAt.getTime()).toBeGreaterThan(p.createdAt.getTime()); // fecha legible y al día
  }
});

it("[NEG] un producto repetido en el conteo responde 400", async () => {
  const twice = ["p0", "p0"].map((productId) => ({ productId, initialCount: 1, finalCount: 1 }));
  expect((await openDaily(next("POST", { date: "2026-01-01", categoryId: "c", items: twice }))).status).toBe(400);
  const { id } = await prisma.dailyInventory.findFirstOrThrow();
  await prisma.dailyInventory.update({ where: { id }, data: { status: "open" } });
  expect((await patchDaily(next("PATCH", { finalCounts: twice }), routeParams(id))).status).toBe(400);
  expect((await patchDaily(next("PATCH", { action: "editInitial", initialCounts: twice }), routeParams(id))).status).toBe(400);
});

it("[NEG] bulkUpdate revierte si falta alguna fila, y trata el texto como dato", async () => {
  const rows = [{ id: "p1", currentStock: 77 }, { id: "no-existe", currentStock: 1 }];
  await expect(prisma.$transaction((tx) => bulkUpdate(tx, "Product", ["currentStock"], rows))).rejects.toThrow("se esperaban 2");
  expect((await prisma.product.findUniqueOrThrow({ where: { id: "p1" } })).currentStock).toBe(4);
  const m = await prisma.stockMovement.findFirstOrThrow();
  const notes = `"'); DROP TABLE Product; -- ñ\\`;
  await prisma.$transaction((tx) => bulkUpdate(tx, "StockMovement", ["notes"], [{ id: m.id, notes }]));
  expect((await prisma.stockMovement.findUniqueOrThrow({ where: { id: m.id } })).notes).toBe(notes);
});
