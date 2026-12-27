// Peticiones simultáneas contra una SQLite real: el stock nunca queda negativo, ningún cambio
// se pierde ni se aplica dos veces, y cada jornada se abre, cierra, reabre y descarta una vez.

import { jsonRequest, routeParams, testUser } from "@/test/db"; // primero
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => testUser([], "SUPERADMIN")) }));
vi.mock("@/lib/permissions", async (original) => ({
  ...(await original<typeof import("@/lib/permissions")>()),
  canDoStockCount: () => true, canAdjustStock: () => true, canEditMovements: () => true,
}));

import { PrismaLibSql } from "@prisma/adapter-libsql";
import { PrismaClient } from "@/generated/prisma";
import { prisma } from "@/lib/db";
import { businessToday } from "@/lib/dates";
import { lockRow, writeTx } from "@/lib/write-tx";
import { POST as postMovement } from "../movements/route";
import { PATCH as patchMovement, DELETE as deleteMovement } from "../movements/[id]/route";
import { POST as openDaily } from "../daily-inventory/route";
import { PATCH as patchDaily, DELETE as discardDaily } from "../daily-inventory/[id]/route";

const today = businessToday();
const next = (method: string, body: unknown) => new NextRequest(jsonRequest(method, body, "http://localhost/api/x"));
const move = (body: unknown) => postMovement(jsonRequest("POST", body));
const open = (items: unknown[]) => openDaily(next("POST", { date: today, categoryId: "cat", items }));
const patch = (id: string, body: unknown) => patchDaily(next("PATCH", body), routeParams(id));
const discard = (id: string) => discardDaily(next("DELETE", { reason: "x" }), routeParams(id));

/** Lanza todas a la vez y devuelve los códigos ordenados. */
const codes = async (requests: Promise<Response>[]) => (await Promise.all(requests)).map((r) => r.status).sort();
const times = <T,>(n: number, fn: (i: number) => T) => Array.from({ length: n }, (_, i) => fn(i));

const product = (id: string) => prisma.product.findUniqueOrThrow({ where: { id } });
async function expectLedger(id: string, start: number) {
  const sum = await prisma.stockMovement.aggregate({ where: { productId: id }, _sum: { quantity: true } });
  expect((await product(id)).currentStock).toBeCloseTo(start + (sum._sum.quantity ?? 0), 9);
}

beforeEach(async () => {
  await prisma.auditLog.deleteMany();
  await prisma.stockMovement.deleteMany();
  await prisma.dailyInventory.deleteMany();
  await prisma.product.deleteMany();
  await prisma.category.deleteMany({ where: { parentId: { not: null } } });
  await prisma.category.deleteMany();
  await prisma.category.create({ data: { id: "cat", name: "Barra", slug: "barra" } });
  await prisma.category.create({ data: { id: "coc", name: "Cócteles", slug: "cocteles", parentId: "cat" } });
  await prisma.product.create({ data: { id: "a", name: "Harina", unit: "kg", currentStock: 10, categoryId: "cat" } });
  await prisma.product.create({ data: { id: "ron", name: "Ron", unit: "botella", currentStock: 4, bottleLevel: "half", reserveBottles: 3, categoryId: "coc" } });
});
afterAll(() => prisma.$disconnect());

describe("movimientos simultáneos", () => {
  it("[NEG] diez salidas de 3 sobre un stock de 10: pasan tres y el stock queda en 1", async () => {
    expect(await codes(times(10, () => move({ productId: "a", type: "EXIT", quantity: 3 })))).toEqual([201, 201, 201, ...times(7, () => 400)]);
    expect((await product("a")).currentStock).toBe(1);
    await expectLedger("a", 10);
  });

  it("[NEG] licor: diez salidas de una botella con tres en reserva: pasan tres", async () => {
    expect(await codes(times(10, () => move({ productId: "ron", type: "EXIT", quantity: 1 })))).toEqual([201, 201, 201, ...times(7, () => 400)]);
    expect(await product("ron")).toMatchObject({ reserveBottles: 0, currentStock: 1, bottleLevel: "half" });
    await expectLedger("ron", 4);
  });

  it("[NEG] licor: entradas, salidas y ajustes de nivel a la vez no pierden ninguna botella", async () => {
    await Promise.all([
      ...times(6, () => move({ productId: "ron", type: "ENTRY", quantity: 2 })),
      ...times(3, () => move({ productId: "ron", type: "EXIT", quantity: 1 })),
      ...times(3, () => move({ productId: "ron", type: "BOTTLE_ADJUST", bottleLevel: "quarter" })),
    ]);
    // Los ajustes solo cambian el nivel (no envían reserva): 3 + 12 − 3 en reserva.
    expect(await product("ron")).toMatchObject({ reserveBottles: 12, currentStock: 13, bottleLevel: "quarter" });
    await expectLedger("ron", 4);
  });

  it("[NEG] corregir o eliminar el mismo movimiento varias veces a la vez lo aplica una sola vez", async () => {
    const { movement } = (await (await move({ productId: "a", type: "ENTRY", quantity: 5 })).json()) as { movement: { id: string } };
    await codes(times(5, () => patchMovement(jsonRequest("PATCH", { quantity: 2 }), routeParams(movement.id))));
    expect((await product("a")).currentStock).toBe(12);
    expect(await codes(times(5, () => deleteMovement(jsonRequest("DELETE"), routeParams(movement.id))))).toEqual([200, 404, 404, 404, 404]);
    expect((await product("a")).currentStock).toBe(10);
  });
});

describe("la misma jornada a la vez", () => {
  const items = [{ productId: "a", initialCount: 8 }, { productId: "ron", bottleLevel: "half", reserveBottles: 3 }];
  const finals = { finalCounts: [{ productId: "a", finalCount: 6 }, { productId: "ron", bottleLevel: "quarter", reserveBottles: 1 }] };
  const openId = async () => ((await (await open(items)).json()) as { inventory: { id: string } }).inventory.id;

  it("abrir: una la crea y las demás reciben 409; el ajuste se aplica una vez", async () => {
    expect(await codes(times(5, () => open(items)))).toEqual([201, 409, 409, 409, 409]);
    expect((await product("a")).currentStock).toBe(8);
    await expectLedger("a", 10);
  });

  it("cerrar: una cierra y las demás reciben 409; el stock queda en el conteo", async () => {
    const id = await openId();
    expect(await codes(times(5, () => patch(id, finals)))).toEqual([200, 409, 409, 409, 409]);
    expect((await product("a")).currentStock).toBe(6);
    expect((await product("ron")).currentStock).toBe(2);
    await expectLedger("a", 10);
    await expectLedger("ron", 4);
    expect(await prisma.auditLog.count({ where: { action: "daily.close" } })).toBe(1);
  });

  it("reabrir: una reabre y las demás reciben 409", async () => {
    const id = await openId();
    await patch(id, finals);
    expect(await codes(times(4, () => patch(id, { action: "reopen", reason: "x" })))).toEqual([200, 409, 409, 409]);
  });

  it("descartar: una descarta y las demás reciben 404; el ajuste se revierte una vez", async () => {
    const id = await openId();
    expect(await codes(times(4, () => discard(id)))).toEqual([200, 404, 404, 404]);
    expect((await product("a")).currentStock).toBe(10);
    await expectLedger("a", 10);
  });

  it("[NEG] cerrar y descartar a la vez: solo una de las dos ocurre y el libro cuadra", async () => {
    const id = await openId();
    const [closed, discarded] = (await Promise.all([patch(id, finals), discard(id)])).map((r) => r.status);
    expect([[200, 409], [404, 200]]).toContainEqual([closed, discarded]);
    expect((await product("a")).currentStock).toBe(closed === 200 ? 6 : 10);
    await expectLedger("a", 10);
  });

  it("[NEG] movimientos durante el cierre: ninguno se pierde ni se borra", async () => {
    const id = await openId();
    await Promise.all([...times(4, () => move({ productId: "a", type: "ENTRY", quantity: 1 })), patch(id, finals), ...times(4, () => move({ productId: "a", type: "EXIT", quantity: 1 }))]);
    await expectLedger("a", 10);
    expect(await prisma.stockMovement.count({ where: { productId: "a", source: null } })).toBe(8);
  });

  it("[NEG] si falla el ajuste de apertura, no queda una jornada abierta a medias", async () => {
    await prisma.$executeRawUnsafe(`CREATE TRIGGER no_mov BEFORE INSERT ON "StockMovement" BEGIN SELECT RAISE(ABORT, 'x'); END`);
    try {
      expect((await open(items)).status).toBe(500);
      expect(await prisma.dailyInventory.count()).toBe(0);
    } finally {
      await prisma.$executeRawUnsafe("DROP TRIGGER no_mov");
    }
  });
});

describe("writeTx", () => {
  it("[NEG] si otro proceso está escribiendo, espera y reintenta en vez de fallar", async () => {
    const other = new PrismaClient({ adapter: new PrismaLibSql({ url: process.env.TURSO_DATABASE_URL! }) });
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    let locked = () => {};
    const isLocked = new Promise<void>((r) => { locked = r; });
    const holder = other.$transaction(async (tx) => { await lockRow(tx, "Product", "a"); locked(); await held; });
    await isLocked;
    setTimeout(release, 120);
    expect((await move({ productId: "a", type: "EXIT", quantity: 1 })).status).toBe(201);
    await holder;
    await other.$disconnect();
    expect((await product("a")).currentStock).toBe(9);
  });

  it("[NEG] un error que no es de base ocupada no se repite", async () => {
    const fn = vi.fn(async () => { throw new Error("otro"); });
    await expect(writeTx(fn)).rejects.toThrow("otro");
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
