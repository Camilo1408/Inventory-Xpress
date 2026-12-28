// Trabajar sobre una jornada PASADA cuando ya hay otra posterior del mismo producto (RN-I09):
// el conteo más reciente manda. Abrir, corregir, cerrar, reabrir o descartar la pasada arregla su
// historial, pero no toca el stock; la diferencia se compensa en la jornada que contó después.

import { jsonRequest, routeParams, testUser } from "@/test/db"; // primero
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => testUser(["inventory:view", "inventory:stock:count", "inventory:stock:adjust"], "SUPERADMIN")),
}));

import { prisma } from "@/lib/db";
import { businessToday } from "@/lib/dates";
import { roundQty } from "@/lib/quantity";
import { POST as postMovement } from "../movements/route";
import { POST as openDaily } from "../daily-inventory/route";
import { PATCH as patchDaily, DELETE as discardDaily } from "../daily-inventory/[id]/route";

const START = 10;
const today = businessToday();
const daysAgo = (n: number) => {
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
};
const yesterday = daysAgo(1);

const next = (method: string, body: unknown) => new NextRequest(jsonRequest(method, body, "http://localhost/api/x"));
const openRes = (date: string, item: object, categoryId = "cat") => openDaily(next("POST", { date, categoryId, items: [item] }));
const patch = (id: string, body: unknown) => patchDaily(next("PATCH", body), routeParams(id));
const move = (type: string, quantity: number, productId = "a") => postMovement(jsonRequest("POST", { productId, type, quantity }));

async function open(date: string, initialCount: number) {
  const res = await openRes(date, { productId: "a", initialCount });
  expect(res.status).toBe(201);
  return (await res.json()).inventory.id as string;
}
const closeBody = (finalCount: number) => ({ finalCounts: [{ productId: "a", finalCount, entryReason: "x", entryTime: "10:00" }] });
const close = async (id: string, finalCount: number) => expect((await patch(id, closeBody(finalCount))).status).toBe(200);
const reopen = async (id: string) => expect((await patch(id, { action: "reopen", reason: "x" })).status).toBe(200);

const product = (id = "a") => prisma.product.findUniqueOrThrow({ where: { id } });
/** Lo que cada jornada movió, por fecha y origen (sin los que quedaron en cero). */
async function byDay(productId = "a") {
  const items = await prisma.dailyInventoryItem.findMany({ where: { productId }, include: { dailyInventory: true } });
  const dateOf = new Map(items.map((i) => [i.id, i.dailyInventory.date]));
  const all = await prisma.stockMovement.findMany({ where: { productId, source: { not: null }, quantity: { not: 0 } } });
  return all
    .map((m) => [dateOf.get(m.dailyInventoryItemId ?? "") ?? "", m.source ?? "", m.quantity] as const)
    .sort((x, y) => `${x[0]}${x[1]}`.localeCompare(`${y[0]}${y[1]}`));
}
async function expectLedger(productId = "a", start = START) {
  const { _sum } = await prisma.stockMovement.aggregate({ where: { productId }, _sum: { quantity: true } });
  expect((await product(productId)).currentStock).toBe(roundQty(start + (_sum.quantity ?? 0)));
}

beforeEach(async () => {
  await prisma.stockMovement.deleteMany();
  await prisma.dailyInventory.deleteMany();
  await prisma.product.deleteMany();
  await prisma.category.deleteMany({ where: { parentId: { not: null } } });
  await prisma.category.deleteMany();
  await prisma.category.create({ data: { id: "cat", name: "Cocina", slug: "cocina" } });
  await prisma.product.create({ data: { id: "a", name: "Harina", unit: "kg", categoryId: "cat", currentStock: START } });
});
afterAll(() => prisma.$disconnect());

describe("Jornada pasada con otra posterior (RN-I09)", () => {
  it("volver a cerrar ayer sin cambiar nada no mueve nada", async () => {
    const past = await open(yesterday, 10);
    await close(past, 8);
    const now = await open(today, 8);
    await close(now, 5);
    const before = await byDay();
    await reopen(past);
    await close(past, 8);
    expect((await product()).currentStock).toBe(5);
    expect(await byDay()).toEqual(before);
    await expectLedger();
  });

  it("corregir el conteo final de ayer cambia su historial y la apertura de hoy, no el stock", async () => {
    const past = await open(yesterday, 10);
    await close(past, 8);
    const now = await open(today, 8);
    await move("EXIT", 1);
    await close(now, 5);
    await reopen(past);
    await close(past, 9);
    expect((await product()).currentStock).toBe(5);
    // Ayer quedaron 9 y hoy se contaron 8 al abrir: falta 1 entre las dos.
    expect(await byDay()).toEqual([[yesterday, "daily_nr_exit", -1], [today, "daily_nr_exit", -2], [today, "daily_open_adjust", -1]]);
    await expectLedger();
    // Volver al conteo original deshace la compensación.
    await reopen(past);
    await close(past, 8);
    expect(await byDay()).toEqual([[yesterday, "daily_nr_exit", -2], [today, "daily_nr_exit", -2]]);
  });

  it("cerrar tarde una jornada olvidada, con la de hoy ya cerrada, conserva el stock de hoy", async () => {
    const past = await open(yesterday, 10);
    const now = await open(today, 8); // sin cerrar ayer, la diferencia cae en la apertura
    await close(now, 5);
    await close(past, 8);
    expect((await product()).currentStock).toBe(5);
    expect(await byDay()).toEqual([[yesterday, "daily_nr_exit", -2], [today, "daily_nr_exit", -3]]);
    await expectLedger();
  });

  it("abrir y cerrar ayer cuando hoy ya se contó no cambia el stock, y parte de lo que había ayer", async () => {
    const now = await open(today, 8);
    await close(now, 5);
    const past = await open(yesterday, 10); // había 10: no hay nada que ajustar
    expect((await byDay()).filter(([d]) => d === yesterday)).toEqual([]);
    await close(past, 9);
    expect((await product()).currentStock).toBe(5);
    expect(await byDay()).toEqual([[yesterday, "daily_nr_exit", -1], [today, "daily_nr_exit", -3], [today, "daily_open_adjust", -1]]);
    await expectLedger();
  });

  it("corregir el conteo inicial de ayer tampoco cambia el stock de hoy", async () => {
    const past = await open(yesterday, 10);
    await open(today, 8);
    const edit = await patch(past, { action: "editInitial", initialCounts: [{ productId: "a", initialCount: 12 }] });
    expect(edit.status).toBe(200);
    expect((await product()).currentStock).toBe(8);
    expect(await byDay()).toEqual(expect.arrayContaining([[yesterday, "daily_open_adjust", 2], [today, "daily_open_adjust", -4]]));
    await expectLedger();
  });

  it("con varias posteriores compensa en la primera", async () => {
    const past = await open(daysAgo(2), 10);
    await close(past, 8);
    const middle = await open(yesterday, 8);
    await close(middle, 7);
    await open(today, 7);
    await reopen(past);
    await close(past, 6);
    expect((await product()).currentStock).toBe(7);
    expect(await byDay()).toEqual(expect.arrayContaining([[yesterday, "daily_open_adjust", 2]]));
    expect((await byDay()).filter(([d]) => d === today)).toEqual([]);
    await expectLedger();
  });

  it("lo que nadie volvió a contar sí queda en el conteo corregido", async () => {
    await prisma.product.create({ data: { id: "b", name: "Azúcar", unit: "kg", categoryId: "cat", currentStock: 5 } });
    const res = await openDaily(next("POST", { date: yesterday, categoryId: "cat", items: [{ productId: "a", initialCount: 10 }, { productId: "b", initialCount: 5 }] }));
    const past = (await res.json()).inventory.id;
    await open(today, 10); // solo `a`
    expect((await patch(past, { finalCounts: [{ productId: "a", finalCount: 9 }, { productId: "b", finalCount: 3 }] })).status).toBe(200);
    expect((await product("a")).currentStock).toBe(10);
    expect((await product("b")).currentStock).toBe(3);
    await expectLedger("a");
    await expectLedger("b", 5);
  });
});

describe("Licores por botella (RN-I04, RN-I09)", () => {
  const count = (bottleLevel: string | null, reserveBottles: number) => ({ finalCounts: [{ productId: "ron", bottleLevel, reserveBottles }] });
  const openRon = async (date: string) => (await (await openRes(date, { productId: "ron" }, "barra")).json()).inventory.id as string;
  beforeEach(async () => {
    await prisma.category.create({ data: { id: "barra", name: "Barra", slug: "barra" } });
    await prisma.category.create({ data: { id: "coc", name: "Cócteles", slug: "cocteles", parentId: "barra" } });
    await prisma.product.create({ data: { id: "ron", name: "Ron", unit: "botella", categoryId: "coc", currentStock: 3, bottleLevel: "half", reserveBottles: 2 } });
  });

  it("volver a cerrar ayer conserva el nivel y la reserva contados hoy", async () => {
    const past = await openRon(yesterday);
    await patch(past, count("quarter", 2));
    const now = await openRon(today);
    await move("ENTRY", 1, "ron");
    await patch(now, count("full", 1));
    await reopen(past);
    expect((await patch(past, count("half", 1))).status).toBe(200);
    expect(await product("ron")).toMatchObject({ currentStock: 2, bottleLevel: "full", reserveBottles: 1 });
    expect(await byDay("ron")).toEqual(expect.arrayContaining([[yesterday, "daily_close_bottle", -1], [today, "daily_close_bottle", -1]]));
    await expectLedger("ron", 3);
  });

  it("si la de hoy solo está abierta, nadie ha contado después: vale el cierre de ayer", async () => {
    const past = await openRon(yesterday);
    await openRon(today);
    await patch(past, count("quarter", 0));
    expect(await product("ron")).toMatchObject({ currentStock: 1, bottleLevel: "quarter", reserveBottles: 0 });
    await reopen(past);
    expect((await discardDaily(next("DELETE", { reason: "x" }), routeParams(past))).status).toBe(200);
    expect((await product("ron")).currentStock).toBe(3);
    await expectLedger("ron", 3);
  });
});

it("cualquier secuencia sobre dos días: el libro cuadra, y nada hecho sobre ayer mueve lo contado hoy", async () => {
  const count = fc.double({ min: 0, max: 30, noNaN: true }).map(roundQty);
  const day = fc.constantFrom(yesterday, today);
  const command = fc.oneof(
    { weight: 2, arbitrary: fc.record({ op: fc.constantFrom("ENTRY" as const, "EXIT" as const), count }) },
    { weight: 4, arbitrary: fc.record({ op: fc.constant("open" as const), day, count }) },
    { weight: 4, arbitrary: fc.record({ op: fc.constant("close" as const), day, count }) },
    { weight: 3, arbitrary: fc.record({ op: fc.constantFrom("reopen" as const, "editInitial" as const, "discard" as const), day, count }) },
  );
  const pastWithLater = new Map<string, number>();
  await fc.assert(
    fc.asyncProperty(fc.array(command, { minLength: 6, maxLength: 20 }), async (commands) => {
      await prisma.stockMovement.deleteMany();
      await prisma.dailyInventory.deleteMany();
      await prisma.product.update({ where: { id: "a" }, data: { currentStock: START } });
      for (const c of commands) {
        const before = (await product()).currentStock;
        const label = JSON.stringify(c);
        let res: Response;
        let past = false;
        if (!("day" in c)) res = await move(c.op, c.count);
        else {
          past = c.day === yesterday && (await prisma.dailyInventory.count({ where: { date: today } })) > 0;
          const daily = await prisma.dailyInventory.findFirst({ where: { date: c.day } });
          if (c.op === "open") res = await openRes(c.day, { productId: "a", initialCount: c.count });
          else if (!daily) continue;
          else if (c.op === "close") res = await patch(daily.id, closeBody(c.count));
          else if (c.op === "reopen") res = await patch(daily.id, { action: "reopen", reason: "x" });
          else if (c.op === "editInitial") res = await patch(daily.id, { action: "editInitial", initialCounts: [{ productId: "a", initialCount: c.count }] });
          else res = await discardDaily(next("DELETE", { reason: "x" }), routeParams(daily.id));
        }
        expect(res.status, label).toBeLessThan(500);
        await expectLedger();
        const after = (await product()).currentStock;
        if (past || !res.ok) expect(after, label).toBe(before);
        else if ("day" in c && c.op === "close" && c.day === today) expect(after, label).toBe(c.count);
        if (past && res.ok) pastWithLater.set(c.op, (pastWithLater.get(c.op) ?? 0) + 1);
      }
    }),
    { numRuns: Number(process.env.FC_RUNS ?? 40), seed: Number(process.env.FC_SEED ?? 20261228) },
  );
  expect([...pastWithLater.keys()].sort()).toEqual(["close", "discard", "editInitial", "open", "reopen"]);
}, 60_000);
