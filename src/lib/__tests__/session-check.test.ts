// I-H1b: en modo integrated el inventario pregunta a Nómina si la sesión sigue
// vigente (RN-19 de Nómina) y por los permisos actuales.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { decode, type JWT } from "next-auth/jwt";
import { canAccessInventory, canCreateProducts, isAdminRole } from "../permissions";
import {
  applyNominaSession,
  clearSessionCheckCache,
  fetchNominaSessionState,
  OUTAGE_LIMIT_MS,
  RETRY_AFTER_MS,
  SESSION_CHECK_SALT,
  SESSION_CHECK_TTL_MS,
  sessionAccess,
} from "../session-check";

const SECRET = "secreto-de-prueba-de-32-caracteres!!";
const VALID = {
  valid: true,
  role: "EMPLOYEE",
  inventoryAccess: true,
  inventoryPermissions: ["inventory:view", "inventory:daily:bar:view"],
};

let clock = 1_000_000;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function deps(respond: (req: { url: string; init: RequestInit }) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) =>
    respond({ url: String(url), init: init ?? {} }),
  );
  return {
    fetchMock,
    deps: {
      fetch: fetchMock as unknown as typeof fetch,
      now: () => clock,
      nominaUrl: "https://nomina.example.com/",
      secret: SECRET,
    },
  };
}

const sessionToken = (): JWT => ({
  sub: "u1",
  id: "u1",
  username: "cajero",
  tenantId: "t1",
  sv: 2,
  role: "ADMIN",
  inventoryAccess: true,
  inventoryPermissions: ["inventory:view", "inventory:products:edit"],
});

beforeEach(() => {
  clearSessionCheckCache();
  clock = 1_000_000;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("fetchNominaSessionState", () => {
  it("envía a Nómina un token corto cifrado con la sal propia (no la de la cookie)", async () => {
    const { deps: d, fetchMock } = deps(() => json(VALID));
    await fetchNominaSessionState({ id: "u1", tenantId: "t1", sv: 2 }, d);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://nomina.example.com/api/inventory-permissions/session");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("manual");
    const bearer = String((init?.headers as Record<string, string>).authorization).replace("Bearer ", "");
    const claims = await decode({ token: bearer, secret: SECRET, salt: SESSION_CHECK_SALT });
    expect(claims).toMatchObject({ id: "u1", tenantId: "t1", sv: 2 });
    expect((claims?.exp as number) - (claims?.iat as number)).toBeLessThanOrEqual(120);
    await expect(decode({ token: bearer, secret: SECRET, salt: "__Secure-nx.session-token" })).rejects.toThrow();
  });

  it("[LIM] reutiliza la respuesta durante 1 minuto por sesión y luego vuelve a preguntar", async () => {
    const { deps: d, fetchMock } = deps(() => json(VALID));
    await fetchNominaSessionState({ id: "u1", tenantId: "t1", sv: 2 }, d);
    clock += SESSION_CHECK_TTL_MS - 1;
    await fetchNominaSessionState({ id: "u1", tenantId: "t1", sv: 2 }, d);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    clock += 2;
    await fetchNominaSessionState({ id: "u1", tenantId: "t1", sv: 2 }, d);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("una versión de sesión distinta no usa la caché de la anterior", async () => {
    const { deps: d, fetchMock } = deps(() => json(VALID));
    await fetchNominaSessionState({ id: "u1", tenantId: "t1", sv: 2 }, d);
    await fetchNominaSessionState({ id: "u1", tenantId: "t1", sv: 3 }, d);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("[NEG] falla abierta: Nómina caído ⇒ null y no queda en caché", async () => {
    let down = true;
    const { deps: d, fetchMock } = deps(() => {
      if (down) throw new Error("ECONNREFUSED");
      return json(VALID);
    });
    await expect(fetchNominaSessionState({ id: "u1", tenantId: "t1", sv: 2 }, d)).resolves.toBeNull();
    down = false;
    clock += RETRY_AFTER_MS;
    await expect(fetchNominaSessionState({ id: "u1", tenantId: "t1", sv: 2 }, d)).resolves.toEqual(VALID);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("[LIM] tras un fallo no vuelve a preguntar en 15 s, ni por otras sesiones: nadie espera de más", async () => {
    const { deps: d, fetchMock } = deps(() => { throw new Error("TimeoutError"); });
    for (const id of ["u1", "u2", "u1"]) await fetchNominaSessionState({ id, tenantId: "t1", sv: 2 }, d);
    clock += RETRY_AFTER_MS - 1;
    await fetchNominaSessionState({ id: "u3", tenantId: "t1", sv: 2 }, d);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    clock += 1;
    await fetchNominaSessionState({ id: "u3", tenantId: "t1", sv: 2 }, d);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([["revocada", { valid: false }], ["con permisos recortados", VALID]])(
    "[NEG] si Nómina cae, una sesión %s no recupera lo que traía el JWT",
    async (_, answer) => {
      let down = false;
      const { deps: d } = deps(() => {
        if (down) throw new Error("ECONNREFUSED");
        return json(answer);
      });
      const claims = { id: "u1", tenantId: "t1", sv: 2 };
      await fetchNominaSessionState(claims, d);
      down = true;
      for (const wait of [SESSION_CHECK_TTL_MS + 1, 1, RETRY_AFTER_MS]) {
        clock += wait;
        await expect(fetchNominaSessionState(claims, d)).resolves.toEqual(answer);
      }
    },
  );

  it("[NEG] un Nómina sin el endpoint (redirige a /login) ⇒ null", async () => {
    const { deps: d } = deps(() => new Response(null, { status: 307, headers: { location: "/login" } }));
    await expect(fetchNominaSessionState({ id: "u1", tenantId: "t1", sv: 2 }, d)).resolves.toBeNull();
  });

  it("[NEG] 200 que no es JSON, o JSON con otro formato ⇒ null", async () => {
    const html = deps(() => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }));
    await expect(fetchNominaSessionState({ id: "u1", tenantId: "t1", sv: 2 }, html.deps)).resolves.toBeNull();
    clearSessionCheckCache();
    const odd = deps(() => json({ valid: true, role: "ADMIN", inventoryPermissions: "todo" }));
    await expect(fetchNominaSessionState({ id: "u1", tenantId: "t1", sv: 2 }, odd.deps)).resolves.toBeNull();
  });

  it("[NEG] sin NOMINA_APP_URL ⇒ null sin llamar a nadie", async () => {
    const { deps: d, fetchMock } = deps(() => json(VALID));
    await expect(
      fetchNominaSessionState({ id: "u1", tenantId: "t1", sv: 2 }, { ...d, nominaUrl: undefined }),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("applyNominaSession", () => {
  it("[RN-19] sesión revocada en Nómina ⇒ null (el inventario cierra la sesión)", async () => {
    const { deps: d } = deps(() => json({ valid: false }));
    await expect(applyNominaSession(sessionToken(), d)).resolves.toBeNull();
  });

  it("sesión vigente ⇒ refresca rol y permisos sin volver a iniciar sesión", async () => {
    const { deps: d } = deps(() => json(VALID));
    const out = await applyNominaSession(sessionToken(), d);
    expect(out).toMatchObject({
      sub: "u1",
      role: "EMPLOYEE",
      inventoryAccess: true,
      inventoryPermissions: ["inventory:view", "inventory:daily:bar:view"],
    });
  });

  it("[NEG] Nómina sin responder ⇒ mismo rol y permisos, y queda anotado desde cuándo", async () => {
    const { deps: d } = deps(() => {
      throw new Error("timeout");
    });
    const token = sessionToken();
    await expect(applyNominaSession(token, d)).resolves.toEqual({
      ...sessionToken(), nominaFailingSince: clock, nominaOutage: false,
    });
  });

  it("usa sub si el token no trae id; sin tenantId no consulta", async () => {
    const { deps: d, fetchMock } = deps(() => json(VALID));
    const { id: _id, ...noId } = sessionToken();
    void _id;
    await applyNominaSession(noId as JWT, d);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { tenantId: _t, ...noTenant } = sessionToken();
    void _t;
    await expect(applyNominaSession(noTenant as unknown as JWT, d)).resolves.toEqual(noTenant);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Tope de 4 h sin Nómina", () => {
  let up = false;
  const nomina = () => deps(() => {
    if (!up) throw new Error("timeout");
    return json(VALID);
  }).deps;
  const access = (token: JWT | null) => sessionAccess(token as JWT).inventoryAccess;
  beforeEach(() => { up = false; });

  it("[LIM] entra hasta el último instante antes de las 4 h; al cumplirse queda sin nada, sin cerrar la sesión", async () => {
    const start = clock;
    let token = await applyNominaSession(sessionToken(), nomina());
    clock = start + OUTAGE_LIMIT_MS - 1;
    token = await applyNominaSession(token as JWT, nomina());
    expect(access(token)).toBe(true);

    clock = start + OUTAGE_LIMIT_MS;
    token = await applyNominaSession(token as JWT, nomina());
    expect(token).not.toBeNull();
    expect(sessionAccess(token as JWT)).toEqual({ inventoryAccess: false, inventoryPermissions: [], nominaOutage: true });
    // El token compartido con Nómina conserva sus datos: solo se retiene lo que ve la app.
    expect(token).toMatchObject({ role: "ADMIN", inventoryAccess: true, inventoryPermissions: sessionToken().inventoryPermissions });
  });

  it("al volver Nómina se recupera solo, y una falla nueva empieza de cero", async () => {
    let token = await applyNominaSession(sessionToken(), nomina());
    clock += OUTAGE_LIMIT_MS;
    token = await applyNominaSession(token as JWT, nomina());
    expect(access(token)).toBe(false);

    clock += RETRY_AFTER_MS;
    up = true;
    token = await applyNominaSession(token as JWT, nomina());
    expect(access(token)).toBe(true);
    expect(token).not.toHaveProperty("nominaFailingSince");

    clock += OUTAGE_LIMIT_MS;
    up = false;
    expect(access(await applyNominaSession(token as JWT, nomina()))).toBe(true);
  });

  it("volver tras una noche sin usarlo no cuenta como caída: se mide desde que Nómina falla", async () => {
    up = true;
    const token = await applyNominaSession(sessionToken(), nomina());
    clock += 10 * 60 * 60 * 1000;
    up = false;
    expect(access(await applyNominaSession(token as JWT, nomina()))).toBe(true);
  });

  it("el tope sigue contando en otra instancia (cookie) y con una cookie vieja (memoria)", async () => {
    const token = (await applyNominaSession(sessionToken(), nomina())) as JWT;
    clock += OUTAGE_LIMIT_MS;
    expect(access(await applyNominaSession(sessionToken(), nomina()))).toBe(false); // cookie sin la marca
    clearSessionCheckCache(); // instancia nueva
    expect(access(await applyNominaSession({ ...token }, nomina()))).toBe(false);
  });

  it("[NEG] tampoco lo salva el rol: el propietario queda sin acceso", async () => {
    await applyNominaSession(sessionToken(), nomina());
    clock += OUTAGE_LIMIT_MS;
    const token = (await applyNominaSession({ ...sessionToken(), role: "PROPRIETARY" }, nomina())) as JWT;
    const user = { id: "u1", username: "x", tenantId: "t1", role: "PROPRIETARY", ...sessionAccess(token) };
    expect(canAccessInventory(user)).toBe(false);
    expect(canCreateProducts(user)).toBe(false);
    expect(isAdminRole(user)).toBe(false);
  });
});
