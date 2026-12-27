// Filtros y reportes por jornada (6:00 a 5:59 en America/Bogota) contra una SQLite real.

import { jsonRequest, testUser } from "@/test/db"; // primero
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => testUser(["inventory:view", "inventory:reports:view"])) }));

import { prisma } from "@/lib/db";
import { GET as listMovements } from "../movements/route";
import { GET as report } from "../reports/route";

const list = async (query: string) => {
  const res = await listMovements(jsonRequest("GET", undefined, `http://localhost/api/movements?${query}`));
  const body = await res.json();
  return { status: res.status, notes: body.movements?.map((m: { notes: string }) => m.notes), total: body.total };
};

/** Hora de Bogotá (UTC−5) → instante. */
const at = (local: string) => new Date(`${local}-05:00`);
const move = (notes: string, local: string, quantity = 1) =>
  prisma.stockMovement.create({
    data: { productId: "a", type: quantity > 0 ? "ENTRY" : "EXIT", quantity, notes, userId: "u", userName: "u", createdAt: at(local) },
  });

beforeEach(async () => {
  await prisma.stockMovement.deleteMany();
  await prisma.product.deleteMany();
  await prisma.product.create({ data: { id: "a", name: "Harina", unit: "kg", currentStock: 10 } });
});
afterEach(() => vi.useRealTimers());
afterAll(() => prisma.$disconnect());

describe("GET /api/movements por fechas", () => {
  beforeEach(async () => {
    await move("5:59 del 15", "2026-07-15T05:59:59");
    await move("6:00 del 15", "2026-07-15T06:00:00");
    await move("22:00 del 15", "2026-07-15T22:00:00");
    await move("1:00 del 16", "2026-07-16T01:00:00");
    await move("6:00 del 16", "2026-07-16T06:00:00");
  });

  it("[NEG] una jornada va de 6:00 a 5:59 e incluye la madrugada siguiente", async () => {
    expect((await list("dateFrom=2026-07-15&dateTo=2026-07-15")).notes).toEqual(["1:00 del 16", "22:00 del 15", "6:00 del 15"]);
  });

  it("[NEG] el total respeta el filtro de fechas", async () => {
    expect((await list("dateFrom=2026-07-16")).total).toBe(1);
    expect((await list("dateTo=2026-07-14")).total).toBe(1);
    expect((await list("type=ENTRY")).total).toBe(5);
  });

  it.each(["dateFrom=hoy", "dateTo=2026-02-31", "dateFrom=2026-7-1"])("[NEG] %s responde 400, no 500", async (query) => {
    expect((await list(query)).status).toBe(400);
  });

  it.each(["page=abc", "page=-3", "page=0", "page=1e99", "page="])("[NEG] %s no rompe la consulta", async (query) => {
    expect((await list(query)).status).toBe(200);
  });
});

describe("GET /api/reports por período", () => {
  const rows = async (period: string) => {
    const res = await report(jsonRequest("GET", undefined, `http://localhost/api/reports?period=${period}`));
    return (await res.json()).rows[0];
  };

  // Miércoles 15 a la 1:00: la jornada sigue siendo el martes 14.
  it.each([
    ["week", "2026-07-15T01:00:00", "2026-07-13"],
    ["fortnight", "2026-07-16T01:00:00", "2026-07-01"], // el 16 a la 1:00 aún es primera quincena
    ["fortnight", "2026-07-16T07:00:00", "2026-07-16"],
    ["month", "2026-08-01T05:59:00", "2026-07-01"], // el mes cambia a las 6:00 del día 1
    ["week", "2026-07-19T12:00:00", "2026-07-13"], // domingo
  ])("%s visto el %s empieza el %s a las 6:00", async (period, now, start) => {
    vi.useFakeTimers({ toFake: ["Date"], now: at(now) });
    await move("antes", `${start}T05:59:59`, 3);
    await move("primero", `${start}T06:00:00`, 4);
    await move("salida", `${start}T08:00:00`, -1.5);
    expect(await rows(period)).toMatchObject({ entries: 4, exits: 1.5, currentStock: 10, stockInitial: 7.5 });
  });

  it("«todo» suma el historial completo", async () => {
    await move("viejo", "2020-01-01T12:00:00", 4);
    expect(await rows("all")).toMatchObject({ entries: 4, exits: 0, stockInitial: 6 });
  });
});
