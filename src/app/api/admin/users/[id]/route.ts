import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canManageUsers } from "@/lib/permissions";
import { isBaseRole, sanitizePermissionKeys } from "@/lib/roles";
import { hashPassword, passwordField, passwordProblem } from "@/lib/password";
import { clearLoginLock } from "@/lib/login-throttle";
import { auditInTx } from "@/lib/audit";
import { config } from "@/lib/config";
import { SELF_CHANGE_ERROR, changesAccess, grantError, targetError } from "@/lib/delegation";
import { HttpError } from "@/lib/http-error";
import type { Prisma } from "@/generated/prisma/client";
import { z } from "zod";
import { parseBody } from "@/lib/api-body";

const updateUserSchema = z.object({
  name: z.string().optional(),
  role: z.string().optional(),
  active: z.boolean().optional(),
  customRoleId: z.string().nullish(),
  permsGrant: z.unknown().optional(),
  permsRevoke: z.unknown().optional(),
  password: passwordField,
});

function isStandalone() {
  return config.features.userManagement;
}

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isStandalone()) return NextResponse.json({ error: "No disponible" }, { status: 404 });

  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canManageUsers(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const { id } = await params;
  const parsed = await parseBody(req, updateUserSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  const weak = body.password ? passwordProblem(body.password) : null;
  if (weak) return NextResponse.json({ error: weak }, { status: 400 });

  const passwordHash = body.password ? await hashPassword(body.password) : null;

  try {
    const user = await prisma.$transaction(async (tx) => {
      const before = await lockUser(tx, id);
      const denied = targetError(session.user, before);
      if (denied) throw new HttpError(403, denied);

      const customRoleId =
        body.customRoleId === undefined ? before.customRoleId
        : body.customRoleId ? (await tx.role.findUnique({ where: { id: body.customRoleId }, select: { id: true } }))?.id ?? null
        : null;
      const after = {
        role: isBaseRole(body.role) ? body.role : before.role,
        active: body.active ?? before.active,
        customRoleId,
        permsGrant: body.permsGrant === undefined ? before.permsGrant : JSON.stringify(sanitizePermissionKeys(body.permsGrant)),
        permsRevoke: body.permsRevoke === undefined ? before.permsRevoke : JSON.stringify(sanitizePermissionKeys(body.permsRevoke)),
      };
      const accessChanged = changesAccess(before, after);
      if (id === session.user.id) {
        if (accessChanged) throw new HttpError(403, SELF_CHANGE_ERROR);
        // El perfil exige la clave actual: por aquí se saltaría esa comprobación.
        if (passwordHash) throw new HttpError(403, "Cambia tu propia contraseña desde Mi perfil");
      }
      const customRole = customRoleId ? await tx.role.findUnique({ where: { id: customRoleId } }) : null;
      const above = grantError(session.user, { ...after, customRole });
      if (above) throw new HttpError(403, above);

      const updated = await tx.user.update({
        where: { id },
        data: {
          ...after,
          ...(body.name !== undefined && { name: body.name.trim() }),
          ...(passwordHash && { passwordHash }),
        },
        select: { id: true, username: true, name: true, role: true, active: true },
      });
      await requireActiveSuperadmin(tx, before);

      const changes = [
        accessChanged && before.role !== after.role && `rol ${before.role} → ${after.role}`,
        accessChanged && before.active !== after.active && (after.active ? "activado" : "desactivado"),
        accessChanged && (before.customRoleId !== after.customRoleId || before.permsGrant !== after.permsGrant || before.permsRevoke !== after.permsRevoke) && "permisos",
        body.name !== undefined && body.name.trim() !== (before.name ?? "") && "nombre",
        passwordHash && "contraseña restablecida",
      ].filter(Boolean);
      if (changes.length) {
        await auditInTx(tx, {
          action: "user.edit", entityType: "User", entityId: id,
          userId: session.user.id, userName: session.user.name ?? session.user.username,
          summary: `Editó a @${updated.username}: ${changes.join(", ")}`,
        });
      }
      return updated;
    });

    // Clave restablecida: el usuario puede entrar ya, sin esperar a que venza un bloqueo.
    if (passwordHash) await clearLoginLock(user.username);
    return NextResponse.json({ user });
  } catch (err) {
    if (err instanceof HttpError) return err.toResponse();
    throw err;
  }
}

/** Toma el turno de escritura (serializa los cambios simultáneos) y lee al usuario. */
async function lockUser(tx: Prisma.TransactionClient, id: string) {
  await tx.$executeRaw`UPDATE "User" SET "id" = "id" WHERE "id" = ${id}`;
  const user = await tx.user.findUnique({ where: { id }, include: { customRole: true } });
  if (!user) throw new HttpError(404, "Usuario no encontrado");
  return user;
}

/** Revierte el cambio si dejó al sistema sin ningún SUPERADMIN activo. */
async function requireActiveSuperadmin(tx: Prisma.TransactionClient, before: { role: string; active: boolean }) {
  if (before.role !== "SUPERADMIN" || !before.active) return;
  if ((await tx.user.count({ where: { role: "SUPERADMIN", active: true } })) === 0) {
    throw new HttpError(409, "No puedes quitar/desactivar el último SUPERADMIN activo.");
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isStandalone()) return NextResponse.json({ error: "No disponible" }, { status: 404 });

  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canManageUsers(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const { id } = await params;
  try {
    await prisma.$transaction(async (tx) => {
      const before = await lockUser(tx, id);
      const denied = targetError(session.user, before);
      if (denied) throw new HttpError(403, denied);
      if (id === session.user.id) throw new HttpError(403, SELF_CHANGE_ERROR);
      if (!before.active) return;
      await tx.user.update({ where: { id }, data: { active: false } });
      await requireActiveSuperadmin(tx, before);
      await auditInTx(tx, {
        action: "user.edit", entityType: "User", entityId: id,
        userId: session.user.id, userName: session.user.name ?? session.user.username,
        summary: `Editó a @${before.username}: desactivado`,
      });
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof HttpError) return err.toResponse();
    throw err;
  }
}
