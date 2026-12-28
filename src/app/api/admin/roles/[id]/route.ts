import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { canManageUsers } from "@/lib/permissions";
import { parsePermissionsJson, sanitizePermissionKeys } from "@/lib/roles";
import { auditInTx } from "@/lib/audit";
import { config } from "@/lib/config";
import { SELF_CHANGE_ERROR, grantError, grantKeysError } from "@/lib/delegation";
import { HttpError } from "@/lib/http-error";
import { lockRow, writeTx, type Tx } from "@/lib/write-tx";
import { z } from "zod";
import { parseBody } from "@/lib/api-body";
import { apiRoute } from "@/lib/route-errors";

const updateRoleSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  permissions: z.unknown().optional(),
  active: z.boolean().optional(),
});

function isStandalone() {
  return config.features.userManagement;
}

async function handlePatch(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isStandalone()) return NextResponse.json({ error: "No disponible" }, { status: 404 });

  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canManageUsers(session.user)) return NextResponse.json({ error: "Sin permiso" }, { status: 403 });

  const { id } = await params;
  const parsed = await parseBody(req, updateRoleSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  try {
    const role = await writeTx(async (tx) => {
      const before = await lockRole(tx, id);
      const beforeKeys = parsePermissionsJson(before.permissions);
      const keys = body.permissions === undefined ? beforeKeys : sanitizePermissionKeys(body.permissions);
      const after = { permissions: JSON.stringify(keys), active: body.active ?? before.active };
      const accessChanged = after.active !== before.active || [...keys].sort().join() !== [...beforeKeys].sort().join();

      if (accessChanged) {
        if (before.users.some((u) => u.id === session.user.id)) throw new HttpError(403, SELF_CHANGE_ERROR);
        // Ni un rol con permisos que el actor no tiene (antes o después), ni un usuario que con
        // el cambio quede por encima (al desactivar un rol, vuelve a mandar el rol base).
        const denied =
          grantKeysError(session.user, [...beforeKeys, ...keys]) ??
          before.users.map((u) => grantError(session.user, { ...u, customRole: after })).find(Boolean);
        if (denied) throw new HttpError(403, denied);
      }

      const updated = await tx.role.update({
        where: { id },
        data: {
          ...after,
          ...(body.name !== undefined && { name: body.name.trim() }),
          ...(body.description !== undefined && { description: body.description.trim() || null }),
        },
      });
      await auditInTx(tx, {
        action: "role.edit", entityType: "Role", entityId: id,
        userId: session.user.id, userName: session.user.name ?? session.user.username,
        summary: `Editó el rol "${updated.name}"${accessChanged ? ` (${keys.length} permisos, ${after.active ? "activo" : "inactivo"})` : ""}`,
      });
      return updated;
    });
    return NextResponse.json({ role });
  } catch (err) {
    if (err instanceof HttpError) return err.toResponse();
    throw err;
  }
}

/** Toma el turno de escritura y lee el rol con sus usuarios. */
async function lockRole(tx: Tx, id: string) {
  await lockRow(tx, "Role", id);
  const role = await tx.role.findUnique({
    where: { id },
    include: { users: { select: { id: true, role: true, permsGrant: true, permsRevoke: true } } },
  });
  if (!role) throw new HttpError(404, "Rol no encontrado");
  return role;
}

async function handleDelete(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isStandalone()) return NextResponse.json({ error: "No disponible" }, { status: 404 });

  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canManageUsers(session.user)) return NextResponse.json({ error: "Sin permiso" }, { status: 403 });

  const { id } = await params;
  try {
    await writeTx(async (tx) => {
      const role = await lockRole(tx, id);
      const denied = grantKeysError(session.user, parsePermissionsJson(role.permissions));
      if (denied) throw new HttpError(403, denied);
      // Si tiene usuarios asignados, no se puede borrar: primero hay que reasignarlos.
      if (role.users.length > 0) {
        throw new HttpError(409, `El rol está asignado a ${role.users.length} usuario(s). Reasígnalos antes de eliminar.`, { code: "HAS_USERS" });
      }
      await tx.role.delete({ where: { id } });
      await auditInTx(tx, {
        action: "role.delete", entityType: "Role", entityId: id,
        userId: session.user.id, userName: session.user.name ?? session.user.username,
        summary: `Eliminó el rol "${role.name}"`,
      });
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof HttpError) return err.toResponse();
    throw err;
  }
}

export const PATCH = apiRoute(handlePatch);
export const DELETE = apiRoute(handleDelete);
