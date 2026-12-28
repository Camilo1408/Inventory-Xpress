// Propiedades de las rutas contra una SQLite real: secuencias al azar de movimientos,
// correcciones y acciones de jornada. La semilla es fija para que el CI sea repetible; para
// buscar más: FC_SEED=123 FC_RUNS=500 pnpm vitest run stock.property

import { jsonRequest, routeParams, testUser } from "@/test/db"; // primero
import { afterAll, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth", () => ({
  auth: vi.fn(async () => testUser(["inventory:view", "inventory:stock:count", "inventory:stock:adjust", "inventory:movements:edit"], "SUPERADMIN")),
}));

import { prisma } from "@/lib/db";
import { businessToday } from "@/lib/dates";
import { roundQty } from "@/lib/quantity";
import { POST as postMovement } from "../movements/route";
import { PATCH as patchMovement, DELETE as deleteMovement } from "../movements/[id]/route";
import { POST as openDaily } from "../daily-inventory/route";
import { PATCH as patchDaily, DELETE as discardDaily } from "../daily-inventory/[id]/route";

const INITIAL = 10;
const next = (method: string, body: unknown) => new NextRequest(jsonRequest(method, body, "http://localhost/api/x"));
// Enteros de gramos: `fc.double` daba casi siempre valores mínimos, que la ruta rechaza por inválidos.
const count = fc.integer({ min: 0, max: 30_000 }).map((g) => g / 1000);
const signed = fc.integer({ min: -30_000, max: 30_000 }).map((g) => g / 1000);

const command = fc.oneof(
  { weight: 5, arbitrary: fc.record({ op: fc.constant("move" as const), type: fc.constantFrom("ENTRY", "EXIT", "ADJUSTMENT"), quantity: signed }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("correct" as const), pick: fc.nat(), quantity: signed }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("remove" as const), pick: fc.nat() }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constantFrom("open" as const, "editInitial" as const), count }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("close" as const), count, entry: fc.option(count), exit: fc.option(count) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constantFrom("reopen" as const, "discard" as const) }) },
);
type Command = typeof command extends fc.Arbitrary<infer T> ? T : never;

/** Ejecuta la orden contra las rutas. null si no aplica (p. ej. cerrar sin jornada). */
async function run(c: Command): Promise<Response | null> {
  if (c.op === "move") return postMovement(jsonRequest("POST", { productId: "a", type: c.type, quantity: c.quantity }));
  if (c.op === "open") return openDaily(next("POST", { date: businessToday(), categoryId: "cat", items: [{ productId: "a", initialCount: c.count }] }));
  if (c.op === "correct" || c.op === "remove") {
    const all = await prisma.stockMovement.findMany({ select: { id: true }, orderBy: { id: "asc" } });
    if (all.length === 0) return null;
    const params = routeParams(all[c.pick % all.length].id);
    return c.op === "correct" ? patchMovement(jsonRequest("PATCH", { quantity: c.quantity }), params) : deleteMovement(jsonRequest("DELETE"), params);
  }
  const daily = await prisma.dailyInventory.findFirst();
  if (!daily) return null;
  const patch = (body: unknown) => patchDaily(next("PATCH", body), routeParams(daily.id));
  switch (c.op) {
    case "editInitial": return patch({ action: "editInitial", initialCounts: [{ productId: "a", initialCount: c.count }] });
    case "close": return patch({
      finalCounts: [{ productId: "a", finalCount: c.count, unregisteredEntry: c.entry, unregisteredExit: c.exit, entryReason: "x", entryTime: "10:00" }],
    });
    case "reopen": return patch({ action: "reopen", reason: "x" });
    case "discard": return discardDaily(next("DELETE", { reason: "x" }), routeParams(daily.id));
  }
}

afterAll(() => prisma.$disconnect());

it("cualquier secuencia: stock = inicial + Σ movimientos; ningún movimiento ni conteo lo vuelve negativo; cerrar lo deja en el conteo", async () => {
  const seen = new Map<string, number>();
  await fc.assert(
    fc.asyncProperty(fc.array(command, { minLength: 4, maxLength: 20 }), async (commands) => {
      await prisma.stockMovement.deleteMany();
      await prisma.dailyInventory.deleteMany();
      await prisma.product.deleteMany();
      await prisma.category.deleteMany();
      await prisma.category.create({ data: { id: "cat", name: "Cocina", slug: "cocina" } });
      await prisma.product.create({ data: { id: "a", name: "Harina", unit: "kg", categoryId: "cat", currentStock: INITIAL } });

      let before = INITIAL;
      for (const c of commands) {
        const res = await run(c);
        if (!res) continue;
        expect(res.status, JSON.stringify(c)).toBeLessThan(500);
        const { currentStock: stock } = await prisma.product.findUniqueOrThrow({ where: { id: "a" } });
        const { _sum } = await prisma.stockMovement.aggregate({ _sum: { quantity: true } });
        expect(stock, JSON.stringify(c)).toBe(roundQty(INITIAL + (_sum.quantity ?? 0)));
        if (!res.ok) expect(stock, `rechazada: ${JSON.stringify(c)}`).toBe(before);
        // Solo descartar una jornada sin cierre previo puede dejarlo negativo (ver DOCUMENTACION §25).
        if (c.op !== "discard" && stock < 0) expect(stock, JSON.stringify(c)).toBeGreaterThanOrEqual(before);
        if (c.op === "open" && res.ok) expect(stock).toBeGreaterThanOrEqual(0);
        if (c.op === "close" && res.ok) expect(stock).toBe(c.count);
        if (res.ok) seen.set(c.op, (seen.get(c.op) ?? 0) + 1);
        before = stock;
      }
    }),
    { numRuns: Number(process.env.FC_RUNS ?? 40), seed: Number(process.env.FC_SEED ?? 20261227) },
  );
  // La prueba no vale si las órdenes nunca llegan a aplicarse.
  expect([...seen.keys()].sort()).toEqual(["close", "correct", "discard", "editInitial", "move", "open", "remove", "reopen"]);
}, 60_000);
