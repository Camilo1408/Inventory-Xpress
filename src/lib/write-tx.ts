// Transacciones de escritura sobre SQLite/Turso.
//
// Una transacción de Prisma aquí es DEFERRED: hasta su primera escritura no toma el turno, y
// dos peticiones simultáneas pueden leer el mismo stock y aplicar las dos su cambio. Por eso
// toda operación que lea para decidir debe:
//   1. empezar con `lockRow` (una escritura vacía que toma el turno), y
//   2. leer y validar DESPUÉS, dentro de la misma transacción.
// La segunda petición espera su turno y ya ve lo que dejó la primera.

import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";

export type Tx = Prisma.TransactionClient;

const MAX_ATTEMPTS = 4;

/** La base estaba ocupada por otra escritura: nada quedó escrito y se puede repetir. */
function isBusy(err: unknown): boolean {
  const { code, message } = (err ?? {}) as { code?: string; message?: string };
  return code === "P2034" || code === "P1008" || /SQLITE_BUSY|database is locked/i.test(message ?? "");
}

/**
 * Ejecuta `fn` en una transacción y la repite si la base estaba ocupada. `fn` puede correr más
 * de una vez: no debe tener efectos fuera de `tx`.
 */
export async function writeTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(fn, { maxWait: 10_000, timeout: 15_000 });
    } catch (err) {
      if (attempt >= MAX_ATTEMPTS || !isBusy(err)) throw err;
      await new Promise((r) => setTimeout(r, 40 * 2 ** attempt * (0.5 + Math.random())));
    }
  }
}

/** Toma el turno de escritura de la base. Debe ser lo primero dentro de la transacción. */
export async function lockRow(tx: Tx, table: "Product" | "StockMovement" | "DailyInventory" | "User" | "Role" | "Category", id: string) {
  switch (table) {
    case "Product": return tx.$executeRaw`UPDATE "Product" SET "id" = "id" WHERE "id" = ${id}`;
    case "StockMovement": return tx.$executeRaw`UPDATE "StockMovement" SET "id" = "id" WHERE "id" = ${id}`;
    case "DailyInventory": return tx.$executeRaw`UPDATE "DailyInventory" SET "id" = "id" WHERE "id" = ${id}`;
    case "User": return tx.$executeRaw`UPDATE "User" SET "id" = "id" WHERE "id" = ${id}`;
    case "Category": return tx.$executeRaw`UPDATE "Category" SET "id" = "id" WHERE "id" = ${id}`;
    case "Role": return tx.$executeRaw`UPDATE "Role" SET "id" = "id" WHERE "id" = ${id}`;
  }
}
