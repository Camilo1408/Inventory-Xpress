import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import type { Prisma } from "@/generated/prisma/client";
import { canEditMovements } from "@/lib/permissions";
import { isBottleTrackedSlug } from "@/lib/bottle";
import { toBusinessDate } from "@/lib/dates";
import { auditInTx } from "@/lib/audit";
import { HttpError } from "@/lib/http-error";
import { roundQty } from "@/lib/quantity";
import { apiRoute, handleHttpErrors } from "@/lib/route-errors";
import { lockRow, writeTx, type Tx } from "@/lib/write-tx";
import { z } from "zod";
import { parseBody, quantityField } from "@/lib/api-body";

const correctMovementSchema = z.object({
  quantity: quantityField("Cantidad inválida").optional(),
  notes: z.string({ error: "Notas inválidas" }).nullable().optional(),
});

/** Corrección de movimientos manuales (source = null): editar cantidad/notas o
 *  eliminar. Los auto-generados (cierres de jornada, ajustes de nivel, aperturas)
 *  se corrigen desde sus flujos propios, nunca desde aquí.
 *
 *  Regla de jornadas: si la jornada del día del movimiento (categoría raíz del
 *  producto) está CERRADA, el movimiento queda bloqueado — hay que reabrirla
 *  primero para que el cierre siga siendo una foto consistente. */

const MANUAL_TYPES = ["ENTRY", "EXIT", "ADJUSTMENT"];

interface LoadedMovement {
  movement: {
    id: string;
    productId: string;
    type: string;
    quantity: number;
    notes: string | null;
    createdAt: Date;
  };
  product: {
    id: string;
    name: string;
    unit: string;
    currentStock: number;
    bottleLevel: string | null;
    reserveBottles: number | null;
  };
  isBottle: boolean;
}

/** Toma el turno, carga el movimiento y comprueba que se pueda corregir. */
async function loadEditableMovement(tx: Tx, id: string): Promise<LoadedMovement> {
  await lockRow(tx, "StockMovement", id);
  const movement = await tx.stockMovement.findUnique({
    where: { id },
    select: {
      id: true, productId: true, type: true, quantity: true, notes: true,
      source: true, createdAt: true,
      product: {
        select: {
          id: true, name: true, unit: true, currentStock: true,
          bottleLevel: true, reserveBottles: true,
          category: { select: { id: true, parentId: true, slug: true } },
        },
      },
    },
  });
  if (!movement) throw new HttpError(404, "Movimiento no encontrado");

  if (movement.source !== null || !MANUAL_TYPES.includes(movement.type)) {
    throw new HttpError(
      400,
      "Solo se pueden corregir movimientos manuales. Los generados por el inventario diario o el ajuste de nivel se corrigen desde su propio flujo.",
    );
  }

  const isBottle = isBottleTrackedSlug(movement.product.category?.slug);
  // ADJUSTMENT manual sobre producto de botella no existe en el flujo actual;
  // si apareciera uno legado, corregirlo tocaría nivel/reserva sin criterio claro.
  if (isBottle && movement.type === "ADJUSTMENT") {
    throw new HttpError(400, "Los ajustes de licores de cócteles se corrigen con 'Ajuste Nivel'.");
  }

  // Jornada cerrada del día del movimiento → bloqueado (reabrir primero).
  const cat = movement.product.category;
  const rootCategoryId = cat ? (cat.parentId ?? cat.id) : null;
  if (rootCategoryId) {
    const jornada = await tx.dailyInventory.findUnique({
      where: { date_categoryId: { date: toBusinessDate(movement.createdAt), categoryId: rootCategoryId } },
      select: { status: true },
    });
    if (jornada?.status === "closed") {
      throw new HttpError(
        409,
        "La jornada de ese día está cerrada. Reábrela desde Inventario Diario para poder corregir el movimiento.",
      );
    }
  }

  return {
    movement: {
      id: movement.id, productId: movement.productId, type: movement.type,
      quantity: movement.quantity, notes: movement.notes, createdAt: movement.createdAt,
    },
    product: {
      id: movement.product.id, name: movement.product.name, unit: movement.product.unit,
      currentStock: movement.product.currentStock,
      bottleLevel: movement.product.bottleLevel, reserveBottles: movement.product.reserveBottles,
    },
    isBottle,
  };
}

/** Aplica un delta de cantidad al producto validando que nada quede negativo.
 *  Devuelve los datos del update. */
function productUpdateForDelta(loaded: LoadedMovement, delta: number): Prisma.ProductUpdateInput {
  const { product, isBottle } = loaded;
  if (isBottle) {
    // ENTRY/EXIT de botella mueven solo la RESERVA; el nivel de la botella
    // abierta nunca se toca desde una corrección (para eso está Ajuste Nivel).
    const newReserve = (product.reserveBottles ?? 0) + delta;
    if (newReserve < 0) {
      throw new HttpError(400, `La corrección dejaría la reserva en ${newReserve}. Ajusta primero el estado de la botella.`);
    }
    return { reserveBottles: newReserve, currentStock: { increment: delta } };
  }
  const newStock = roundQty(product.currentStock + delta);
  if (newStock < 0) {
    throw new HttpError(400, `La corrección dejaría el stock en ${newStock}. Verifica la cantidad.`);
  }
  return { currentStock: newStock };
}

/** PATCH /api/movements/[id] — body { quantity?, notes? } */
async function handlePatch(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canEditMovements(session.user)) {
    return NextResponse.json({ error: "Sin permiso para corregir movimientos" }, { status: 403 });
  }

  const { id } = await params;
  const parsed = await parseBody(req, correctMovementSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  const hasQuantity = body.quantity !== undefined;
  const hasNotes = body.notes !== undefined;
  if (!hasQuantity && !hasNotes) {
    return NextResponse.json({ error: "Nada que corregir: envía quantity y/o notes" }, { status: 400 });
  }
  if (hasQuantity && (typeof body.quantity !== "number" || !Number.isFinite(body.quantity) || body.quantity === 0)) {
    return NextResponse.json({ error: "Cantidad inválida" }, { status: 400 });
  }
  if (hasNotes && body.notes !== null && typeof body.notes !== "string") {
    return NextResponse.json({ error: "Notas inválidas" }, { status: 400 });
  }

  return handleHttpErrors(async () => {
    const updated = await writeTx(async (tx) => {
      const loaded = await loadEditableMovement(tx, id);
      const { movement, product, isBottle } = loaded;

      // Normalizar el signo por tipo, como en la creación: ENTRY positivo, EXIT
      // negativo, ADJUSTMENT con el signo que traiga. Botellas: enteros.
      let newQuantity = movement.quantity;
      if (body.quantity !== undefined) {
        const magnitude = isBottle ? Math.ceil(Math.abs(body.quantity)) : Math.abs(body.quantity);
        newQuantity =
          movement.type === "ENTRY" ? magnitude :
          movement.type === "EXIT"  ? -magnitude :
          body.quantity;
      }
      const newNotes = body.notes === undefined ? movement.notes : body.notes?.trim() || null;

      const delta = roundQty(newQuantity - movement.quantity);
      if (delta !== 0) {
        await tx.product.update({ where: { id: product.id }, data: productUpdateForDelta(loaded, delta) });
      }
      await auditInTx(tx, {
        action: "movement.edit", entityType: "StockMovement", entityId: movement.id,
        userId: session.user.id, userName: session.user.name ?? session.user.username,
        summary: `Corrección de movimiento ${movement.type} de ${product.name}: cantidad ${movement.quantity} → ${newQuantity}`,
      });
      return tx.stockMovement.update({
        where: { id: movement.id },
        data: { quantity: newQuantity, notes: newNotes },
      });
    });
    return NextResponse.json({ movement: updated });
  });
}

/** DELETE /api/movements/[id] — revierte el efecto en stock y elimina el registro. */
async function handleDelete(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canEditMovements(session.user)) {
    return NextResponse.json({ error: "Sin permiso para corregir movimientos" }, { status: 403 });
  }

  const { id } = await params;
  return handleHttpErrors(async () => {
    await writeTx(async (tx) => {
      const loaded = await loadEditableMovement(tx, id);
      const { movement, product } = loaded;

      const delta = roundQty(-movement.quantity); // revertir el efecto original
      if (delta !== 0) {
        await tx.product.update({ where: { id: product.id }, data: productUpdateForDelta(loaded, delta) });
      }
      await tx.stockMovement.delete({ where: { id: movement.id } });
      await auditInTx(tx, {
        action: "movement.delete", entityType: "StockMovement", entityId: movement.id,
        userId: session.user.id, userName: session.user.name ?? session.user.username,
        summary: `Eliminación de movimiento ${movement.type} de ${product.name} (cantidad ${movement.quantity})`,
      });
    });
    return NextResponse.json({ ok: true });
  });
}

export const PATCH = apiRoute(handlePatch);
export const DELETE = apiRoute(handleDelete);
