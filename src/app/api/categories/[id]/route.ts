import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { canManageCategories } from "@/lib/permissions";
import { auditInTx } from "@/lib/audit";
import { HttpError } from "@/lib/http-error";
import { apiRoute, handleHttpErrors } from "@/lib/route-errors";
import { lockRow, writeTx } from "@/lib/write-tx";
import { z } from "zod";
import { parseBody } from "@/lib/api-body";

const updateCategorySchema = z.object({
  name: z.string().optional(),
  active: z.boolean().optional(),
});

async function handlePatch(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canManageCategories(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const { id } = await params;
  const parsed = await parseBody(req, updateCategorySchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  if (body.name?.trim() === "") return NextResponse.json({ error: "El nombre es requerido" }, { status: 400 });

  return handleHttpErrors(async () => {
    const category = await writeTx(async (tx) => {
      await lockRow(tx, "Category", id);
      const before = await tx.category.findUnique({ where: { id } });
      if (!before) throw new HttpError(404, "Categoría no encontrada");
      const updated = await tx.category.update({
        where: { id },
        data: {
          ...(body.name !== undefined && { name: body.name.trim() }),
          ...(body.active !== undefined && { active: body.active }),
        },
      });
      const changes = [
        ...(before.name !== updated.name ? [`nombre "${before.name}" → "${updated.name}"`] : []),
        ...(before.active !== updated.active ? [updated.active ? "reactivada" : "desactivada"] : []),
      ];
      if (changes.length > 0) {
        await auditInTx(tx, {
          action: "category.edit", entityType: "Category", entityId: id, categoryId: id, categoryName: updated.name,
          userId: session.user.id, userName: session.user.name ?? session.user.username,
          summary: `Editó la categoría "${updated.name}": ${changes.join(", ")}`,
        });
      }
      return updated;
    });
    return NextResponse.json({ category });
  });
}

async function handleDelete(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canManageCategories(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const { id } = await params;

  return handleHttpErrors(async () => {
    await writeTx(async (tx) => {
      await lockRow(tx, "Category", id);
      const category = await tx.category.findUnique({
        where: { id },
        include: { children: { select: { id: true } } },
      });
      if (!category) throw new HttpError(404, "Categoría no encontrada");

      // Los productos de la categoría y de sus subcategorías quedan sin categoría.
      const ids = [id, ...category.children.map((c) => c.id)];
      const { count } = await tx.product.updateMany({ where: { categoryId: { in: ids } }, data: { categoryId: null } });
      await tx.category.deleteMany({ where: { parentId: id } });
      await tx.category.delete({ where: { id } });
      await auditInTx(tx, {
        action: "category.delete", entityType: "Category", entityId: id, categoryId: id, categoryName: category.name,
        userId: session.user.id, userName: session.user.name ?? session.user.username,
        summary: `Eliminó la categoría "${category.name}" con ${category.children.length} subcategorías; ${count} productos quedaron sin categoría`,
      });
    });
    return NextResponse.json({ ok: true });
  });
}

export const PATCH = apiRoute(handlePatch);
export const DELETE = apiRoute(handleDelete);
