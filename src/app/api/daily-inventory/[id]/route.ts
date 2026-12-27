import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canDailyCategory, canDoStockCount, canReopenDailyInventory, type DailyAction } from "@/lib/permissions";
import { isBottleTrackedSlug, isBottleLevel, isShotsCopeoTrackedSlug, bottleStock } from "@/lib/bottle";
import { audit, auditInTx } from "@/lib/audit";
import { HttpError } from "@/lib/http-error";
import { handleHttpErrors } from "@/lib/route-errors";
import { lockRow, writeTx } from "@/lib/write-tx";
import { NextRequest, NextResponse } from "next/server";
import { config } from "@/lib/config";
import { businessDayRange } from "@/lib/dates";
import { laterManualNet, openingStocks } from "@/lib/daily-opening";
import { z } from "zod";
import { parseBody, parseValue } from "@/lib/api-body";

// Los arreglos se validan en cada acción (después del permiso), como antes.
const patchDailySchema = z.object({
  action: z.string().nullish(),
  reason: z.string().nullish(),
  finalCounts: z.unknown().optional(),
  initialCounts: z.unknown().optional(),
});

const initialCountSchema = z.object({ productId: z.string(), initialCount: z.number() });

const finalCountSchema = z.object({
  productId: z.string(),
  finalCount: z.number().optional(),
  unregisteredEntry: z.number().nullish(),
  unregisteredExit: z.number().nullish(),
  entryReason: z.string().nullish(),
  entryTime: z.string().nullish(),
  bottleLevel: z.string().nullish(),
  reserveBottles: z.number().nullish(),
  shotsCopeo: z.boolean().nullish(),
});

const discardSchema = z.object({ reason: z.string().nullish() });

type FinalCountItem = z.output<typeof finalCountSchema>;

/** PATCH /api/daily-inventory/[id]
 *  body { finalCounts: [...] }                        → cerrar inventario (permiso :close de la categoría)
 *  body { action: "reopen" }                          → reabrir inventario (permiso :edit de la categoría)
 *  body { action: "editInitial", initialCounts: [...] } → corregir conteo inicial de una jornada ABIERTA
 *                                                         (permiso :edit de la categoría, igual que reabrir)
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!config.features.dailyInventory) {
    return NextResponse.json({ error: "Función no disponible" }, { status: 403 });
  }

  const { id } = await params;
  const parsed = await parseBody(req, patchDailySchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  // Resolver la categoría del registro para el gate por categoría.
  // Registros legados (categoryId NULL) caen a los gates globales previos.
  const meta = await prisma.dailyInventory.findUnique({ where: { id }, select: { categoryId: true } });
  if (!meta) return NextResponse.json({ error: "Inventario no encontrado" }, { status: 404 });

  let categorySlug: string | null = null;
  let categoryName: string | null = null;
  if (meta.categoryId) {
    const cat = await prisma.category.findUnique({ where: { id: meta.categoryId }, select: { slug: true, name: true } });
    categorySlug = cat?.slug ?? null;
    categoryName = cat?.name ?? null;
  }

  const userId   = session.user.id;
  const userName = session.user.name ?? session.user.username;

  const allowed = (action: Extract<DailyAction, "close" | "edit">) =>
    categorySlug
      ? canDailyCategory(session.user, categorySlug, action)
      : action === "edit"
      ? canReopenDailyInventory(session.user)
      : canDoStockCount(session.user);

  // ── Acción: corregir conteo inicial (jornada ABIERTA) ───────────────────────
  if (body.action === "editInitial") {
    if (!allowed("edit")) {
      await audit({
        action: "access.denied", entityType: "DailyInventory", entityId: id,
        categoryId: meta.categoryId, categoryName, userId, userName,
        summary: `Intento de editar conteo inicial${categoryName ? ` de ${categoryName}` : ""} sin permiso`, result: "denied",
      });
      return NextResponse.json({ error: "Sin permiso para editar el conteo inicial" }, { status: 403 });
    }

    if (!Array.isArray(body.initialCounts) || body.initialCounts.length === 0) {
      return NextResponse.json({ error: "initialCounts es requerido y debe tener al menos un elemento" }, { status: 400 });
    }
    const parsedCounts = parseValue(z.array(initialCountSchema), body.initialCounts, "Datos inválidos en initialCounts");
    if (!parsedCounts.ok) return parsedCounts.response;
    const initialCounts = parsedCounts.data;

    const invalid = initialCounts.some((ic) => ic.initialCount < 0);
    if (invalid) return NextResponse.json({ error: "Datos inválidos en initialCounts" }, { status: 400 });

    return handleHttpErrors(async () => {
      const updated = await writeTx(async (tx) => {
        await lockRow(tx, "DailyInventory", id);
        const inventory = await tx.dailyInventory.findUnique({
          where: { id },
          include: { items: { include: { product: { select: { id: true, category: { select: { slug: true } } } } } } },
        });
        if (!inventory) throw new HttpError(404, "Inventario no encontrado");
        if (inventory.status !== "open") {
          throw new HttpError(409, "Solo se puede editar el conteo inicial de una jornada abierta");
        }

        // Categoría raíz de la jornada + subcategorías: define qué productos "pertenecen"
        // a esta jornada (para validar los productos NUEVOS agregados durante el día).
        let catIds: string[] = [];
        if (inventory.categoryId) {
          const kids = await tx.category.findMany({ where: { parentId: inventory.categoryId }, select: { id: true } });
          catIds = [inventory.categoryId, ...kids.map((k) => k.id)];
        }

        // Productos candidatos del payload: solo activos, de esta categoría. Un producto
        // creado DESPUÉS de abrir la jornada llega aquí sin ítem previo → se le crea uno.
        const candidateProducts = catIds.length
          ? await tx.product.findMany({
              where: { id: { in: initialCounts.map((ic) => ic.productId) }, active: true, categoryId: { in: catIds } },
              select: { id: true, currentStock: true, category: { select: { slug: true } } },
            })
          : [];
        const productById = new Map(candidateProducts.map((p) => [p.id, p]));
        const itemByProduct = new Map(inventory.items.map((i) => [i.productId, i]));

        // Ajustes de apertura existentes (para editar en vez de duplicar).
        const existingAdjust = await tx.stockMovement.findMany({
          where: { dailyInventoryItemId: { in: inventory.items.map((i) => i.id) }, source: "daily_open_adjust" },
          select: { id: true, dailyInventoryItemId: true, quantity: true },
        });
        const adjustByItem = new Map(existingAdjust.map((m) => [m.dailyInventoryItemId!, m]));

        const note = `Corrección de conteo inicial (jornada abierta) por ${userName} — inventario diario ${inventory.date}`;

        // Stock de inicio del día para los productos NUEVOS: su conteo inicial se
        // concilia contra él, igual que en la apertura (ver openingStocks).
        const newIds = initialCounts.map((ic) => ic.productId).filter((pid) => productById.has(pid) && !itemByProduct.has(pid));
        const opening = await openingStocks(newIds, inventory.date, tx);
        for (const ic of initialCounts) {
          const prod = productById.get(ic.productId);
          // Ignora productos que no son de esta categoría, están inactivos, o son de
          // botella (esos no llevan conteo numérico inicial).
          if (!prod || isBottleTrackedSlug(prod.category?.slug)) continue;

          const item = itemByProduct.get(ic.productId);

          if (item) {
            // ── Producto YA en la jornada: corrige su conteo inicial ──────────────
            if (ic.initialCount === item.initialCount) continue;
            // delta respecto al conteo inicial PREVIO: preserva movimientos manuales
            // que ya hayan ocurrido hoy después de abrir la jornada.
            const delta = ic.initialCount - item.initialCount;
            const existing = adjustByItem.get(item.id);
            const newAdjustQty = (existing?.quantity ?? 0) + delta;

            await tx.dailyInventoryItem.update({ where: { id: item.id }, data: { initialCount: ic.initialCount } });
            if (existing) {
              await tx.stockMovement.update({ where: { id: existing.id }, data: { quantity: newAdjustQty, notes: note } });
            } else if (newAdjustQty !== 0) {
              await tx.stockMovement.create({
                data: {
                  productId: ic.productId, type: "ADJUSTMENT", quantity: newAdjustQty, notes: note,
                  userId, userName, dailyInventoryItemId: item.id, source: "daily_open_adjust",
                },
              });
            }
            await tx.product.update({ where: { id: ic.productId }, data: { currentStock: { increment: delta } } });
          } else {
            // ── Producto NUEVO (creado durante la jornada): se suma al conteo ──────
            // Reconcilia el stock igual que la apertura: delta = conteo − stock de inicio del día.
            const created = await tx.dailyInventoryItem.create({
              data: { dailyInventoryId: id, productId: ic.productId, initialCount: ic.initialCount },
            });
            const delta = ic.initialCount - (opening.get(ic.productId) ?? prod.currentStock);
            if (delta !== 0) {
              await tx.stockMovement.create({
                data: {
                  productId: ic.productId, type: "ADJUSTMENT", quantity: delta, notes: note,
                  userId, userName, dailyInventoryItemId: created.id, source: "daily_open_adjust",
                },
              });
              await tx.product.update({ where: { id: ic.productId }, data: { currentStock: { increment: delta } } });
            }
          }
        }

        await auditInTx(tx, {
          action: "daily.edit_initial", entityType: "DailyInventory", entityId: id,
          categoryId: meta.categoryId, categoryName, userId, userName,
          summary: `Corrección de conteo inicial${categoryName ? ` de ${categoryName}` : ""} (${inventory.date})`,
        });

        return tx.dailyInventory.findUniqueOrThrow({
          where: { id },
          include: { items: { include: { product: { select: { id: true, name: true, unit: true, currentStock: true } } } } },
        });
      });
      return NextResponse.json({ inventory: updated });
    });
  }

  // ── Acción: reabrir ───────────────────────────────────────────────────────
  if (body.action === "reopen") {
    if (!allowed("edit")) {
      await audit({
        action: "access.denied", entityType: "DailyInventory", entityId: id,
        categoryId: meta.categoryId, categoryName, userId, userName,
        summary: `Intento de reabrir inventario${categoryName ? ` de ${categoryName}` : ""} sin permiso`, result: "denied",
      });
      return NextResponse.json({ error: "Sin permiso para reabrir esta categoría" }, { status: 403 });
    }

    const reason = body.reason?.trim() ?? "";
    if (!reason) {
      return NextResponse.json({ error: "Debes ingresar una justificación para reabrir" }, { status: 400 });
    }

    return handleHttpErrors(async () => {
      const reopened = await writeTx(async (tx) => {
        await lockRow(tx, "DailyInventory", id);
        const inventory = await tx.dailyInventory.findUnique({ where: { id } });
        if (!inventory) throw new HttpError(404, "Inventario no encontrado");
        if (inventory.status !== "closed") throw new HttpError(409, "El inventario no está cerrado");

        await auditInTx(tx, {
          action: "daily.reopen", entityType: "DailyInventory", entityId: id,
          categoryId: meta.categoryId, categoryName, userId, userName,
          summary: `Reapertura de inventario${categoryName ? ` de ${categoryName}` : ""}. Motivo: ${reason}`,
        });
        // Los conteos finales se conservan para que puedan modificarse
        return tx.dailyInventory.update({
          where: { id },
          data: {
            status: "open",
            closedAt: null,
            closedBy: null,
            reopenedAt: new Date(),
            reopenedBy: userName,
            reopenReason: reason,
          },
          include: {
            items: {
              include: { product: { select: { id: true, name: true, unit: true, currentStock: true } } },
            },
          },
        });
      });
      return NextResponse.json({ inventory: reopened });
    });
  }

  // ── Acción: cerrar ────────────────────────────────────────────────────────
  if (!allowed("close")) {
    await audit({
      action: "access.denied", entityType: "DailyInventory", entityId: id,
      categoryId: meta.categoryId, categoryName, userId, userName,
      summary: `Intento de cerrar inventario${categoryName ? ` de ${categoryName}` : ""} sin permiso`, result: "denied",
    });
    return NextResponse.json({ error: "Sin permiso para cerrar esta categoría" }, { status: 403 });
  }

  if (!Array.isArray(body.finalCounts) || body.finalCounts.length === 0) {
    return NextResponse.json({ error: "finalCounts es requerido y debe tener al menos un elemento" }, { status: 400 });
  }

  const parsedFinal = parseValue(z.array(finalCountSchema), body.finalCounts, "Datos inválidos en finalCounts");
  if (!parsedFinal.ok) return parsedFinal.response;
  const finalCounts = parsedFinal.data;

  return handleHttpErrors(async () => {
    // Todo el cierre —leer, validar, calcular y escribir— ocurre con el turno tomado: un
    // movimiento o un segundo cierre simultáneo espera y ve el resultado de este.
    const inventory = await writeTx(async (tx) => {
      await lockRow(tx, "DailyInventory", id);
      const inventory = await tx.dailyInventory.findUnique({
        where: { id },
        include: { items: { select: { id: true, productId: true, initialCount: true } } },
      });

      if (!inventory) throw new HttpError(404, "Inventario no encontrado");
      if (inventory.status === "closed") {
        throw new HttpError(409, "Este inventario ya está cerrado");
      }

      // Resolver qué productos del inventario son de control por botella (slug de su subcategoría).
      const invProducts = await tx.product.findMany({
        where: { id: { in: inventory.items.map((i) => i.productId) } },
        select: { id: true, name: true, category: { select: { slug: true } } },
      });
      const bottleProductIds = new Set(
        invProducts.filter((p) => isBottleTrackedSlug(p.category?.slug)).map((p) => p.id)
      );
      // Licores/Vinos: únicas subcategorías donde aplica el indicador shots/copeo.
      const shotsCopeoEligibleIds = new Set(
        invProducts.filter((p) => isShotsCopeoTrackedSlug(p.category?.slug)).map((p) => p.id)
      );

      const invalid = finalCounts.some((fc) => {
        if (typeof fc.productId !== "string") return true;
        if (fc.shotsCopeo != null && typeof fc.shotsCopeo !== "boolean") return true;
        if (bottleProductIds.has(fc.productId)) {
          if (fc.bottleLevel != null && !isBottleLevel(fc.bottleLevel)) return true;
          if (fc.reserveBottles != null && (typeof fc.reserveBottles !== "number" || fc.reserveBottles < 0 || !Number.isInteger(fc.reserveBottles))) return true;
          return false;
        }
        return (
          typeof fc.finalCount !== "number" ||
          fc.finalCount < 0 ||
          (fc.unregisteredEntry != null && (typeof fc.unregisteredEntry !== "number" || fc.unregisteredEntry < 0)) ||
          (fc.unregisteredExit  != null && (typeof fc.unregisteredExit  !== "number" || fc.unregisteredExit  < 0))
        );
      });
      if (invalid) {
        throw new HttpError(400, "Datos inválidos en finalCounts");
      }

      // Movimientos registrados del día (solo manuales: source=null) — base para el "esperado".
      // Se excluyen los auto-generados por el inventario diario para no contarlos dos veces.
      // ADJUSTMENT incluido: los ajustes manuales también mueven el esperado
      // (positivo cuenta como entrada, negativo como salida).
      const { start: dayStart0, end: dayEnd0 } = businessDayRange(inventory.date);
      const dayMovements = await tx.stockMovement.findMany({
        where: {
          productId: { in: inventory.items.map((i) => i.productId) },
          type: { in: ["ENTRY", "EXIT", "ADJUSTMENT"] },
          source: null,
          createdAt: { gte: dayStart0, lte: dayEnd0 },
        },
        select: { productId: true, type: true, quantity: true },
      });

      // Movimientos auto-generados por cierres previos — se editan en vez de duplicar.
      const itemIds = inventory.items.map((i) => i.id);
      const closeSources = ["daily_nr_entry", "daily_nr_exit", "daily_close_adjust", "daily_close_bottle"];
      const existingAuto = await tx.stockMovement.findMany({
        where: { dailyInventoryItemId: { in: itemIds }, source: { in: closeSources } },
        select: { id: true, dailyInventoryItemId: true, source: true, quantity: true },
      });
      const autoByKey = new Map<string, { id: string; quantity: number }>();
      const autoSumByItem = new Map<string, number>();
      for (const m of existingAuto) {
        autoByKey.set(`${m.dailyInventoryItemId}:${m.source}`, { id: m.id, quantity: m.quantity });
        autoSumByItem.set(m.dailyInventoryItemId!, (autoSumByItem.get(m.dailyInventoryItemId!) ?? 0) + m.quantity);
      }

      // Stock actual por producto — base para garantizar que el cierre deje el stock
      // exactamente en el conteo final, sin depender de que el stock previo == esperado.
      const stockRows = await tx.product.findMany({
        where: { id: { in: inventory.items.map((i) => i.productId) } },
        select: { id: true, currentStock: true },
      });
      const stockByProduct = new Map(stockRows.map((p) => [p.id, p.currentStock]));

      // Movimientos manuales registrados DESPUÉS del día de la jornada (cierre tardío, p. ej.
      // pasada la medianoche). No forman parte del conteo final: quedan encima del stock.
      const later = await laterManualNet(inventory.items.map((i) => i.productId), inventory.date, tx);

      // Licores por botella: lo registrado después se suma a la reserva contada. Si salió más
      // de lo que el conteo deja en reserva, o hubo un ajuste de nivel después, el cierre no
      // puede conciliarlo solo: se rechaza en vez de borrar esos movimientos.
      const laterBottleAdjusts = await tx.stockMovement.findMany({
        where: {
          productId: { in: [...bottleProductIds] },
          source: "bottle_adjust",
          createdAt: { gt: businessDayRange(inventory.date).end },
        },
        select: { productId: true },
      });
      const bottleConflict = finalCounts.find((fc) => {
        if (!bottleProductIds.has(fc.productId)) return false;
        if (laterBottleAdjusts.some((m) => m.productId === fc.productId)) return true;
        return (fc.reserveBottles ?? 0) + (later.get(fc.productId) ?? 0) < 0;
      });
      if (bottleConflict) {
        const nombre = invProducts.find((p) => p.id === bottleConflict.productId)?.name ?? "un licor";
        throw new HttpError(
          409,
          `No se puede cerrar: ${nombre} tiene movimientos registrados después del ${inventory.date} ` +
            `que no cuadran con el conteo. Revisa esos movimientos en el historial antes de cerrar.`,
        );
      }

      // Pre-cálculo de NR (manual + auto-derivado) y validación de la justificación.
      const computed = finalCounts
        .map((fc) => ({ fc, item: inventory.items.find((i) => i.productId === fc.productId) }))
        .filter((c): c is { fc: FinalCountItem; item: (typeof inventory.items)[number] } => !!c.item)
        .filter((c) => !bottleProductIds.has(c.fc.productId)) // los de botella se procesan aparte
        .map(({ fc, item }) => {
          const hasEntry = fc.unregisteredEntry != null;
          const hasExit  = fc.unregisteredExit  != null;
          let e = hasEntry ? fc.unregisteredEntry! : 0;
          let x = hasExit  ? fc.unregisteredExit!  : 0;

          const regEntries = dayMovements
            .filter((m) => m.productId === fc.productId && (m.type === "ENTRY" || (m.type === "ADJUSTMENT" && m.quantity > 0)))
            .reduce((s, m) => s + Math.abs(m.quantity), 0);
          const regExits = dayMovements
            .filter((m) => m.productId === fc.productId && (m.type === "EXIT" || (m.type === "ADJUSTMENT" && m.quantity < 0)))
            .reduce((s, m) => s + Math.abs(m.quantity), 0);
          const expected = item.initialCount + regEntries - regExits;

          // Auto-cálculo: la diferencia que reste tras aplicar las NR manuales se
          // atribuye al lado que el usuario NO ingresó — sobrante → entrada,
          // faltante → salida — de modo que el conteo real quede explicado sin residual.
          // Ítem que no es de botella: el guarda de arriba exige que finalCount sea número.
          const counted = fc.finalCount ?? 0;
          const gap = counted - (expected + e - x);
          if (!hasEntry && gap > 0) e += gap;
          if (!hasExit  && gap < 0) x += -gap;

          const entryReason = (fc.entryReason ?? "").trim() || null;
          const entryTime   = (fc.entryTime ?? "").trim() || null;

          const shotsCopeoEligible = shotsCopeoEligibleIds.has(fc.productId);
          const shotsCopeo = shotsCopeoEligible ? !!fc.shotsCopeo : false;

          return { item, finalCount: counted, e, x, entryReason, entryTime, shotsCopeo, shotsCopeoEligible };
        });

      // Las entradas no registradas exigen motivo y hora de ingreso (trazabilidad).
      if (computed.some((c) => c.e > 0 && (!c.entryReason || !c.entryTime))) {
        throw new HttpError(400, "Las entradas no registradas requieren motivo y hora de ingreso");
      }

      // Persistir conteos, generar/editar movimientos y ajustar stock por delta.
      for (const c of computed) {
        const { item, finalCount, e, x, entryReason, entryTime, shotsCopeo, shotsCopeoEligible } = c;

        // Stock base = stock actual SIN los movimientos de cierres previos de este ítem.
        // Garantiza idempotencia al recerrar y que el stock final == conteo final.
        // Sin los movimientos registrados después del día: esos quedan encima del conteo.
        const baseStock =
          (stockByProduct.get(item.productId) ?? 0) - (autoSumByItem.get(item.id) ?? 0) - (later.get(item.productId) ?? 0);
        const residual = finalCount - baseStock - e + x;

        await tx.dailyInventoryItem.update({
          where: { id: item.id },
          data: {
            finalCount,
            unregisteredEntry: e,
            unregisteredExit: x,
            unregEntryReason: e > 0 ? entryReason : null,
            unregEntryTime:   e > 0 ? entryTime   : null,
            ...(shotsCopeoEligible ? { shotsCopeo } : {}),
          },
        });
        // Write-through a Product: solo para Licores/Vinos (única subcategoría elegible).
        if (shotsCopeoEligible) {
          await tx.product.update({ where: { id: item.productId }, data: { shotsCopeo } });
        }

        const entryNote = e > 0
          ? `Entrada no registrada — inventario diario ${inventory.date}. Hora: ${entryTime}. Motivo: ${entryReason}`
          : `Entrada no registrada — inventario diario ${inventory.date}`;

        // Movimientos auto-generados (qty con signo). currentStock se ajusta por el delta
        // respecto al valor previo, de modo que recerrar edite en lugar de duplicar.
        const targets = [
          { source: "daily_nr_entry",     type: "ENTRY",      qty: e,        note: entryNote },
          { source: "daily_nr_exit",      type: "EXIT",       qty: -x,       note: `Salida no registrada — inventario diario ${inventory.date}` },
          { source: "daily_close_adjust", type: "ADJUSTMENT", qty: residual, note: `Ajuste por diferencia residual — inventario diario ${inventory.date}` },
        ];

        for (const t of targets) {
          const existing = autoByKey.get(`${item.id}:${t.source}`);
          const oldQty = existing?.quantity ?? 0;
          const delta = t.qty - oldQty;

          if (existing) {
            // Editar el registro existente (preserva el id / historial).
            await tx.stockMovement.update({
              where: { id: existing.id },
              data: { quantity: t.qty, type: t.type, notes: t.note },
            });
          } else if (t.qty !== 0) {
            await tx.stockMovement.create({
              data: {
                productId: item.productId,
                type: t.type,
                quantity: t.qty,
                notes: t.note,
                userId,
                userName,
                dailyInventoryItemId: item.id,
                source: t.source,
              },
            });
          }

          if (delta !== 0) {
            await tx.product.update({
              where: { id: item.productId },
              data: { currentStock: { increment: delta } },
            });
          }
        }
      }

      // Ítems de botella: persistir snapshot en el item y reflejarlo en el producto.
      // Si el estado enviado cambia el stock, queda un ADJUSTMENT con el delta
      // (source "daily_close_bottle") — ningún cambio de stock sin rastro. Al
      // recerrar se EDITA ese movimiento en vez de duplicarlo (mismo patrón que
      // los ítems numéricos).
      for (const fc of finalCounts) {
        if (!bottleProductIds.has(fc.productId)) continue;
        const item = inventory.items.find((i) => i.productId === fc.productId);
        if (!item) continue;
        const level = isBottleLevel(fc.bottleLevel) ? fc.bottleLevel : null;
        const reserve = fc.reserveBottles ?? 0;
        // Estado al final del día según el conteo: reserva + 1 si hay botella abierta.
        const endOfDayStock = bottleStock(level, reserve);
        // Lo registrado después del día (entradas y salidas de botellas enteras) se suma a
        // la reserva contada; arriba ya se rechazó si no alcanza.
        const laterNet = later.get(fc.productId) ?? 0;
        const newStock = endOfDayStock + laterNet;

        // Stock base = actual SIN el ajuste de un cierre previo de este ítem (idempotencia al
        // recerrar) y sin lo registrado después del día, igual que en los numéricos.
        const baseStock = (stockByProduct.get(fc.productId) ?? 0) - (autoSumByItem.get(item.id) ?? 0) - laterNet;
        const qty = endOfDayStock - baseStock;
        const existing = autoByKey.get(`${item.id}:daily_close_bottle`);
        const note = `Cierre inventario diario ${inventory.date}: nivel ${level ?? "sin botella"}, reserva ${reserve}`;

        if (existing) {
          await tx.stockMovement.update({
            where: { id: existing.id },
            data: { quantity: qty, notes: note },
          });
        } else if (qty !== 0) {
          await tx.stockMovement.create({
            data: {
              productId: fc.productId,
              type: "ADJUSTMENT",
              quantity: qty,
              notes: note,
              userId,
              userName,
              dailyInventoryItemId: item.id,
              source: "daily_close_bottle",
            },
          });
        }

        await tx.dailyInventoryItem.update({
          where: { id: item.id },
          data: { bottleLevel: level, reserveBottles: reserve },
        });
        await tx.product.update({
          where: { id: fc.productId },
          data: { bottleLevel: level, reserveBottles: reserve + laterNet, currentStock: newStock },
        });
      }

      await tx.dailyInventory.update({
        where: { id },
        data: { status: "closed", closedAt: new Date(), closedBy: userName },
      });

      await auditInTx(tx, {
        action: "daily.close", entityType: "DailyInventory", entityId: id,
        categoryId: meta.categoryId, categoryName, userId, userName,
        summary: `Cierre de inventario diario${categoryName ? ` de ${categoryName}` : ""} (${inventory.date}) con ${finalCounts.length} productos`,
      });
      return inventory;
    });

    const closed = await prisma.dailyInventory.findUniqueOrThrow({
      where: { id },
      include: {
        items: {
          include: { product: { select: { id: true, name: true, unit: true, currentStock: true } } },
        },
      },
    });

    const { start: dayStart, end: dayEnd } = businessDayRange(inventory.date);

    const movements = await prisma.stockMovement.findMany({
      where: {
        productId: { in: closed.items.map((i) => i.productId) },
        type: { in: ["ENTRY", "EXIT", "ADJUSTMENT"] },
        source: null,
        createdAt: { gte: dayStart, lte: dayEnd },
      },
      select: { productId: true, type: true, quantity: true },
    });

    const itemsWithCalc = closed.items.map((item) => {
      const prods    = movements.filter((m) => m.productId === item.productId);
      const entries  = prods
        .filter((m) => m.type === "ENTRY" || (m.type === "ADJUSTMENT" && m.quantity > 0))
        .reduce((s, m) => s + Math.abs(m.quantity), 0);
      const exits    = prods
        .filter((m) => m.type === "EXIT" || (m.type === "ADJUSTMENT" && m.quantity < 0))
        .reduce((s, m) => s + Math.abs(m.quantity), 0);
      const expected = item.initialCount + entries - exits;
      const discrepancy = item.finalCount !== null ? item.finalCount - expected : null;
      return { ...item, entries, exits, expected, discrepancy };
    });

    return NextResponse.json({ inventory: { ...closed, items: itemsWithCalc } });
  });
}

/** DELETE /api/daily-inventory/[id]
 *  Descarta una jornada ABIERTA (permiso :edit de la categoría, igual que reabrir).
 *  No aplica a jornadas cerradas: esas ya generaron movimientos de cierre y stock
 *  consolidado; para corregirlas se usa "reopen".
 *
 *  Revierte cualquier ajuste de stock hecho al abrir ("daily_open_adjust") antes
 *  de borrar, y borra el registro (los DailyInventoryItem caen en cascada).
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!config.features.dailyInventory) {
    return NextResponse.json({ error: "Función no disponible" }, { status: 403 });
  }

  const { id } = await params;

  const inventory = await prisma.dailyInventory.findUnique({ where: { id }, select: { categoryId: true, date: true } });
  if (!inventory) return NextResponse.json({ error: "Inventario no encontrado" }, { status: 404 });

  // Gate por categoría: descartar exige el permiso `:edit` (mismo que "Reabrir/editar").
  // Registros legados (categoryId NULL) caen al gate global de reabrir.
  let categorySlug: string | null = null;
  let categoryName: string | null = null;
  if (inventory.categoryId) {
    const cat = await prisma.category.findUnique({ where: { id: inventory.categoryId }, select: { slug: true, name: true } });
    categorySlug = cat?.slug ?? null;
    categoryName = cat?.name ?? null;
  }
  const canDiscard = categorySlug
    ? canDailyCategory(session.user, categorySlug, "edit")
    : canReopenDailyInventory(session.user);
  if (!canDiscard) {
    return NextResponse.json({ error: "Sin permiso para descartar esta jornada" }, { status: 403 });
  }

  let reason = "";
  try {
    const parsedDiscard = discardSchema.safeParse(await req.json());
    reason = parsedDiscard.success ? (parsedDiscard.data.reason?.trim() ?? "") : "";
  } catch {
    // body ausente/no-JSON: se trata como reason vacío, validado abajo
  }
  if (!reason) {
    return NextResponse.json({ error: "Debes ingresar una justificación para descartar la jornada" }, { status: 400 });
  }

  const userId   = session.user.id;
  const userName = session.user.name ?? session.user.username;

  return handleHttpErrors(async () => {
    await writeTx(async (tx) => {
      await lockRow(tx, "DailyInventory", id);
      const current = await tx.dailyInventory.findUnique({ where: { id }, include: { items: { select: { id: true } } } });
      if (!current) throw new HttpError(404, "Inventario no encontrado");
      if (current.status !== "open") throw new HttpError(409, "Solo se pueden descartar jornadas abiertas");

      // Revertir el ajuste de stock hecho al abrir, si lo hubo.
      const itemIds = current.items.map((i) => i.id);
      const adjustments = await tx.stockMovement.findMany({
        where: { dailyInventoryItemId: { in: itemIds }, source: "daily_open_adjust" },
        select: { productId: true, quantity: true },
      });
      for (const adj of adjustments) {
        if (adj.quantity === 0) continue;
        await tx.product.update({
          where: { id: adj.productId },
          data: { currentStock: { decrement: adj.quantity } },
        });
      }
      // dailyInventoryItemId no tiene FK en cascada en StockMovement: limpiar
      // explícitamente los movimientos de apertura antes de borrar la jornada.
      await tx.stockMovement.deleteMany({ where: { dailyInventoryItemId: { in: itemIds }, source: "daily_open_adjust" } });
      await tx.dailyInventory.delete({ where: { id } }); // items en cascada
      await auditInTx(tx, {
        action: "daily.delete", entityType: "DailyInventory", entityId: id,
        categoryId: inventory.categoryId, categoryName, userId, userName,
        summary: `Jornada abierta descartada${categoryName ? ` de ${categoryName}` : ""} (${inventory.date}). Motivo: ${reason}`,
      });
    });
    return NextResponse.json({ ok: true });
  });
}
