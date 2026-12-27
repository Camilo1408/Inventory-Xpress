import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import bcrypt from "bcryptjs";
import { hashPassword, passwordField, passwordProblem } from "@/lib/password";
import { config } from "@/lib/config";
import { canAccessInventory } from "@/lib/permissions";
import { auditInTx } from "@/lib/audit";
import { HttpError } from "@/lib/http-error";
import { apiRoute, handleHttpErrors } from "@/lib/route-errors";
import { lockRow, writeTx } from "@/lib/write-tx";
import { z } from "zod";
import { parseBody } from "@/lib/api-body";

const profileSchema = z.object({
  currentPassword: z.string().nullish(),
  newUsername: z.string().nullish(),
  newPassword: passwordField,
});

function isStandalone() {
  return config.features.userManagement;
}

/** PATCH /api/profile — el usuario en sesión edita su propio usuario/contraseña. */
async function handlePatch(req: Request) {
  // En modo integrado, el perfil se gestiona en Nómina Xpress.
  if (!isStandalone()) return NextResponse.json({ error: "No disponible" }, { status: 404 });

  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canAccessInventory(session.user)) return NextResponse.json({ error: "Sin permiso" }, { status: 403 });

  const parsed = await parseBody(req, profileSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  if (!body.currentPassword) {
    return NextResponse.json({ error: "Ingresa tu contraseña actual" }, { status: 400 });
  }

  const user = await prisma.user.findUnique({ where: { id: session.user.id } });
  if (!user) return NextResponse.json({ error: "Usuario no encontrado" }, { status: 404 });

  const valid = await bcrypt.compare(body.currentPassword, user.passwordHash);
  if (!valid) {
    return NextResponse.json({ error: "La contraseña actual es incorrecta" }, { status: 401 });
  }

  const newUsername = body.newUsername?.trim() || undefined;
  const changesUsername = newUsername !== undefined && newUsername !== user.username;
  if (changesUsername && (newUsername.length < 3 || /\s/.test(newUsername))) {
    return NextResponse.json({ error: "El usuario debe tener mínimo 3 caracteres y sin espacios" }, { status: 400 });
  }
  if (body.newPassword) {
    const weak = passwordProblem(body.newPassword);
    if (weak) return NextResponse.json({ error: weak }, { status: 400 });
  }
  if (!changesUsername && !body.newPassword) {
    return NextResponse.json({ error: "No hay cambios para guardar" }, { status: 400 });
  }
  // bcrypt es lento a propósito: se calcula antes de tomar el turno de escritura.
  const passwordHash = body.newPassword ? await hashPassword(body.newPassword) : undefined;

  return handleHttpErrors(async () => {
    const username = await writeTx(async (tx) => {
      await lockRow(tx, "User", user.id);
      const current = await tx.user.findUnique({ where: { id: user.id }, select: { passwordHash: true } });
      if (current?.passwordHash !== user.passwordHash) {
        throw new HttpError(409, "Tu contraseña cambió mientras guardabas. Inicia sesión de nuevo.");
      }
      if (changesUsername) {
        const taken = await tx.user.findFirst({ where: { username: newUsername, id: { not: user.id } }, select: { id: true } });
        if (taken) throw new HttpError(409, "Ese nombre de usuario ya está en uso");
      }
      const updated = await tx.user.update({
        where: { id: user.id },
        data: { ...(changesUsername && { username: newUsername }), ...(passwordHash && { passwordHash }) },
      });
      const changes = [
        ...(changesUsername ? [`usuario "${user.username}" → "${newUsername}"`] : []),
        ...(passwordHash ? ["contraseña"] : []),
      ];
      await auditInTx(tx, {
        action: "profile.edit", entityType: "User", entityId: user.id,
        userId: user.id, userName: updated.name ?? updated.username,
        summary: `Cambió sus propios datos de acceso: ${changes.join(", ")}`,
      });
      return updated.username;
    });
    return NextResponse.json({ ok: true, username });
  });
}

export const PATCH = apiRoute(handlePatch);
