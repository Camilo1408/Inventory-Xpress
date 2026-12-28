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

import { encode, type JWT } from "next-auth/jwt";

export const SESSION_CHECK_SALT = "nx.inventory-session-check";
export const SESSION_CHECK_TTL_MS = 60_000;
/** Pausa después de un fallo, para todas las sesiones de esta instancia. */
export const RETRY_AFTER_MS = 15_000;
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

/** Solo para pruebas. */
export function clearSessionCheckCache() {
  cache.clear();
  pausedUntil = 0;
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

/**
 * Pregunta a Nómina por la sesión. Si no se pudo saber, devuelve lo último que respondió
 * sobre ella, o null si no hay nada (falla abierta).
 */
export async function fetchNominaSessionState(
  claims: { id: string; tenantId: string; sv: unknown },
  deps: Deps = defaultDeps(),
): Promise<NominaSessionState | null> {
  if (!deps.nominaUrl || !deps.secret) {
    console.warn("[session-check] Falta NOMINA_APP_URL o NEXTAUTH_SECRET: sesión sin verificar");
    return null;
  }

  const key = `${claims.tenantId}|${claims.id}|${String(claims.sv)}`;
  const hit = cache.get(key);
  if (hit && deps.now() - hit.at < SESSION_CHECK_TTL_MS) return hit.state;

  const lastKnown = hit?.state ?? null;
  if (deps.now() < pausedUntil) return lastKnown;
  const unknown = (reason: string) => {
    pausedUntil = deps.now() + RETRY_AFTER_MS;
    console.warn(`[session-check] ${reason}: sesión sin verificar`);
    return lastKnown;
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
    return state;
  } catch (err) {
    return unknown(`Nómina no respondió (${(err as Error).name})`);
  }
}

/**
 * Aplica el estado de Nómina al token del inventario: null cierra la sesión; si es
 * vigente, refresca rol y permisos; si no se pudo saber, deja el token como está.
 */
export async function applyNominaSession(token: JWT, deps?: Deps): Promise<JWT | null> {
  const id = (token.id as string | undefined) ?? token.sub;
  const tenantId = token.tenantId as string | undefined;
  if (!id || !tenantId) return token;

  const state = await fetchNominaSessionState({ id, tenantId, sv: token.sv }, deps);
  if (!state) return token;
  if (!state.valid) return null;
  token.role = state.role;
  token.inventoryAccess = state.inventoryAccess;
  token.inventoryPermissions = state.inventoryPermissions;
  return token;
}
