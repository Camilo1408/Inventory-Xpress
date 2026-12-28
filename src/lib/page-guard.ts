import type { Session } from "next-auth";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { canAccessInventory } from "@/lib/permissions";

/**
 * Sesión con acceso vigente, para el inicio de cada página del panel. El proxy decide con lo
 * que trae la cookie; aquí `auth()` ya consultó el estado actual, así que un usuario
 * desactivado deja de ver datos en su siguiente petición. Va en cada página y no solo en el
 * layout: al navegar dentro de la app, Next.js pide la página sin volver a correr el layout.
 */
export async function requirePageSession(): Promise<Session> {
  const session = await auth();
  if (!session) redirect("/login");
  if (!canAccessInventory(session.user)) redirect("/unauthorized");
  return session;
}
