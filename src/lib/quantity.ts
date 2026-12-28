// Precisión única de las cantidades: 3 decimales (1 gramo en kg, 1 mililitro en litros).
//
// SQLite guarda las cantidades como Float, y 0.1 + 0.2 no da 0.3. Sin una precisión fija,
// sacar 0.9 y luego 0.1 de un stock de 1 fallaba por «Stock insuficiente», y un cierre exacto
// pedía justificar una entrada de 0.00. Regla: toda cantidad se redondea al entrar, al sumar y
// al guardar, con `roundQty`; después de eso se compara con normalidad.

export const QTY_DECIMALS = 3;
const FACTOR = 10 ** QTY_DECIMALS;

/** Redondea a la precisión única. El medio se aleja del cero: 0.0005 → 0.001 y −0.0005 → −0.001. */
export function roundQty(n: number): number {
  const scaled = Math.abs(n) * FACTOR;
  // El margen relativo corrige productos como 1.0005 * 1000 = 1000.4999999999999.
  const r = Math.round(scaled * (1 + Number.EPSILON * 4)) / FACTOR;
  return r === 0 ? 0 : Math.sign(n) * r; // nunca −0
}

/** Suma redondeada. */
export function sumQty(values: Iterable<number>): number {
  let total = 0;
  for (const v of values) total += v;
  return roundQty(total);
}

/**
 * Stock con el que quedará un producto al contar `counted` como inicial donde antes había `base`
 * (el stock de inicio del día, o el conteo inicial previo). Lo registrado durante el día se
 * conserva. Devuelve null si no queda en negativo.
 */
export function negativeAfterCount(counted: number, base: number, currentStock: number): number | null {
  const stock = roundQty(currentStock + counted - base);
  return stock < 0 ? stock : null;
}
