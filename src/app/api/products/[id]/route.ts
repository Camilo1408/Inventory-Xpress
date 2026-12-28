import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canEditProducts, canDeleteProducts, canHardDeleteProducts, canAccessInventory } from "@/lib/permissions";
import { isBottleLevel } from "@/lib/bottle";
import { roundQty } from "@/lib/quantity";
import { auditInTx } from "@/lib/audit";
import { HttpError } from "@/lib/http-error";
import { apiRoute, handleHttpErrors } from "@/lib/route-errors";
import { lockRow, writeTx, type Tx } from "@/lib/write-tx";
import { z } from "zod";
import { parseBody } from "@/lib/api-body";

const updateProductSchema = z.object({
  name: z.string().optional(),
  categoryId: z.string().optional(),
  unit: z.string().optional(),
  minStock: z.number().min(0, "El stock mínimo no puede ser negativo").transform(roundQty).optional(),
  imageUrl: z.string().nullish(),
  active: z.boolean().optional(),
  alertBottleLevel: z.string().nullish(),
});

async function handleGet(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canAccessInventory(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const { id } = await params;
  const product = await prisma.product.findUnique({
    where: { id },
    include: { category: { select: { id: true, name: true } } },
  });

  if (!product) return NextResponse.json({ error: "Producto no encontrado" }, { status: 404 });
  return NextResponse.json({ product });
}

async function handlePatch(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });

  const { id } = await params;
  const parsed = await parseBody(req, updateProductSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  // Reactivar/desactivar es la contraparte de "eliminar" (soft-delete), no una
  // edición del producto: se gobierna por PRODUCTS_DELETE. Cualquier otro campo
  // en el mismo PATCH exige el permiso de edición completo.
  const bodyKeys = Object.keys(body);
  const isActivationOnly = bodyKeys.length === 1 && bodyKeys[0] === "active";

  const allowed = isActivationOnly ? canDeleteProducts(session.user) : canEditProducts(session.user);
  if (!allowed) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  if (body.name?.trim() === "" || body.unit?.trim() === "") {
    return NextResponse.json({ error: "El nombre y la unidad no pueden quedar vacíos" }, { status: 400 });
  }
  const { categoryId } = body;

  return handleHttpErrors(async () => {
    const product = await writeTx(async (tx) => {
      const before = await lockProduct(tx, id);
      if (categoryId !== undefined && categoryId !== before.categoryId) {
        const category = await tx.category.findUnique({ where: { id: categoryId }, select: { id: true } });
        if (!category) throw new HttpError(400, "La categoría no existe");
      }
      const updated = await tx.product.update({
        where: { id },
        data: {
          ...(body.name !== undefined && { name: body.name.trim() }),
          ...(categoryId !== undefined && { categoryId }),
          ...(body.unit !== undefined && { unit: body.unit.trim() }),
          ...(body.minStock !== undefined && { minStock: body.minStock }),
          ...(body.imageUrl !== undefined && { imageUrl: body.imageUrl }),
          ...(body.active !== undefined && { active: body.active }),
          ...(body.alertBottleLevel !== undefined && { alertBottleLevel: isBottleLevel(body.alertBottleLevel) ? body.alertBottleLevel : null }),
        },
        include: { category: { select: { id: true, name: true } } },
      });
      const changes = describeChanges(before, updated);
      if (changes) {
        await auditInTx(tx, {
          action: "product.edit", entityType: "Product", entityId: id,
          categoryId: updated.categoryId, categoryName: updated.category?.name, ...actor(session.user),
          summary: `Editó el producto "${updated.name}": ${changes}`,
        });
      }
      return updated;
    });
    return NextResponse.json({ product });
  });
}

const actor = (user: { id: string; name?: string | null; username: string }) => ({
  userId: user.id,
  userName: user.name ?? user.username,
});

/** Toma el turno de escritura y lee el producto con su categoría. */
async function lockProduct(tx: Tx, id: string) {
  await lockRow(tx, "Product", id);
  const product = await tx.product.findUnique({
    where: { id },
    include: { category: { select: { id: true, name: true } } },
  });
  if (!product) throw new HttpError(404, "Producto no encontrado");
  return product;
}

type ProductSnapshot = Awaited<ReturnType<typeof lockProduct>>;

/** Qué cambió, para la auditoría. Vacío si se guardó sin cambios. */
function describeChanges(before: ProductSnapshot, after: ProductSnapshot): string {
  const changes: string[] = [];
  const add = (label: string, from: unknown, to: unknown) => {
    if (from !== to) changes.push(`${label} ${from ?? "ninguno"} → ${to ?? "ninguno"}`);
  };
  add("nombre", before.name, after.name);
  add("categoría", before.category?.name, after.category?.name);
  add("unidad", before.unit, after.unit);
  add("stock mínimo", before.minStock, after.minStock);
  add("nivel de alerta", before.alertBottleLevel, after.alertBottleLevel);
  if (before.imageUrl !== after.imageUrl) changes.push("imagen");
  if (before.active !== after.active) changes.push(after.active ? "reactivado" : "desactivado");
  return changes.join(", ");
}

async function handleDelete(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });

  const { id } = await params;
  const mode = new URL(req.url).searchParams.get("mode");

  // ── Borrado PERMANENTE seguro (propietario o clave hard_delete, sin historial) ──
  if (mode === "hard") {
    if (!canHardDeleteProducts(session.user)) {
      return NextResponse.json({ error: "Sin permiso para borrado permanente" }, { status: 403 });
    }
    return handleHttpErrors(async () => {
      await writeTx(async (tx) => {
        const product = await lockProduct(tx, id);
        const movements = await tx.stockMovement.count({ where: { productId: id } });
        const dailyItems = await tx.dailyInventoryItem.count({ where: { productId: id } });
        if (movements > 0 || dailyItems > 0) {
          throw new HttpError(
            409,
            "El producto tiene historial y no puede borrarse permanentemente. Desactívalo para conservar la trazabilidad.",
            { code: "HAS_HISTORY", movements, dailyItems },
          );
        }
        await tx.product.delete({ where: { id } });
        await auditInTx(tx, {
          action: "product.delete", entityType: "Product", entityId: id,
          categoryId: product.categoryId, categoryName: product.category?.name, ...actor(session.user),
          summary: `Borró permanentemente el producto "${product.name}"`,
        });
      });
      return NextResponse.json({ ok: true, deleted: true });
    });
  }

  // ── Borrado lógico por defecto: desactivar para preservar historial ──
  if (!canDeleteProducts(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }
  return handleHttpErrors(async () => {
    await writeTx(async (tx) => {
      const product = await lockProduct(tx, id);
      if (!product.active) return;
      await tx.product.update({ where: { id }, data: { active: false } });
      await auditInTx(tx, {
        action: "product.edit", entityType: "Product", entityId: id,
        categoryId: product.categoryId, categoryName: product.category?.name, ...actor(session.user),
        summary: `Editó el producto "${product.name}": desactivado`,
      });
    });
    return NextResponse.json({ ok: true });
  });
}

export const GET = apiRoute(handleGet);
export const PATCH = apiRoute(handlePatch);
export const DELETE = apiRoute(handleDelete);
