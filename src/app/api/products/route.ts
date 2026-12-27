import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canCreateProducts, canAccessInventory } from "@/lib/permissions";
import { isBottleLevel } from "@/lib/bottle";
import { roundQty } from "@/lib/quantity";
import { auditInTx } from "@/lib/audit";
import { HttpError } from "@/lib/http-error";
import { apiRoute, handleHttpErrors } from "@/lib/route-errors";
import { lockRow, writeTx } from "@/lib/write-tx";
import { z } from "zod";
import { parseBody } from "@/lib/api-body";

const createProductSchema = z.object({
  name: z.string().nullish(),
  categoryId: z.string().nullish(),
  unit: z.string().nullish(),
  minStock: z.number().min(0, "El stock mínimo no puede ser negativo").transform(roundQty).nullish(),
  imageUrl: z.string().nullish(),
  alertBottleLevel: z.string().nullish(),
});

async function handleGet(req: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canAccessInventory(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const { searchParams } = new URL(req.url);
  const categoryId = searchParams.get("categoryId");
  const activeOnly = searchParams.get("active") !== "false";
  const lowStock = searchParams.get("lowStock") === "true";

  const products = await prisma.product.findMany({
    where: {
      ...(activeOnly && { active: true }),
      ...(categoryId && { categoryId }),
      ...(lowStock && { minStock: { gt: 0 }, currentStock: { lte: prisma.product.fields.minStock } }),
    },
    include: { category: { select: { id: true, name: true } } },
    orderBy: { name: "asc" },
  });

  return NextResponse.json({ products });
}

async function handlePost(req: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canCreateProducts(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const parsed = await parseBody(req, createProductSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  if (!body.name?.trim() || !body.categoryId || !body.unit?.trim()) {
    return NextResponse.json({ error: "Nombre, categoría y unidad son requeridos" }, { status: 400 });
  }

  const { name, unit, categoryId } = body;
  return handleHttpErrors(async () => {
    const product = await writeTx(async (tx) => {
      await lockRow(tx, "Category", categoryId);
      const category = await tx.category.findUnique({ where: { id: categoryId }, select: { id: true } });
      if (!category) throw new HttpError(400, "La categoría no existe");

      const created = await tx.product.create({
        data: {
          name: name.trim(),
          categoryId,
          unit: unit.trim(),
          minStock: body.minStock ?? 0,
          imageUrl: body.imageUrl ?? null,
          alertBottleLevel: isBottleLevel(body.alertBottleLevel) ? body.alertBottleLevel : null,
        },
        include: { category: { select: { id: true, name: true } } },
      });
      await auditInTx(tx, {
        action: "product.create", entityType: "Product", entityId: created.id,
        categoryId, categoryName: created.category?.name,
        userId: session.user.id, userName: session.user.name ?? session.user.username,
        summary: `Creó el producto "${created.name}" (${created.unit})`,
      });
      return created;
    });
    return NextResponse.json({ product }, { status: 201 });
  });
}

export const GET = apiRoute(handleGet);
export const POST = apiRoute(handlePost);
