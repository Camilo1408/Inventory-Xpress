import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canManageCategories, canAccessInventory, dailyCategoryKeys } from "@/lib/permissions";
import { uniqueSlug } from "@/lib/slug";
import { notifyNominaCategoryCreated } from "@/lib/permission-registry";
import { auditInTx } from "@/lib/audit";
import { HttpError } from "@/lib/http-error";
import { apiRoute, handleHttpErrors } from "@/lib/route-errors";
import { lockRow, writeTx } from "@/lib/write-tx";
import { z } from "zod";
import { parseBody } from "@/lib/api-body";

const createCategorySchema = z.object({
  name: z.string().nullish(),
  parentId: z.string().nullish(),
});

async function handleGet() {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canAccessInventory(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  // Devuelve solo categorías raíz activas con sus subcategorías activas
  const categories = await prisma.category.findMany({
    where: { active: true, parentId: null },
    orderBy: { sortOrder: "asc" },
    include: {
      children: {
        where: { active: true },
        orderBy: { sortOrder: "asc" },
        include: { _count: { select: { products: true } } },
      },
      _count: { select: { products: true } },
    },
  });

  return NextResponse.json({ categories });
}

async function handlePost(req: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canManageCategories(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const parsed = await parseBody(req, createCategorySchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  if (!body.name?.trim()) {
    return NextResponse.json({ error: "El nombre es requerido" }, { status: 400 });
  }

  const name = body.name.trim();
  const parentId = body.parentId || null;
  const actor = { userId: session.user.id, userName: session.user.name ?? session.user.username };

  return handleHttpErrors(async () => {
    const { category, slug } = await writeTx(async (tx) => {
      // El turno primero: dos altas simultáneas no repiten nombre, slug ni orden.
      await lockRow(tx, "Category", parentId ?? "");

      // Si tiene parentId, verificar que el padre existe y es raíz (sin parentId)
      if (parentId) {
        const parent = await tx.category.findUnique({ where: { id: parentId } });
        if (!parent) throw new HttpError(404, "Categoría padre no encontrada");
        if (parent.parentId) throw new HttpError(400, "Solo se permite un nivel de subcategorías");
      }

      // Validar nombre único dentro del mismo nivel
      const duplicate = await tx.category.findFirst({ where: { name: { equals: name }, parentId, active: true } });
      if (duplicate) throw new HttpError(409, "Ya existe una categoría con ese nombre en este nivel");

      // Slug único y estable (base del contrato de permisos por categoría con Nómina).
      const existingSlugs = await tx.category.findMany({ where: { slug: { not: null } }, select: { slug: true } });
      const slug = uniqueSlug(name, new Set(existingSlugs.map((c) => c.slug as string)));

      // sortOrder: al final dentro de su nivel (hermanos con el mismo parentId).
      const lastSibling = await tx.category.findFirst({
        where: { parentId },
        orderBy: { sortOrder: "desc" },
        select: { sortOrder: true },
      });
      const category = await tx.category.create({
        data: { name, parentId, slug, sortOrder: (lastSibling?.sortOrder ?? 0) + 1 },
      });

      const about = { entityType: "Category", entityId: category.id, categoryId: category.id, categoryName: name, ...actor };
      // Solo las categorías RAÍZ son categorías de inventario con permisos propios.
      if (parentId) {
        await auditInTx(tx, { ...about, action: "category.create", summary: `Subcategoría "${name}" creada` });
      } else {
        await auditInTx(tx, {
          ...about,
          action: "category.create",
          summary: `Categoría de inventario "${name}" creada (slug: ${slug})`,
        });
        // Registro de auto-creación de permisos. Las claves quedan disponibles para que
        // Nómina las espeje y asigne por defecto a PROPRIETARY/SUPERADMIN/ADMIN.
        await auditInTx(tx, {
          ...about,
          action: "category.permissions.autocreate",
          summary: `Permisos auto-registrados para "${name}": ${dailyCategoryKeys(slug).join(", ")}`,
        });
      }
      return { category, slug };
    });

    // Ya confirmada, aviso best-effort a Nómina para que registre las claves y las asigne a los
    // roles por defecto. Si no responde, Nómina reconcilia vía GET /api/inventory-permissions.
    if (!parentId) await notifyNominaCategoryCreated({ slug, name, keys: dailyCategoryKeys(slug) });
    return NextResponse.json({ category }, { status: 201 });
  });
}

export const GET = apiRoute(handleGet);
export const POST = apiRoute(handlePost);
