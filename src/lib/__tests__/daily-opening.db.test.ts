import "@/test/db"; // primero
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { laterManualNet, manualTotals, openingStocks } from "@/lib/daily-opening";
import { prisma } from "@/lib/db";

const DATE = "2026-07-15"; // jornada: del 15 a las 11:00Z al 16 a las 10:59:59.999Z
const move = (productId: string, quantity: number, createdAt: string, source: string | null = null) =>
  prisma.stockMovement.create({ data: { productId, type: "ADJUSTMENT", quantity, source, userId: "u", userName: "u", createdAt: new Date(createdAt) } });

beforeEach(async () => {
  await prisma.stockMovement.deleteMany();
  await prisma.product.deleteMany();
  for (const [id, currentStock] of [["a", 10], ["b", 4], ["c", 7]] as const) {
    await prisma.product.create({ data: { id, name: id, unit: "kg", currentStock } });
  }
});
afterAll(() => prisma.$disconnect());

describe("openingStocks: stock al empezar la jornada", () => {
  it("resta lo registrado a mano desde el inicio; lo anterior y lo automático no", async () => {
    await move("a", 3, "2026-07-15T11:00:00Z"); // primer instante de la jornada
    await move("a", 0.1, "2026-07-16T12:00:00Z"); // posterior: tampoco estaba al empezar
    await move("a", 5, "2026-07-15T10:59:59Z"); // jornada anterior
    await move("a", 7, "2026-07-15T12:00:00Z", "daily_close_adjust");
    await move("c", 1, "2026-07-15T12:00:00Z"); // no se pidió
    expect(await openingStocks(["a", "b"], DATE)).toEqual(new Map([["a", 6.9], ["b", 4]]));
  });
  it("sin productos no devuelve nada", async () => expect(await openingStocks([], DATE)).toEqual(new Map()));
});

describe("laterManualNet: lo registrado después de la jornada", () => {
  it("suma solo lo manual posterior al último instante", async () => {
    await move("a", 5, "2026-07-16T10:59:59.999Z");
    await move("a", 0.1, "2026-07-16T11:00:00Z");
    await move("a", 0.2, "2026-07-17T11:00:00Z");
    await move("a", 9, "2026-07-16T12:00:00Z", "daily_open_adjust");
    await move("c", 1, "2026-07-16T12:00:00Z");
    expect(await laterManualNet(["a", "b"], DATE)).toEqual(new Map([["a", 0.3]]));
  });
  it("sin productos no devuelve nada", async () => {
    await move("a", 1, "2026-07-17T11:00:00Z");
    expect(await laterManualNet([], DATE)).toEqual(new Map());
  });
});

describe("manualTotals", () => {
  it("lo positivo es entrada y lo negativo salida, solo del producto pedido y redondeado", () => {
    const m = (productId: string, quantity: number) => ({ productId, quantity });
    expect(manualTotals([m("a", 0.1), m("a", 0.2), m("a", -0.1), m("a", -0.2), m("b", 9), m("a", 0)], "a")).toEqual({ entries: 0.3, exits: 0.3 });
    expect(manualTotals([], "a")).toEqual({ entries: 0, exits: 0 });
  });
});
