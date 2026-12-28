import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canManageUsers } from "@/lib/permissions";
import { sanitizePermissionKeys } from "@/lib/roles";
import { uniqueSlug } from "@/lib/slug";
import { auditInTx } from "@/lib/audit";
import { config } from "@/lib/config";
import { grantKeysError } from "@/lib/delegation";
import { z } from "zod";
import { parseBody } from "@/lib/api-body";
import { apiRoute } from "@/lib/route-errors";

const createRoleSchema = z.object({
  name: z.string().nullish(),
  description: z.string().nullish(),
  permissions: z.unknown().optional(),
});

function isStandalone() {
  return config.features.userManagement;
}

async function handleGet() {
  if (!isStandalone()) return NextResponse.json({ error: "No disponible" }, { status: 404 });

  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canManageUsers(session.user)) return NextResponse.json({ error: "Sin permiso" }, { status: 403 });

  const roles = await prisma.role.findMany({
    orderBy: { createdAt: "asc" },
    include: { _count: { select: { users: true } } },
  });

  return NextResponse.json({
    roles: roles.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      description: r.description,
      permissions: sanitizePermissionKeys(safeParse(r.permissions)),
      active: r.active,
      userCount: r._count.users,
    })),
  });
}

async function handlePost(req: Request) {
  if (!isStandalone()) return NextResponse.json({ error: "No disponible" }, { status: 404 });

  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canManageUsers(session.user)) return NextResponse.json({ error: "Sin permiso" }, { status: 403 });

  const parsed = await parseBody(req, createRoleSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  if (!body.name?.trim()) {
    return NextResponse.json({ error: "El nombre del rol es requerido" }, { status: 400 });
  }

  const name = body.name.trim();
  const permissions = sanitizePermissionKeys(body.permissions);
  const above = grantKeysError(session.user, permissions);
  if (above) return NextResponse.json({ error: above }, { status: 403 });

  const existingSlugs = new Set((await prisma.role.findMany({ select: { slug: true } })).map((r) => r.slug));
  const slug = uniqueSlug(name, existingSlugs);

  const role = await prisma.$transaction(async (tx) => {
    const created = await tx.role.create({
      data: { name, slug, description: body.description?.trim() || null, permissions: JSON.stringify(permissions) },
    });
    await auditInTx(tx, {
      action: "role.create", entityType: "Role", entityId: created.id,
      userId: session.user.id, userName: session.user.name ?? session.user.username,
      summary: `Creó el rol "${name}" (${permissions.length} permisos)`,
    });
    return created;
  });

  return NextResponse.json({ role }, { status: 201 });
}

function safeParse(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return []; }
}

export const GET = apiRoute(handleGet);
export const POST = apiRoute(handlePost);
