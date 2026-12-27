// scripts/reconcile-stock.mjs contra una SQLite real: encuentra los descuadres y no escribe.

import "@/test/db"; // primero
import { spawnSync } from "node:child_process";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";

const run = (args: string[] = [], env: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, ["scripts/reconcile-stock.mjs", ...args], { encoding: "utf8", env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const product = (id: string, currentStock: number, movements: number[], extra: object = {}) =>
  prisma.product.create({
    data: {
      id, name: id, unit: "kg", currentStock, ...extra,
      movements: { create: movements.map((quantity) => ({ type: "ADJUSTMENT", quantity, userId: "u", userName: "u" })) },
    },
  });

beforeEach(async () => {
  await prisma.stockMovement.deleteMany();
  await prisma.product.deleteMany();
  await prisma.category.deleteMany();
});
afterAll(() => prisma.$disconnect());

describe("reconcile-stock", () => {
  it("si todo cuadra sale con 0; el error de coma flotante no cuenta como descuadre", async () => {
    await product("a", 0.3, [0.1, 0.2]);
    const { code, out } = run();
    expect(out).toContain("Productos revisados: 1. Por revisar: 0.");
    expect(code).toBe(0);
  });

  it("[NEG] lista descuadrados, negativos, partidas y botellas, sale con 2 y no cambia nada", async () => {
    await prisma.category.create({ data: { id: "coc", name: "Cócteles", slug: "cocteles" } });
    await product("bien", 5, [5]);
    await product("descuadrado", 7, [5]);
    await product("negativo", -2, [3, -5]);
    await product("partida", 4, []);
    await product("ron", 3, [3], { categoryId: "coc", bottleLevel: "half", reserveBottles: 1 });
    const before = await prisma.product.findMany();

    const { code, out } = run(["--json"]);
    const found = Object.fromEntries((JSON.parse(out).porRevisar as { id: string; problemas: string[]; diferencia: number }[]).map((r) => [r.id, r]));
    expect(code).toBe(2);
    expect(Object.keys(found).sort()).toEqual(["descuadrado", "negativo", "partida", "ron"]);
    expect(found.descuadrado).toMatchObject({ diferencia: 2, problemas: ["descuadrado"] });
    expect(found.negativo.problemas).toEqual(["negativo"]);
    expect(found.partida.problemas).toEqual(["sin movimientos (partida inicial)"]);
    expect(found.ron.problemas).toEqual(["botellas"]);
    expect(await prisma.product.findMany()).toEqual(before);
  });

  it("[NEG] una base que no existe es un error, no «todo cuadra»", () => {
    const { code, err } = run([], { TURSO_DATABASE_URL: "file:./no-existe.db" });
    expect(code).toBe(1);
    expect(err).toContain("No existe");
  });
});
