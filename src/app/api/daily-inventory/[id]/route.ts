import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canDailyCategory, canDoStockCount, canReopenDailyInventory, type DailyAction } from "@/lib/permissions";
import { bottleForStock, isBottleTrackedSlug, isBottleLevel, isShotsCopeoTrackedSlug } from "@/lib/bottle";
import { audit, auditInTx } from "@/lib/audit";
import { HttpError } from "@/lib/http-error";
import { rejectNegativeCount } from "@/lib/negative-count";
import { roundQty } from "@/lib/quantity";
import { formatStock } from "@/lib/utils";
import type { Prisma } from "@/generated/prisma/client";
import { bulkUpdate } from "@/lib/bulk-update";
import { planBottleClose, planNumericClose, type CloseStock } from "@/lib/daily-close";
import { apiRoute, handleHttpErrors } from "@/lib/route-errors";
import { lockRow, writeTx } from "@/lib/write-tx";
import { NextRequest, NextResponse } from "next/server";
import { config } from "@/lib/config";
import { businessDayRange } from "@/lib/dates";
import { laterManualNet, manualTotals, openingStocks } from "@/lib/daily-opening";
import { compensateLater, laterDailies } from "@/lib/later-dailies";
import { z } from "zod";
import { parseBody, parseValue, quantityField } from "@/lib/api-body";

// Los arreglos se validan en cada acción (después del permiso), como antes.
const patchDailySchema = z.object({
  action: z.string().nullish(),
  reason: z.string().nullish(),
  finalCounts: z.unknown().optional(),
  initialCounts: z.unknown().optional(),
});

const initialCountSchema = z.object({ productId: z.string(), initialCount: quantityField() });

const finalCountSchema = z.object({
  productId: z.string(),
  finalCount: quantityField().optional(),
  unregisteredEntry: quantityField().nullish(),
  unregisteredExit: quantityField().nullish(),
  entryReason: z.string().nullish(),
  entryTime: z.string().nullish(),
  bottleLevel: z.string().nullish(),
  reserveBottles: z.number().nullish(),
  shotsCopeo: z.boolean().nullish(),
});

const discardSchema = z.object({ reason: z.string().nullish() });

type FinalCountItem = z.output<typeof finalCountSchema>;

const hasRepeated = (rows: { productId: string }[]) => new Set(rows.map((r) => r.productId)).size !== rows.length;

/** PATCH /api/daily-inventory/[id]
 *  body { finalCounts: [...] }                        → cerrar inventario (permiso :close de la categoría)
 *  body { action: "reopen" }                          → reabrir inventario (permiso :edit de la categoría)
 *  body { action: "editInitial", initialCounts: [...] } → corregir conteo inicial de una jornada ABIERTA
 *                                                         (permiso :edit de la categoría, igual que reabrir)
 */
async function handlePatch(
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
    if (hasRepeated(initialCounts)) return NextResponse.json({ error: "Hay productos repetidos en el conteo" }, { status: 400 });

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
              select: { id: true, name: true, unit: true, currentStock: true, category: { select: { slug: true } } },
            })
          : [];
        const productById = new Map(candidateProducts.map((p) => [p.id, p]));
        const itemByProduct = new Map(inventory.items.map((i) => [i.productId, i]));

        // Ajustes de apertura existentes (para editar en vez de duplicar).
        const existingAdjust = await tx.stockMovement.findMany({
          where: { dailyInventoryItemId: { in: inventory.items.map((i) => i.id) }, source: { in: ["daily_open_adjust", "daily_close_adjust"] } },
          select: { id: true, dailyInventoryItemId: true, source: true, quantity: true },
        });
        const adjustOf = (itemId: string, source: string) =>
          existingAdjust.find((m) => m.dailyInventoryItemId === itemId && m.source === source);

        const note = `Corrección de conteo inicial (jornada abierta) por ${userName} — inventario diario ${inventory.date}`;

        // Stock de inicio del día para los productos NUEVOS: su conteo inicial se
        // concilia contra él, igual que en la apertura (ver openingStocks).
        const newIds = initialCounts.map((ic) => ic.productId).filter((pid) => productById.has(pid) && !itemByProduct.has(pid));
        const opening = await openingStocks(newIds, inventory.date, tx);
        // Lo que una jornada posterior ya contó conserva su stock (RN-I09).
        const later = await laterDailies([...productById.keys()], inventory.date, tx);
        const compensate: { productId: string; delta: number }[] = [];
        const result: { productId: string; name: string; unit: string; stock: number }[] = [];
        const moveStock = async (product: (typeof candidateProducts)[number], delta: number) => {
          if (later.recount.has(product.id)) {
            compensate.push({ productId: product.id, delta });
            return;
          }
          const stock = roundQty(product.currentStock + delta);
          await tx.product.update({ where: { id: product.id }, data: { currentStock: stock } });
          // Subir el conteo siempre se admite: acerca el stock a cero si ya estaba en negativo.
          if (delta < 0) result.push({ productId: product.id, name: product.name, unit: product.unit, stock });
        };
        /** Suma `quantity` al movimiento automático del ítem, o lo crea. */
        const addAuto = async (item: { id: string; productId: string }, source: string, quantity: number, notes: string) => {
          const existing = adjustOf(item.id, source);
          const total = roundQty((existing?.quantity ?? 0) + quantity);
          if (existing) {
            await tx.stockMovement.update({ where: { id: existing.id }, data: { quantity: total, notes } });
          } else if (total !== 0) {
            await tx.stockMovement.create({
              data: {
                productId: item.productId, type: "ADJUSTMENT", quantity: total, notes,
                userId, userName, dailyInventoryItemId: item.id, source,
              },
            });
          }
        };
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
            const delta = roundQty(ic.initialCount - item.initialCount);
            await tx.dailyInventoryItem.update({ where: { id: item.id }, data: { initialCount: ic.initialCount } });
            await addAuto(item, "daily_open_adjust", delta, note);
            if (item.finalCount !== null && !later.recount.has(ic.productId)) {
              // Jornada reabierta: el stock viene del conteo final, más reciente que el inicial. La
              // corrección se compensa en el cierre, que se recalcula completo al volver a cerrar.
              await addAuto(item, "daily_close_adjust", roundQty(-delta), note);
            } else {
              await moveStock(prod, delta);
            }
          } else {
            // ── Producto NUEVO (creado durante la jornada): se suma al conteo ──────
            // Reconcilia el stock igual que la apertura: delta = conteo − stock de inicio del día.
            const created = await tx.dailyInventoryItem.create({
              data: { dailyInventoryId: id, productId: ic.productId, initialCount: ic.initialCount },
            });
            const delta = roundQty(ic.initialCount - (opening.get(ic.productId) ?? prod.currentStock));
            if (delta !== 0) {
              await tx.stockMovement.create({
                data: {
                  productId: ic.productId, type: "ADJUSTMENT", quantity: delta, notes: note,
                  userId, userName, dailyInventoryItemId: created.id, source: "daily_open_adjust",
                },
              });
              await moveStock(prod, delta);
            }
          }
        }
        await rejectNegativeCount(tx, "guardar la corrección", inventory.date, result);
        await compensateLater(tx, later, compensate, { userId, userName, date: inventory.date });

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
        select: { id: true, name: true, unit: true, category: { select: { slug: true } } },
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
      if (invalid) throw new HttpError(400, "Datos inválidos en finalCounts");
      if (hasRepeated(finalCounts)) throw new HttpError(400, "Hay productos repetidos en el conteo");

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
        autoSumByItem.set(m.dailyInventoryItemId!, roundQty((autoSumByItem.get(m.dailyInventoryItemId!) ?? 0) + m.quantity));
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
      // Jornadas posteriores: lo que ya contaron manda sobre este cierre (RN-I09).
      const laterDays = await laterDailies(inventory.items.map((i) => i.productId), inventory.date, tx);

      // Licores por botella: lo registrado después se suma a la reserva contada. Si salió más
      // de lo que el conteo deja en reserva, o hubo un ajuste de nivel después, el cierre no
      // puede conciliarlo solo: se rechaza en vez de borrar esos movimientos.
      const laterBottleAdjusts = await tx.stockMovement.findMany({
        where: {
          productId: { in: [...bottleProductIds] },
          source: "bottle_adjust",
          createdAt: { gt: businessDayRange(inventory.date).end },
        },
        select: { productId: true, quantity: true },
      });
      const bottleConflict = finalCounts.find((fc) => {
        // Ya contado en una jornada posterior: este cierre no toca su estado, no hay qué conciliar.
        if (!bottleProductIds.has(fc.productId) || laterDays.recount.has(fc.productId)) return false;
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

      const stockOf = (item: { id: string; productId: string }): CloseStock => ({
        currentStock: stockByProduct.get(item.productId) ?? 0,
        previousClose: autoSumByItem.get(item.id) ?? 0,
        laterNet: roundQty(
          (later.get(item.productId) ?? 0) +
            (laterDays.net.get(item.productId) ?? 0) +
            laterBottleAdjusts.reduce((sum, m) => (m.productId === item.productId ? sum + m.quantity : sum), 0)
        ),
      });

      // Pre-cálculo de NR (manual + auto-derivado) y validación de la justificación.
      const computed = finalCounts
        .map((fc) => ({ fc, item: inventory.items.find((i) => i.productId === fc.productId) }))
        .filter((c): c is { fc: FinalCountItem; item: (typeof inventory.items)[number] } => !!c.item)
        .filter((c) => !bottleProductIds.has(c.fc.productId)) // los de botella se procesan aparte
        .map(({ fc, item }) => {
          // Ítem que no es de botella: el guarda de arriba exige que finalCount sea número.
          const finalCount = fc.finalCount ?? 0;
          const plan = planNumericClose(
            {
              initial: item.initialCount, ...manualTotals(dayMovements, fc.productId), final: finalCount,
              entry: fc.unregisteredEntry ?? null, exit: fc.unregisteredExit ?? null,
            },
            stockOf(item),
          );

          const entryReason = (fc.entryReason ?? "").trim() || null;
          const entryTime   = (fc.entryTime ?? "").trim() || null;

          const shotsCopeoEligible = shotsCopeoEligibleIds.has(fc.productId);
          const shotsCopeo = shotsCopeoEligible ? !!fc.shotsCopeo : false;

          return { item, finalCount, e: plan.entry, x: plan.exit, residual: plan.residual, newStock: plan.newStock, entryReason, entryTime, shotsCopeo, shotsCopeoEligible };
        });

      // Las entradas no registradas exigen motivo y hora de ingreso (trazabilidad).
      const unjustified = computed.find((c) => c.e > 0 && (!c.entryReason || !c.entryTime));
      if (unjustified) {
        const product = invProducts.find((p) => p.id === unjustified.item.productId);
        throw new HttpError(
          400,
          `${product?.name ?? "Un producto"} queda con una entrada no registrada de ${formatStock(unjustified.e, product?.unit ?? "")}: ` +
            "escribe su motivo y hora, o revisa el conteo real y la salida no registrada.",
        );
      }

      // Movimientos que deja el cierre. Recerrar edita los del cierre anterior (preserva el id y
      // el historial) en lugar de duplicarlos.
      const toCreate: Prisma.StockMovementCreateManyInput[] = [];
      const toEdit: { id: string; quantity: number; type: string; notes: string }[] = [];
      const record = (item: { id: string; productId: string }, source: string, type: string, quantity: number, notes: string) => {
        const existing = autoByKey.get(`${item.id}:${source}`);
        if (existing) toEdit.push({ id: existing.id, quantity, type, notes });
        else if (quantity !== 0) {
          toCreate.push({ productId: item.productId, type, quantity, notes, userId, userName, dailyInventoryItemId: item.id, source });
        }
      };

      for (const { item, e, x, residual, entryReason, entryTime } of computed) {
        const day = `inventario diario ${inventory.date}`;
        record(item, "daily_nr_entry", "ENTRY", e,
          `Entrada no registrada — ${day}` + (e > 0 ? `. Hora: ${entryTime}. Motivo: ${entryReason}` : ""));
        record(item, "daily_nr_exit", "EXIT", roundQty(-x), `Salida no registrada — ${day}`);
        record(item, "daily_close_adjust", "ADJUSTMENT", residual, `Ajuste por diferencia residual — ${day}`);
      }

      // Botellas: si el estado contado cambia el stock, queda un ADJUSTMENT con la diferencia.
      const bottles = finalCounts.flatMap((fc) => {
        const item = bottleProductIds.has(fc.productId) && inventory.items.find((i) => i.productId === fc.productId);
        if (!item) return [];
        const level = isBottleLevel(fc.bottleLevel) ? fc.bottleLevel : null;
        const reserve = fc.reserveBottles ?? 0;
        return [{ item, level, reserve, plan: planBottleClose({ level, reserve }, stockOf(item)) }];
      });
      for (const { item, level, reserve, plan } of bottles) {
        record(item, "daily_close_bottle", "ADJUSTMENT", plan.quantity,
          `Cierre inventario diario ${inventory.date}: nivel ${level ?? "sin botella"}, reserva ${reserve}`);
      }

      if (toCreate.length > 0) await tx.stockMovement.createMany({ data: toCreate });
      await bulkUpdate(tx, "StockMovement", ["quantity", "type", "notes"], toEdit);

      await bulkUpdate(tx, "DailyInventoryItem",
        ["finalCount", "unregisteredEntry", "unregisteredExit", "unregEntryReason", "unregEntryTime"],
        computed.map((c) => ({
          id: c.item.id, finalCount: c.finalCount, unregisteredEntry: c.e, unregisteredExit: c.x,
          unregEntryReason: c.e > 0 ? c.entryReason : null, unregEntryTime: c.e > 0 ? c.entryTime : null,
        })));
      const recounted = (productId: string) => laterDays.recount.has(productId);
      await bulkUpdate(tx, "Product", ["currentStock"], computed
        .filter((c) => !recounted(c.item.productId))
        .map((c) => ({ id: c.item.productId, currentStock: c.newStock })));

      // Shots/copeo: solo Licores y Vinos (única subcategoría elegible).
      const eligible = computed.filter((c) => c.shotsCopeoEligible);
      await bulkUpdate(tx, "DailyInventoryItem", ["shotsCopeo"], eligible.map((c) => ({ id: c.item.id, shotsCopeo: c.shotsCopeo })));
      await bulkUpdate(tx, "Product", ["shotsCopeo"], eligible
        .filter((c) => !laterDays.closed.has(c.item.productId))
        .map((c) => ({ id: c.item.productId, shotsCopeo: c.shotsCopeo })));

      await bulkUpdate(tx, "DailyInventoryItem", ["bottleLevel", "reserveBottles"],
        bottles.map((b) => ({ id: b.item.id, bottleLevel: b.level, reserveBottles: b.reserve })));
      await bulkUpdate(tx, "Product", ["bottleLevel", "reserveBottles", "currentStock"],
        bottles
          .filter((b) => !recounted(b.item.productId))
          .map((b) => ({ id: b.item.productId, bottleLevel: b.level, reserveBottles: b.plan.reserve, currentStock: b.plan.newStock })));

      const newStocks = [
        ...computed.map((c) => ({ productId: c.item.productId, newStock: c.newStock })),
        ...bottles.map((b) => ({ productId: b.item.productId, newStock: b.plan.newStock })),
      ];
      await compensateLater(tx, laterDays, newStocks.map(({ productId, newStock }) => ({
        productId, delta: roundQty(newStock - (stockByProduct.get(productId) ?? 0)),
      })), { userId, userName, date: inventory.date });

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
      const { entries, exits } = manualTotals(movements, item.productId);
      const expected = roundQty(item.initialCount + entries - exits);
      const discrepancy = item.finalCount !== null ? roundQty(item.finalCount - expected) : null;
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
 *  Revierte todo lo que la jornada movió —el ajuste de apertura y, si se reabrió, su cierre—
 *  y borra el registro (los DailyInventoryItem caen en cascada). Los productos
 *  que una jornada posterior ya contó conservan su stock. Responde 409 si revertir el cierre
 *  dejaría un producto en negativo.
 */
async function handleDelete(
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

      // Todo lo que la jornada hizo con el stock: el ajuste de apertura y, si se reabrió, los
      // movimientos de su cierre. Los manuales del día no llevan ítem y se conservan.
      const own = await tx.stockMovement.findMany({
        where: { dailyInventoryItemId: { in: current.items.map((i) => i.id) } },
        select: { id: true, productId: true, quantity: true, source: true },
      });
      // Si una jornada posterior ya contó el producto, su stock viene de ese conteo: revertir lo
      // de esta lo falsearía. Esos productos conservan stock y movimientos.
      const { recount: recounted } = await laterDailies([...new Set(own.map((m) => m.productId))], current.date, tx);
      const toRevert = own.filter((m) => !recounted.has(m.productId));

      const net = new Map<string, number>();
      for (const m of toRevert) net.set(m.productId, roundQty((net.get(m.productId) ?? 0) + m.quantity));
      const closedIds = new Set(
        toRevert.filter((m) => m.source !== "daily_open_adjust" && m.quantity !== 0).map((m) => m.productId)
      );

      const products = await tx.product.findMany({
        where: { id: { in: [...net.keys()] } },
        select: { id: true, name: true, currentStock: true, bottleLevel: true, category: { select: { slug: true } } },
      });
      const reverted = products
        .filter((p) => net.get(p.id) !== 0)
        .map((p) => ({ ...p, stock: roundQty(p.currentStock - (net.get(p.id) ?? 0)) }));
      const negative = reverted.find((p) => p.stock < 0 && closedIds.has(p.id));
      if (negative) {
        throw new HttpError(
          409,
          `No se puede descartar: ${negative.name} quedaría en negativo porque ya hubo salidas después del cierre. ` +
            `Corrige los conteos y vuelve a cerrarla.`,
        );
      }
      await bulkUpdate(tx, "Product", ["currentStock"], reverted.map((p) => ({ id: p.id, currentStock: p.stock })));
      // Licores: la reserva acompaña al stock. El nivel queda en el último contado (el anterior no se guarda).
      await bulkUpdate(tx, "Product", ["bottleLevel", "reserveBottles"], reverted
        .filter((p) => isBottleTrackedSlug(p.category?.slug))
        .map((p) => {
          const { level, reserve } = bottleForStock(p.bottleLevel, p.stock);
          return { id: p.id, bottleLevel: level, reserveBottles: reserve };
        }));

      // dailyInventoryItemId no tiene FK en cascada en StockMovement: se borran a mano.
      await tx.stockMovement.deleteMany({ where: { id: { in: toRevert.map((m) => m.id) } } });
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

export const PATCH = apiRoute(handlePatch);
export const DELETE = apiRoute(handleDelete);
