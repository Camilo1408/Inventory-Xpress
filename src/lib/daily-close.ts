// Cálculo del cierre de una jornada. Lógica pura: recibe lo leído dentro de la transacción y
// devuelve qué movimientos quedan y con cuánto stock termina el producto.
//
// Regla única: base + Σ movimientos del cierre = conteo final. Lo registrado DESPUÉS del día
// (cierre tardío) no forma parte del conteo y queda encima.

import { bottleStock } from "@/lib/bottle";
import { roundQty } from "@/lib/quantity";

/** Stock del producto antes de este cierre. */
export type CloseStock = {
  currentStock: number;
  /** Suma de los movimientos que dejó un cierre anterior de este mismo ítem: se reemplazan. */
  previousClose: number;
  /** Neto registrado a mano después del día de la jornada. */
  laterNet: number;
};

const baseOf = (s: CloseStock) => roundQty(s.currentStock - s.previousClose - s.laterNet);

export type NumericClose = {
  /** Entrada y salida no registradas, en positivo. */
  entry: number;
  exit: number;
  /** Diferencia que no explican ni los movimientos ni lo no registrado. */
  residual: number;
  newStock: number;
};

/**
 * Cierre de un producto numérico. La diferencia entre el conteo y lo esperado se atribuye al
 * lado que la persona NO escribió (null): sobrante → entrada, faltante → salida.
 */
export function planNumericClose(
  count: { initial: number; entries: number; exits: number; final: number; entry: number | null; exit: number | null },
  stock: CloseStock,
): NumericClose {
  let entry = count.entry ?? 0;
  let exit = count.exit ?? 0;
  const gap = roundQty(count.final - (count.initial + count.entries - count.exits + entry - exit));
  if (count.entry === null && gap > 0) entry = roundQty(entry + gap);
  if (count.exit === null && gap < 0) exit = roundQty(exit - gap);
  return {
    entry,
    exit,
    residual: roundQty(count.final - baseOf(stock) - entry + exit),
    newStock: roundQty(count.final + stock.laterNet),
  };
}

/** Cierre de un licor por botella. Lo registrado después se suma a la reserva contada. */
export function planBottleClose(count: { level: string | null; reserve: number }, stock: CloseStock) {
  const endOfDay = bottleStock(count.level, count.reserve);
  return {
    quantity: roundQty(endOfDay - baseOf(stock)),
    reserve: count.reserve + stock.laterNet,
    newStock: endOfDay + stock.laterNet,
  };
}
