// Qué le hace al stock cada movimiento manual. Lógica pura: recibe el producto ya leído dentro
// de la transacción (ver write-tx.ts) y devuelve qué movimiento guardar y cómo queda el
// producto, o lanza el HttpError que ve el usuario.
//
// Regla única: el cambio de `currentStock` es SIEMPRE igual a la cantidad del movimiento, con
// la precisión de quantity.ts.

import type { Prisma } from "@/generated/prisma/client";
import { addBottleEntry, bottleStock, isBottleLevel } from "@/lib/bottle";
import { HttpError } from "@/lib/http-error";
import { roundQty } from "@/lib/quantity";

export type StockProduct = {
  currentStock: number;
  bottleLevel: string | null;
  reserveBottles: number | null;
};

export type MovementInput = {
  type: string;
  quantity?: number;
  notes?: string | null;
  bottleLevel?: string | null;
  reserveBottles?: number;
};

export type MovementPlan = {
  movement: { type: string; quantity: number; notes: string | null; source?: string };
  product: Prisma.ProductUpdateInput;
};

/** Producto numérico: entrada, salida o ajuste con signo. Nunca deja el stock en negativo. */
export function planNumericMovement(product: StockProduct, input: MovementInput): MovementPlan {
  if (input.type === "BOTTLE_ADJUST") throw new HttpError(400, "BOTTLE_ADJUST solo aplica a licores de cócteles");
  if (input.quantity === undefined) throw new HttpError(400, "quantity es requerido");

  const quantity =
    input.type === "ENTRY" ? Math.abs(input.quantity) :
    input.type === "EXIT"  ? -Math.abs(input.quantity) :
    input.quantity;

  // Sobre el delta ya normalizado: cubre la salida y el ajuste negativo.
  if (quantity === 0) throw new HttpError(400, "La cantidad no puede ser 0");
  const newStock = roundQty(product.currentStock + quantity);
  if (quantity < 0 && newStock < 0) throw new HttpError(400, "Stock insuficiente");

  return {
    movement: { type: input.type, quantity, notes: input.notes ?? null },
    product: { currentStock: newStock },
  };
}

/** Licor por nivel de botella: la entrada y la salida mueven la reserva; el ajuste fija el estado. */
export function planBottleMovement(product: StockProduct, input: MovementInput): MovementPlan {
  const reserve = product.reserveBottles ?? 0;

  if (input.type === "BOTTLE_ADJUST") {
    const level = isBottleLevel(input.bottleLevel) ? input.bottleLevel : null;
    const newReserve = input.reserveBottles === undefined ? reserve : Math.max(0, Math.floor(input.reserveBottles));
    const newStock = bottleStock(level, newReserve);
    const autoNote =
      `Ajuste nivel: ${product.bottleLevel ?? "sin botella"} → ${level ?? "sin botella"} | reserva: ${reserve} → ${newReserve}`;
    return {
      movement: {
        type: "ADJUSTMENT",
        source: "bottle_adjust",
        quantity: roundQty(newStock - product.currentStock),
        notes: input.notes?.trim() || autoNote,
      },
      product: { bottleLevel: level, reserveBottles: newReserve, currentStock: newStock },
    };
  }

  if (input.type === "ADJUSTMENT") {
    throw new HttpError(400, "Para licores de cócteles usa 'Ajuste Nivel' para cambiar el estado de la botella.");
  }

  if (input.quantity === undefined || input.quantity <= 0) throw new HttpError(400, "Cantidad debe ser mayor a 0");
  const qty = Math.ceil(input.quantity); // botellas enteras

  if (input.type === "ENTRY") {
    // Sin botella abierta ni reserva se destapa una "Llena" y el resto va a la reserva.
    const level = isBottleLevel(product.bottleLevel) ? product.bottleLevel : null;
    const next = addBottleEntry(level, reserve, qty);
    const opened = level === null && next.level !== null;
    return {
      movement: {
        type: "ENTRY",
        quantity: qty,
        notes: input.notes?.trim() || (opened ? `Entrada abrió botella (Llena) + ${next.reserve} en reserva` : null),
      },
      product: { bottleLevel: next.level, reserveBottles: next.reserve, currentStock: { increment: qty } },
    };
  }

  if (reserve < qty) throw new HttpError(400, `Reserva insuficiente (${reserve} disponibles en reserva)`);
  return {
    movement: { type: "EXIT", quantity: -qty, notes: input.notes ?? null },
    product: { reserveBottles: reserve - qty, currentStock: { increment: -qty } },
  };
}
