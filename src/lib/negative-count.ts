import { businessDayStart } from "@/lib/dates";
import type { prisma } from "@/lib/db";
import { HttpError } from "@/lib/http-error";
import { sumQty } from "@/lib/quantity";
import { formatStock } from "@/lib/utils";

// Un conteo inicial no puede dejar el stock en negativo (RN-I10). Si pasa, el conteo contradice
// las salidas ya registradas: casi siempre falta registrar una entrada. Se rechaza todo el conteo.

/** Productos que se nombran en el mensaje; el resto se cuenta. */
const MAX_NAMED = 3;

/** `rows`: stock con el que quedaría cada producto. Lanza 409 si alguno queda en negativo. */
export async function rejectNegativeCount(
  tx: Pick<typeof prisma, "stockMovement">,
  what: "abrir la jornada" | "guardar la corrección",
  date: string,
  rows: readonly { productId: string; name: string; unit: string; stock: number }[],
): Promise<void> {
  const negative = rows.filter((r) => r.stock < 0);
  if (negative.length === 0) return;

  const named = negative.slice(0, MAX_NAMED);
  const exits = await tx.stockMovement.findMany({
    where: {
      productId: { in: named.map((r) => r.productId) },
      source: null,
      quantity: { lt: 0 },
      createdAt: { gte: businessDayStart(date) },
    },
    select: { productId: true, quantity: true },
  });
  const detail = named.map((r) => {
    const out = -sumQty(exits.filter((m) => m.productId === r.productId).map((m) => m.quantity));
    return `${r.name} quedaría en ${formatStock(r.stock, r.unit)} (salidas registradas: ${formatStock(out, r.unit)})`;
  });
  const rest = negative.length - named.length;
  throw new HttpError(
    409,
    `No se puede ${what}: ${detail.join("; ")}${rest > 0 ? ` y ${rest} más` : ""}. ` +
      `Revisa el conteo, registra la entrada que falte o corrige la salida en Movimientos.`,
  );
}
