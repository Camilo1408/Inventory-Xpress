import type { Session } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { prisma } from "@/lib/db";
import { passwordFingerprint } from "@/lib/password";
import { resolveUserPermissions } from "@/lib/roles";

/**
 * Standalone: rol y permisos se leen de la base en cada petición, así un cambio aplica sin
 * volver a iniciar sesión. Un usuario borrado o desactivado, o una sesión abierta con una
 * clave que ya se cambió, queda sin acceso en su siguiente petición.
 */
export async function refreshStandaloneSession(session: Session, token: JWT): Promise<Session> {
  const user = token.sub
    ? await prisma.user.findUnique({ where: { id: token.sub }, include: { customRole: true } })
    : null;
  // Las sesiones anteriores a este control no traen huella: valen hasta que venzan (12 h).
  const samePassword =
    !token.passwordFingerprint || token.passwordFingerprint === passwordFingerprint(user?.passwordHash ?? "");

  if (!user || !user.active || !samePassword) {
    session.user.inventoryPermissions = [];
    session.user.inventoryAccess = false;
    return session;
  }
  const permissions = resolveUserPermissions(user);
  session.user.role = user.role;
  session.user.username = user.username;
  session.user.name = user.name ?? user.username;
  session.user.inventoryPermissions = permissions;
  session.user.inventoryAccess = permissions.length > 0;
  return session;
}
