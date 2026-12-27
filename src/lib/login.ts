import { reportError } from "@/lib/error-report";
import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { CredentialsSignin } from "next-auth";
import { prisma } from "@/lib/db";
import { audit } from "@/lib/audit";
import { hashPassword, passwordFingerprint } from "@/lib/password";
import { resolveUserPermissions } from "@/lib/roles";
import {
  beginAttempt,
  clearThrottle,
  prismaThrottleStore,
  throttleKeys,
  type Attempt,
  type ThrottleStore,
} from "@/lib/login-throttle";

/**
 * Auth.js lo devuelve al cliente como `code: "locked"`: la pantalla muestra "demasiados
 * intentos". Se responde igual exista o no el usuario.
 */
export class LoginLockedError extends CredentialsSignin {
  code = "locked";
}

// Hash de relleno con el mismo costo que las claves reales: se compara contra él cuando el
// usuario no existe, para que la respuesta tarde lo mismo. Se calcula una vez por instancia.
let dummyHash: Promise<string> | null = null;
const getDummyHash = () => (dummyHash ??= hashPassword(randomBytes(32).toString("hex")));

/**
 * Si la tabla de intentos falla (p. ej. la migración aún no corrió en esa base), el login
 * sigue funcionando sin límite: dejar a todos fuera es peor. Queda en el log.
 */
async function failOpen<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    reportError("login-throttle: sin límite de intentos para esta petición", err);
    return fallback;
  }
}

/** IP del cliente. En Vercel la primera de `x-forwarded-for` la pone la plataforma. */
function clientIp(request: Request | undefined): string | null {
  const headers = request?.headers;
  return headers?.get("x-forwarded-for")?.split(",")[0]?.trim() || headers?.get("x-real-ip") || null;
}

type Deps = { store?: ThrottleStore; now?: () => Date };

/** `authorize` del proveedor Credentials (src/lib/auth.ts). */
export async function authorizeCredentials(
  credentials: Partial<Record<string, unknown>> | undefined,
  request: Request | undefined,
  { store = prismaThrottleStore, now = () => new Date() }: Deps = {},
) {
  const username = typeof credentials?.username === "string" ? credentials.username : "";
  const password = typeof credentials?.password === "string" ? credentials.password : "";
  if (!username || !password) return null;

  const keys = throttleKeys(username, clientIp(request));
  const attempt = await failOpen<Attempt>(() => beginAttempt(store, keys, now()), { allowed: true, lockMs: 0 });
  if (!attempt.allowed) throw new LoginLockedError();

  const user = await prisma.user.findUnique({ where: { username }, include: { customRole: true } });
  // bcrypt SIEMPRE, también para usuarios inexistentes o desactivados: sin esto el tiempo de
  // respuesta decía qué usuarios existen.
  const valid = await bcrypt.compare(password, user?.passwordHash ?? (await getDummyHash()));

  if (!user || !user.active || !valid) {
    // Un usuario inexistente no se audita: el nombre escrito puede ser una clave mal puesta.
    if (user) {
      const reason = user.active ? "contraseña incorrecta" : "usuario desactivado";
      const lock = attempt.lockMs > 0 ? `. Bloqueado ${Math.round(attempt.lockMs / 60_000)} min por intentos fallidos` : "";
      await audit({
        action: "auth.login_failed", entityType: "User", entityId: user.id,
        userId: user.id, userName: user.name ?? user.username,
        summary: `Inicio de sesión fallido de @${user.username} (${reason})${lock}`, result: "denied",
      });
    }
    if (attempt.lockMs > 0) throw new LoginLockedError();
    return null;
  }

  await failOpen(() => clearThrottle(store, keys), undefined);
  const permissions = resolveUserPermissions(user);
  return {
    id: user.id,
    username: user.username,
    name: user.name ?? user.username,
    role: user.role,
    inventoryAccess: permissions.length > 0,
    inventoryPermissions: permissions,
    tenantId: "standalone",
    passwordFingerprint: passwordFingerprint(user.passwordHash),
  };
}
