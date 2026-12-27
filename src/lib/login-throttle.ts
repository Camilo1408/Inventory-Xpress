import { reportError } from "@/lib/error-report";
import { prisma } from "@/lib/db";

/**
 * Límite de intentos de inicio de sesión (modo standalone). Mismas reglas que Nómina Xpress:
 *   - usuario + IP: 5 fallos en 15 min bloquean a ese usuario desde esa IP;
 *   - solo usuario: 20 fallos en 15 min, desde cualquier IP, lo bloquean en todas.
 * El bloqueo es progresivo (15, 30 y 60 min como tope), se levanta solo y un inicio de
 * sesión correcto borra los contadores. Tras 24 h sin fallos se olvida.
 *
 * Los contadores viven en la base (tabla LoginThrottle) porque en Vercel cada petición puede
 * caer en una instancia distinta. Los usuarios inexistentes cuentan igual que los reales,
 * para que el bloqueo no revele qué usuarios existen.
 *
 * Diferencia con Nómina: el intento se cuenta ANTES de comparar la clave y dentro de una
 * transacción. Si se contara después, cien intentos en paralelo leerían el mismo contador
 * y pasarían todos.
 */
export const THROTTLE = {
  userIpLimit: 5,
  userLimit: 20,
  windowMs: 15 * 60_000,
  baseLockMs: 15 * 60_000,
  maxLockMs: 60 * 60_000,
  staleMs: 24 * 60 * 60_000,
} as const;

export type ThrottleRecord = {
  failures: number;
  windowStart: Date;
  lockedUntil: Date | null;
  lockCount: number;
  lastFailureAt: Date;
};

interface ThrottleTx {
  get(key: string): Promise<ThrottleRecord | null>;
  set(key: string, rec: ThrottleRecord): Promise<void>;
}

export interface ThrottleStore {
  /**
   * Ejecuta `fn` sin que otro intento lea ni escriba los contadores a la vez. Antes borra
   * los registros cuyo último fallo es anterior a `staleBefore`.
   */
  exclusive<T>(staleBefore: Date, fn: (tx: ThrottleTx) => Promise<T>): Promise<T>;
  remove(keys: string[]): Promise<void>;
}

export type ThrottleKeys = { userIp: string; user: string };

const MAX_USERNAME_IN_KEY = 100;

export function throttleKeys(username: string, ip: string | null): ThrottleKeys {
  const u = username.trim().toLowerCase().slice(0, MAX_USERNAME_IN_KEY);
  return { userIp: `u:${u}|ip:${ip?.trim() || "?"}`, user: `u:${u}` };
}

/** Duración del bloqueo número `lockCount` (1 = primero): 15, 30, 60 min, tope 60. */
export function lockDurationMs(lockCount: number): number {
  return Math.min(THROTTLE.baseLockMs * 2 ** Math.max(0, lockCount - 1), THROTTLE.maxLockMs);
}

/** Milisegundos que le quedan al bloqueo (0 = no está bloqueado). */
export function lockRemainingMs(rec: ThrottleRecord | null, now: Date): number {
  if (!rec?.lockedUntil) return 0;
  return Math.max(0, rec.lockedUntil.getTime() - now.getTime());
}

/** Registra un fallo y, si llega al límite, abre un bloqueo. Función pura. */
export function applyFailure(rec: ThrottleRecord | null, now: Date, limit: number): ThrottleRecord {
  let r: ThrottleRecord;
  if (!rec || now.getTime() - rec.lastFailureAt.getTime() >= THROTTLE.staleMs) {
    r = { failures: 0, windowStart: now, lockedUntil: null, lockCount: 0, lastFailureAt: now };
  } else if (now.getTime() - rec.windowStart.getTime() >= THROTTLE.windowMs) {
    // Ventana vencida: los fallos empiezan de cero, el historial de bloqueos se conserva.
    r = { ...rec, failures: 0, windowStart: now, lockedUntil: null };
  } else {
    r = { ...rec };
  }
  r.failures += 1;
  r.lastFailureAt = now;
  if (r.failures >= limit) {
    r.lockCount += 1;
    r.lockedUntil = new Date(now.getTime() + lockDurationMs(r.lockCount));
    r.failures = 0;
    r.windowStart = now;
  }
  return r;
}

export type Attempt =
  | { allowed: false }
  /** `lockMs` > 0: si la clave resulta incorrecta, este intento deja el login bloqueado. */
  | { allowed: true; lockMs: number };

/**
 * Cuenta el intento como fallido antes de comprobar la clave (si resulta correcta,
 * `clearThrottle` borra los contadores). Con un bloqueo vigente no se permite.
 */
export async function beginAttempt(store: ThrottleStore, keys: ThrottleKeys, now: Date): Promise<Attempt> {
  return store.exclusive(new Date(now.getTime() - THROTTLE.staleMs), async (tx) => {
    const prevUserIp = await tx.get(keys.userIp);
    const prevUser = await tx.get(keys.user);
    if (lockRemainingMs(prevUserIp, now) > 0 || lockRemainingMs(prevUser, now) > 0) return { allowed: false };

    const userIp = applyFailure(prevUserIp, now, THROTTLE.userIpLimit);
    const user = applyFailure(prevUser, now, THROTTLE.userLimit);
    await tx.set(keys.userIp, userIp);
    await tx.set(keys.user, user);
    return { allowed: true, lockMs: Math.max(lockRemainingMs(userIp, now), lockRemainingMs(user, now)) };
  });
}

export async function clearThrottle(store: ThrottleStore, keys: ThrottleKeys): Promise<void> {
  await store.remove([keys.userIp, keys.user]);
}

/** Almacén real: tabla LoginThrottle (ver prisma/turso-migrate-login-throttle.mjs). */
export const prismaThrottleStore: ThrottleStore = {
  async exclusive(staleBefore, fn) {
    return prisma.$transaction(async (tx) => {
      // La PRIMERA operación debe ser una escritura: las transacciones se abren en modo
      // diferido y solo una escritura toma el bloqueo que ordena los intentos simultáneos.
      await tx.loginThrottle.deleteMany({ where: { lastFailureAt: { lt: staleBefore } } });
      return fn({
        async get(key) {
          return tx.loginThrottle.findUnique({
            where: { key },
            select: { failures: true, windowStart: true, lockedUntil: true, lockCount: true, lastFailureAt: true },
          });
        },
        async set(key, rec) {
          await tx.loginThrottle.upsert({ where: { key }, create: { key, ...rec }, update: rec });
        },
      });
    });
  },
  async remove(keys) {
    await prisma.loginThrottle.deleteMany({ where: { key: { in: keys } } });
  },
};

// ── Desbloqueo (por un administrador o al restablecer la contraseña) ───────────

/** Borra todos los contadores (y bloqueos) del usuario. Devuelve cuántos borró. */
export async function unlockLogin(username: string): Promise<number> {
  const { user } = throttleKeys(username, null);
  // `startsWith` va a un LIKE: "_" o "%" en el usuario actúan como comodines, así que el
  // filtro exacto se hace aquí para no tocar los contadores de otro usuario.
  const rows = await prisma.loginThrottle.findMany({ where: { key: { startsWith: user } }, select: { key: true } });
  const keys = rows.map((r) => r.key).filter((k) => k === user || k.startsWith(`${user}|ip:`));
  if (keys.length === 0) return 0;
  const { count } = await prisma.loginThrottle.deleteMany({ where: { key: { in: keys } } });
  return count;
}

/** Como `unlockLogin`, pero nunca lanza: un fallo aquí no debe impedir cambiar una clave. */
export async function clearLoginLock(username: string): Promise<void> {
  try {
    await unlockLogin(username);
  } catch (err) {
    reportError("login-throttle: no se pudieron borrar los contadores", err);
  }
}

/**
 * Usuarios (en minúsculas) con un bloqueo vigente, por usuario o desde alguna IP. Nunca
 * lanza: sin la tabla, la pantalla de usuarios sigue abriendo.
 */
export async function lockedUsernames(now: Date = new Date()): Promise<Set<string>> {
  try {
    const rows = await prisma.loginThrottle.findMany({ where: { lockedUntil: { gt: now } }, select: { key: true } });
    return new Set(rows.map((r) => r.key.slice(2).split("|ip:")[0]));
  } catch (err) {
    reportError("login-throttle: no se pudieron leer los bloqueos", err);
    return new Set();
  }
}

/** ¿Este usuario aparece en el conjunto que devuelve `lockedUsernames`? */
export function isUsernameLocked(locked: Set<string>, username: string): boolean {
  return locked.has(throttleKeys(username, null).user.slice(2));
}
