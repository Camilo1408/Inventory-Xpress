import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { config } from "@/lib/config";
import { targetError } from "@/lib/delegation";
import { unlockLogin } from "@/lib/login-throttle";
import { canManageUsers } from "@/lib/permissions";
import { apiRoute } from "@/lib/route-errors";

/**
 * POST /api/admin/users/[id]/unlock — borra los contadores de intentos fallidos del usuario
 * para que pueda entrar sin esperar a que venza el bloqueo.
 */
async function handlePost(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!config.features.userManagement) return NextResponse.json({ error: "No disponible" }, { status: 404 });

  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canManageUsers(session.user)) return NextResponse.json({ error: "Sin permiso" }, { status: 403 });

  const { id } = await params;
  const target = await prisma.user.findUnique({ where: { id }, include: { customRole: true } });
  if (!target) return NextResponse.json({ error: "Usuario no encontrado" }, { status: 404 });
  const denied = targetError(session.user, target);
  if (denied) return NextResponse.json({ error: denied }, { status: 403 });

  const cleared = await unlockLogin(target.username);
  await audit({
    action: "auth.unlock", entityType: "User", entityId: target.id,
    userId: session.user.id, userName: session.user.name ?? session.user.username,
    summary: `Desbloqueó el inicio de sesión de @${target.username}`,
  });
  return NextResponse.json({ ok: true, cleared });
}

export const POST = apiRoute(handlePost);
