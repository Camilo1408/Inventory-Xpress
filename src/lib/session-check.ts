// Verificación de la sesión contra Nómina Xpress (modo integrated, I-H1b).
//
// El inventario lee la cookie de sesión que emite Nómina, pero no tiene su base de
// datos. Sin esta consulta, una sesión revocada en Nómina (usuario desactivado,
// contraseña o rol cambiados) seguía abriendo el inventario hasta 12 h, y los
// permisos de inventario quedaban congelados mientras el usuario no volviera a
// Nómina. Aquí le preguntamos a Nómina, como mucho una vez por minuto por sesión:
//
//   POST ${NOMINA_APP_URL}/api/inventory-permissions/session
//   Authorization: Bearer <JWE de 2 min con { id, tenantId, sv }>
//
// La consulta va cifrada con el NEXTAUTH_SECRET compartido y una sal propia, que
// DEBE ser idéntica a SESSION_CHECK_SALT de Nómina (src/lib/session-state.ts).
//
// Falla abierta: si Nómina no responde o responde algo inesperado (un Nómina sin
// este endpoint redirige a /login), vale la última respuesta conocida de esa sesión y, si no
// hay, lo que traía el JWT; queda un aviso en el log. Solo una respuesta explícita
// { valid: false } la cierra, y una sesión ya cerrada no se reabre porque Nómina se caiga.
// Tras un fallo no se vuelve a preguntar durante RETRY_AFTER_MS: así una caída de Nómina no
// deja cada pantalla del inventario esperando.
//
// La falla abierta tiene un tope: OUTAGE_LIMIT_MS desde que Nómina EMPEZÓ a fallar. Pasado ese
// tiempo la sesión queda sin acceso (`nominaOutage`), sin cerrarse: en cuanto Nómina responde,
// el usuario sigue donde estaba. El inicio de la falla va en el JWT (el proxy vuelve a emitir la
// cookie en cada página), porque la memoria se pierde al cambiar de instancia; la memoria cubre
// a quien reenvíe una cookie vieja. No se mide desde la última respuesta: quien vuelve por la
// mañana la tiene de anoche, y un fallo de un segundo lo dejaría fuera.

import { encode, type JWT } from "next-auth/jwt";

export const SESSION_CHECK_SALT = "nx.inventory-session-check";
export const SESSION_CHECK_TTL_MS = 60_000;
/** Pausa después de un fallo, para todas las sesiones de esta instancia. */
export const RETRY_AFTER_MS = 15_000;
/** Tiempo máximo que el inventario sigue abierto sin que Nómina responda. */
export const OUTAGE_LIMIT_MS = 4 * 60 * 60 * 1000;
const REQUEST_MAX_AGE_SECONDS = 120;
const TIMEOUT_MS = 3_000;
const MAX_CACHE_ENTRIES = 1_000;

export type NominaSessionState =
  | { valid: false }
  | { valid: true; role: string; inventoryAccess: boolean; inventoryPermissions: string[] };

type Deps = {
  fetch: typeof fetch;
  now: () => number;
  nominaUrl: string | undefined;
  secret: string | undefined;
};

const defaultDeps = (): Deps => ({
  fetch: globalThis.fetch,
  now: Date.now,
  nominaUrl: process.env.NOMINA_APP_URL?.trim(),
  secret: process.env.NEXTAUTH_SECRET ?? process.env.AUTH_SECRET,
});

const cache = new Map<string, { state: NominaSessionState; at: number }>();

let pausedUntil = 0;
/** Desde cuándo falla Nómina para esta instancia; null si su última respuesta fue buena. */
let failingSince: number | null = null;

/** Solo para pruebas. */
export function clearSessionCheckCache() {
  cache.clear();
  pausedUntil = 0;
  failingSince = null;
}

function parseState(body: unknown): NominaSessionState | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (b.valid === false) return { valid: false };
  if (
    b.valid === true &&
    typeof b.role === "string" &&
    typeof b.inventoryAccess === "boolean" &&
    Array.isArray(b.inventoryPermissions) &&
    b.inventoryPermissions.every((k) => typeof k === "string")
  ) {
    return {
      valid: true,
      role: b.role,
      inventoryAccess: b.inventoryAccess,
      inventoryPermissions: b.inventoryPermissions as string[],
    };
  }
  return null;
}

type Claims = { id: string; tenantId: string; sv: unknown };

/**
 * Pregunta a Nómina por la sesión. Si no se pudo saber, devuelve lo último que respondió
 * sobre ella, o null si no hay nada (falla abierta).
 */
export async function fetchNominaSessionState(claims: Claims, deps: Deps = defaultDeps()): Promise<NominaSessionState | null> {
  return (await askNomina(claims, deps)).state;
}

/** `failingSince`: desde cuándo falla Nómina, o null si el estado viene de una respuesta vigente. */
async function askNomina(claims: Claims, deps: Deps): Promise<{ state: NominaSessionState | null; failingSince: number | null }> {
  if (!deps.nominaUrl || !deps.secret) {
    console.warn("[session-check] Falta NOMINA_APP_URL o NEXTAUTH_SECRET: sesión sin verificar");
    failingSince ??= deps.now();
    return { state: null, failingSince };
  }

  const key = `${claims.tenantId}|${claims.id}|${String(claims.sv)}`;
  const hit = cache.get(key);
  if (hit && deps.now() - hit.at < SESSION_CHECK_TTL_MS) return { state: hit.state, failingSince: null };

  const lastKnown = hit?.state ?? null;
  if (deps.now() < pausedUntil) return { state: lastKnown, failingSince };
  const unknown = (reason: string) => {
    pausedUntil = deps.now() + RETRY_AFTER_MS;
    failingSince ??= deps.now();
    console.warn(`[session-check] ${reason}: sesión sin verificar`);
    return { state: lastKnown, failingSince };
  };

  try {
    const bearer = await encode({
      token: { id: claims.id, tenantId: claims.tenantId, sv: claims.sv },
      secret: deps.secret,
      salt: SESSION_CHECK_SALT,
      maxAge: REQUEST_MAX_AGE_SECONDS,
    });
    const res = await deps.fetch(`${deps.nominaUrl.replace(/\/+$/, "")}/api/inventory-permissions/session`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const isJson = res.headers.get("content-type")?.includes("application/json");
    if (res.status !== 200 || !isJson) {
      return unknown(`Nómina respondió ${res.status}`);
    }
    const state = parseState(await res.json());
    if (!state) return unknown("Respuesta de Nómina con otro formato");
    if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
    cache.set(key, { state, at: deps.now() });
    failingSince = null;
    return { state, failingSince };
  } catch (err) {
    return unknown(`Nómina no respondió (${(err as Error).name})`);
  }
}

/**
 * Aplica el estado de Nómina al token del inventario: null cierra la sesión; si es
 * vigente, refresca rol y permisos; si no se pudo saber, deja el token como está y, pasado
 * OUTAGE_LIMIT_MS, lo marca con `nominaOutage` (ver sessionAccess).
 */
export async function applyNominaSession(token: JWT, deps: Deps = defaultDeps()): Promise<JWT | null> {
  const id = (token.id as string | undefined) ?? token.sub;
  const tenantId = token.tenantId as string | undefined;
  if (!id || !tenantId) return token;

  const { state, failingSince: since } = await askNomina({ id, tenantId, sv: token.sv }, deps);
  if (since === null) {
    delete token.nominaFailingSince;
    delete token.nominaOutage;
  } else {
    token.nominaFailingSince = Math.min(since, token.nominaFailingSince ?? since);
    token.nominaOutage = deps.now() - token.nominaFailingSince >= OUTAGE_LIMIT_MS;
  }
  if (!state) return token;
  if (!state.valid) return null;
  token.role = state.role;
  token.inventoryAccess = state.inventoryAccess;
  token.inventoryPermissions = state.inventoryPermissions;
  return token;
}

/** Acceso que se entrega a la app. Con Nómina caída más del tope no hay ninguno. */
export function sessionAccess(token: JWT) {
  const outage = token.nominaOutage === true;
  return {
    inventoryAccess: !outage && (token.inventoryAccess ?? false),
    inventoryPermissions: outage ? [] : (token.inventoryPermissions ?? []),
    nominaOutage: outage,
  };
}
