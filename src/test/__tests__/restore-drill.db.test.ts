// Simulacro de restauración: dump real → copia temporal → comprobación.

import "@/test/db"; // primero
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";

const dir = mkdtempSync(path.join(tmpdir(), "simulacro-"));
const dump = path.join(dir, "backup.sql");
const run = (args: string[], env: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, args, { encoding: "utf8", env: { ...process.env, ...env } });
  return { code: r.status, out: r.stdout + r.stderr };
};

beforeAll(async () => {
  await prisma.product.create({
    data: { id: "p", name: "Piña d'oro", unit: "kg", currentStock: 5, movements: { create: { type: "ENTRY", quantity: 5, userId: "u", userName: "U" } } },
  });
  expect(run(["scripts/db-dump.mjs", dump], { DUMP_URL: process.env.TURSO_DATABASE_URL! }).code).toBe(0);
});
afterAll(async () => {
  await prisma.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

describe("restore-drill", () => {
  it("un backup sano se restaura, cuadra y no deja la copia", () => {
    const { code, out } = run(["scripts/restore-drill.mjs", dump]);
    expect(out).toContain("El backup sirve");
    expect(out).toMatch(/Product: 1/);
    expect(out).toContain("Por revisar: 0");
    expect(code).toBe(0);
    expect(readdirSync(".").filter((f) => f.startsWith(".simulacro-"))).toEqual([]);
  });

  it.each([
    ["le falta una fila", (s: string) => s.replace(/^INSERT INTO "StockMovement".*$/m, ""), /StockMovement: se esperaban 1 filas y hay 0/],
    ["está cortado", (s: string) => s.slice(0, s.length * 0.4), /NO sirve/],
    ["no es un dump", () => "hola", /no parece un dump/],
  ])("[NEG] si %s, lo dice y sale con 1", (_, damage, message) => {
    const broken = path.join(dir, "malo.sql");
    writeFileSync(broken, damage(readFileSync(dump, "utf8")));
    const { code, out } = run(["scripts/restore-drill.mjs", broken]);
    expect(out).toMatch(message);
    expect(code).toBe(1);
  });

  it("[NEG] un archivo cifrado o inexistente se rechaza", () => {
    expect(run(["scripts/restore-drill.mjs", path.join(dir, "nada.sql")]).code).toBe(1);
    expect(readdirSync(".").filter((f) => f.startsWith(".simulacro-"))).toEqual([]);
    const gpg = path.join(dir, "b.sql.gpg");
    writeFileSync(gpg, "x");
    expect(run(["scripts/restore-drill.mjs", gpg]).out).toContain("sigue cifrado");
  });
});
