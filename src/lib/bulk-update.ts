// Actualiza muchas filas con UNA consulta. Prisma hace una por fila, y cada una es un viaje a
// Turso con el turno de escritura tomado: cerrar 89 productos hacía 279, y Turso corta una
// transacción que se alarga más de unos 5 segundos.

import type { Tx } from "@/lib/write-tx";

type Value = string | number | boolean | null;

/** Tablas y columnas que se pueden actualizar así. Nunca salen de una petición. */
type Columns = {
  Product: "currentStock" | "bottleLevel" | "reserveBottles" | "shotsCopeo";
  DailyInventoryItem:
    | "initialCount" | "finalCount" | "unregisteredEntry" | "unregisteredExit" | "unregEntryReason" | "unregEntryTime"
    | "bottleLevel" | "reserveBottles" | "shotsCopeo";
  StockMovement: "quantity" | "type" | "notes";
};
const HAS_UPDATED_AT = { Product: true, DailyInventoryItem: true, StockMovement: false } as const;

/**
 * Escribe `columns` en cada fila de `rows` por su `id`. Todas las filas traen las mismas
 * columnas. Cambiar `currentStock` exige crear su movimiento en la misma transacción.
 */
export async function bulkUpdate<T extends keyof Columns, C extends Columns[T]>(
  tx: Tx,
  table: T,
  columns: readonly C[],
  rows: readonly ({ id: string } & Record<C, Value>)[],
): Promise<void> {
  if (rows.length === 0) return;
  const set = columns.map((c) => `"${c}" = v."${c}"`);
  if (HAS_UPDATED_AT[table]) set.push(`"updatedAt" = ?`);
  const read = ["id", ...columns].map((c) => `json_extract(value, '$.${c}') AS "${c}"`);
  const sql = `UPDATE "${table}" SET ${set.join(", ")} FROM (SELECT ${read.join(", ")} FROM json_each(?)) AS v WHERE "${table}"."id" = v."id"`;
  const updated = await tx.$executeRawUnsafe(sql, ...(HAS_UPDATED_AT[table] ? [new Date()] : []), JSON.stringify(rows));
  if (updated !== rows.length) throw new Error(`bulkUpdate ${table}: se esperaban ${rows.length} filas y cambiaron ${updated}`);
}
