import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canManageUsers } from "@/lib/permissions";
import { isBaseRole, sanitizePermissionKeys } from "@/lib/roles";
import { hashPassword, passwordField, passwordProblem } from "@/lib/password";
import { auditInTx } from "@/lib/audit";
import { config } from "@/lib/config";
import { grantError } from "@/lib/delegation";
import { isPrismaError } from "@/lib/http-error";
import { z } from "zod";
import { parseBody } from "@/lib/api-body";
import { apiRoute } from "@/lib/route-errors";

const createUserSchema = z.object({
  username: z.string().nullish(),
  password: passwordField,
  name: z.string().nullish(),
  role: z.string().nullish(),
  customRoleId: z.string().nullish(),
  permsGrant: z.unknown().optional(),
  permsRevoke: z.unknown().optional(),
});

function isStandalone() {
  return config.features.userManagement;
}

async function handleGet() {
  if (!isStandalone()) return NextResponse.json({ error: "No disponible" }, { status: 404 });

  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canManageUsers(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const users = await prisma.user.findMany({
    orderBy: { createdAt: "asc" },
    select: {
      id: true, username: true, name: true, role: true, active: true, createdAt: true,
      customRoleId: true, permsGrant: true, permsRevoke: true,
      customRole: { select: { id: true, name: true } },
    },
  });

  return NextResponse.json({ users });
}

async function handlePost(req: Request) {
  if (!isStandalone()) return NextResponse.json({ error: "No disponible" }, { status: 404 });

  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canManageUsers(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const parsed = await parseBody(req, createUserSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  if (!body.username?.trim() || !body.password) {
    return NextResponse.json({ error: "Usuario y contraseña son requeridos" }, { status: 400 });
  }
  const weak = passwordProblem(body.password);
  if (weak) return NextResponse.json({ error: weak }, { status: 400 });

  const username = body.username.trim();
  const customRole = body.customRoleId ? await prisma.role.findUnique({ where: { id: body.customRoleId } }) : null;
  const access = {
    role: isBaseRole(body.role) ? body.role : "EMPLOYEE",
    permsGrant: JSON.stringify(sanitizePermissionKeys(body.permsGrant)),
    permsRevoke: JSON.stringify(sanitizePermissionKeys(body.permsRevoke)),
  };
  const above = grantError(session.user, { ...access, customRole });
  if (above) return NextResponse.json({ error: above }, { status: 403 });

  const passwordHash = await hashPassword(body.password);
  try {
    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: { username, passwordHash, name: body.name?.trim() ?? null, customRoleId: customRole?.id ?? null, ...access },
        select: { id: true, username: true, name: true, role: true, active: true },
      });
      await auditInTx(tx, {
        action: "user.create", entityType: "User", entityId: created.id,
        userId: session.user.id, userName: session.user.name ?? session.user.username,
        summary: `Creó al usuario @${username} (${access.role}${customRole ? `, rol ${customRole.name}` : ""})`,
      });
      return created;
    });
    return NextResponse.json({ user }, { status: 201 });
  } catch (err) {
    if (isPrismaError(err, "P2002")) {
      return NextResponse.json({ error: "Ese nombre de usuario ya existe" }, { status: 409 });
    }
    throw err;
  }
}

export const GET = apiRoute(handleGet);
export const POST = apiRoute(handlePost);
