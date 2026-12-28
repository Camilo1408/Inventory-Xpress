import type { Prisma } from "@/generated/prisma/client";
import { isBottleTrackedSlug } from "@/lib/bottle";
import { bulkUpdate } from "@/lib/bulk-update";
import type { prisma } from "@/lib/db";
import { roundQty } from "@/lib/quantity";

// Jornadas POSTERIORES a la que se está tocando (RN-I09). Si alguna ya contó el producto, su
// stock viene de ese conteo, más reciente que cualquier corrección del pasado: abrir, corregir o
// cerrar la jornada pasada arregla su historial y no toca el stock. La diferencia aparece donde
// corresponde, entre las dos jornadas: en el movimiento con el que la siguiente contó.

type Db = Pick<typeof prisma, "dailyInventoryItem" | "stockMovement">;

export type LaterDailies = {
  /** Suma de lo que movieron las jornadas posteriores, por producto. */
  net: Map<string, number>;
  /** Productos ya contados después: ítem y movimiento de la primera jornada que los contó. */
  recount: Map<string, { itemId: string; source: string; date: string }>;
  /** Productos cuyo estado de cierre (nivel, shots/copeo) ya lo fijó una jornada posterior. */
  closed: Set<string>;
};

/**
 * Un producto numérico se cuenta al abrir la jornada; un licor por botella, solo al cerrarla (su
 * apertura no toca el stock).
 */
export async function laterDailies(productIds: string[], date: string, db: Db): Promise<LaterDailies> {
  const later: LaterDailies = { net: new Map(), recount: new Map(), closed: new Set() };
  if (productIds.length === 0) return later;
  const items = await db.dailyInventoryItem.findMany({
    where: { productId: { in: productIds }, dailyInventory: { date: { gt: date } } },
    select: {
      id: true, productId: true,
      dailyInventory: { select: { date: true, status: true, reopenedAt: true } },
      product: { select: { category: { select: { slug: true } } } },
    },
    orderBy: { dailyInventory: { date: "asc" } },
  });
  if (items.length === 0) return later;

  for (const { id, productId, dailyInventory: daily, product } of items) {
    // Reabierta conserva lo que movió su cierre.
    const wasClosed = daily.status === "closed" || daily.reopenedAt !== null;
    if (wasClosed) later.closed.add(productId);
    const bottle = isBottleTrackedSlug(product.category?.slug);
    if (later.recount.has(productId) || (bottle && !wasClosed)) continue;
    later.recount.set(productId, { itemId: id, source: bottle ? "daily_close_bottle" : "daily_open_adjust", date: daily.date });
  }

  const sums = await db.stockMovement.groupBy({
    by: ["productId"],
    where: { dailyInventoryItemId: { in: items.map((i) => i.id) } },
    _sum: { quantity: true },
  });
  for (const s of sums) later.net.set(s.productId, roundQty(s._sum.quantity ?? 0));
  return later;
}

/**
 * Compensa en la jornada que contó después lo que la pasada acaba de mover (`delta`), para que
 * stock = partida + Σ movimientos siga cuadrando sin tocar el stock. Solo recibe productos de `recount`.
 */
export async function compensateLater(
  tx: Prisma.TransactionClient,
  later: LaterDailies,
  deltas: readonly { productId: string; delta: number }[],
  by: { userId: string; userName: string; date: string },
): Promise<void> {
  const moved = deltas.flatMap(({ productId, delta }) => {
    const target = later.recount.get(productId);
    return target && delta !== 0 ? [{ productId, delta, ...target }] : [];
  });
  if (moved.length === 0) return;
  const existing = await tx.stockMovement.findMany({
    where: { dailyInventoryItemId: { in: moved.map((m) => m.itemId) }, source: { in: ["daily_open_adjust", "daily_close_bottle"] } },
    select: { id: true, dailyInventoryItemId: true, source: true, quantity: true },
  });
  const byKey = new Map(existing.map((m) => [`${m.dailyInventoryItemId}:${m.source}`, m]));

  const toEdit: { id: string; quantity: number }[] = [];
  const toCreate: Prisma.StockMovementCreateManyInput[] = [];
  for (const { productId, delta, itemId, source, date } of moved) {
    const current = byKey.get(`${itemId}:${source}`);
    if (current) toEdit.push({ id: current.id, quantity: roundQty(current.quantity - delta) });
    else {
      toCreate.push({
        productId, type: "ADJUSTMENT", quantity: roundQty(-delta), source, dailyInventoryItemId: itemId,
        userId: by.userId, userName: by.userName,
        notes: `Diferencia con la jornada del ${by.date}, corregida después — inventario diario ${date}`,
      });
    }
  }
  await bulkUpdate(tx, "StockMovement", ["quantity"], toEdit);
  if (toCreate.length > 0) await tx.stockMovement.createMany({ data: toCreate });
}
