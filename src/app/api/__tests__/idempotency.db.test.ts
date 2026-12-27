// Doble envío de movimientos contra una SQLite real.

import { jsonRequest, testUser } from "@/test/db"; // primero
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({ auth }));

import { prisma } from "@/lib/db";
import { createSubmissionKeys } from "@/lib/submission-key";
import { POST } from "../movements/route";

const KEY = "0123456789abcdef0123456789abcdef";
const PERMS = ["inventory:view", "inventory:stock:count"];
const send = (extra: object = {}) =>
  POST(jsonRequest("POST", { productId: "a", type: "ENTRY", quantity: 5, idempotencyKey: KEY, ...extra }));
const stock = async (id = "a") => (await prisma.product.findUniqueOrThrow({ where: { id } })).currentStock;

beforeEach(async () => {
  auth.mockResolvedValue(testUser(PERMS));
  await prisma.stockMovement.deleteMany();
  await prisma.product.deleteMany();
  for (const id of ["a", "b"]) await prisma.product.create({ data: { id, name: id, unit: "kg", currentStock: 10 } });
});
afterAll(() => prisma.$disconnect());

describe("POST /api/movements con clave de envío", () => {
  it("[NEG] repetir el envío devuelve el mismo movimiento y no vuelve a mover el stock", async () => {
    const first = await send();
    const second = await send();
    expect([first.status, second.status]).toEqual([201, 200]);
    const [a, b] = [await first.json(), await second.json()];
    expect(b.movement.id).toBe(a.movement.id);
    expect(b.product.currentStock).toBe(15);
    expect(await stock()).toBe(15);
    expect(await prisma.stockMovement.count()).toBe(1);
  });

  it("[NEG] diez envíos simultáneos con la misma clave registran uno", async () => {
    const codes = (await Promise.all(Array.from({ length: 10 }, () => send()))).map((r) => r.status);
    expect(codes.filter((c) => c === 201)).toHaveLength(1);
    expect(codes.filter((c) => c === 200)).toHaveLength(9);
    expect(await stock()).toBe(15);
  });

  it("[NEG] reintentar una salida que agotó el stock responde bien, no «Stock insuficiente»", async () => {
    await send({ type: "EXIT", quantity: 10 });
    expect((await send({ type: "EXIT", quantity: 10 })).status).toBe(200);
    expect(await stock()).toBe(0);
  });

  it("un envío rechazado no gasta la clave", async () => {
    expect((await send({ type: "EXIT", quantity: 50 })).status).toBe(400);
    expect((await send({ type: "EXIT", quantity: 5 })).status).toBe(201);
  });

  it("[NEG] la misma clave con otro producto responde 409", async () => {
    await send();
    expect((await send({ productId: "b" })).status).toBe(409);
    expect(await stock("b")).toBe(10);
  });

  it("[NEG] la clave de otro usuario no se confunde con la propia", async () => {
    await send();
    auth.mockResolvedValue({ user: { ...testUser(PERMS).user, id: "otro" } });
    expect((await send()).status).toBe(201);
    expect(await stock()).toBe(20);
  });

  it("sin clave (pestaña con la versión anterior) sigue funcionando", async () => {
    expect((await send({ idempotencyKey: undefined })).status).toBe(201);
  });

  it("[NEG] una clave mal formada responde 400", async () => {
    expect((await send({ idempotencyKey: "corta" })).status).toBe(400);
  });
});

describe("createSubmissionKeys", () => {
  it("repite la clave al reintentar y la cambia al confirmar o al cambiar los datos", () => {
    const keys = createSubmissionKeys();
    const first = keys.keyFor({ q: 1 });
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(keys.keyFor({ q: 1 })).toBe(first);
    expect(keys.keyFor({ q: 2 })).not.toBe(first);
    const again = keys.keyFor({ q: 1 });
    keys.confirm();
    expect(keys.keyFor({ q: 1 })).not.toBe(again);
  });
});
