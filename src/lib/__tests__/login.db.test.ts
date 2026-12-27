// Inicio de sesión standalone contra una SQLite real: límite de intentos (también con una
// ráfaga en paralelo), bcrypt siempre, y sesiones que caen al cambiar la clave.

import { jsonRequest, routeParams, testUser } from "@/test/db-standalone"; // primero
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// next-auth no carga fuera de Next: basta un Error con `code`.
vi.mock("next-auth", () => ({ CredentialsSignin: class extends Error { code = "credentials"; } }));
let session: ReturnType<typeof testUser> | null;
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => session) }));

import { execFileSync } from "node:child_process";
import { createClient } from "@libsql/client";
import bcrypt from "bcryptjs";
import type { Session } from "next-auth";
import { prisma } from "@/lib/db";
import { authorizeCredentials } from "@/lib/login";
import { lockedUsernames } from "@/lib/login-throttle";
import { passwordFingerprint } from "@/lib/password";
import { ALL_PERMISSION_KEYS } from "@/lib/roles";
import { refreshStandaloneSession } from "@/lib/standalone-session";
import { PATCH as patchUser } from "@/app/api/admin/users/[id]/route";
import { POST as createUser } from "@/app/api/admin/users/route";
import { POST as unlock } from "@/app/api/admin/users/[id]/unlock/route";
import { PATCH as patchProfile } from "@/app/api/profile/route";

const GOOD = "clave-correcta";
let user: { id: string; passwordHash: string };

const login = (username: string, password: string, ip = "1.2.3.4") =>
  authorizeCredentials(
    { username, password },
    new Request("http://localhost/api/auth/callback/credentials", { method: "POST", headers: { "x-forwarded-for": ip } }),
  );

beforeEach(async () => {
  await prisma.auditLog.deleteMany();
  await prisma.loginThrottle.deleteMany();
  await prisma.user.deleteMany();
  // Costo 4: aquí no se mide la fortaleza del hash.
  user = await prisma.user.create({
    data: { username: "ana", name: "Ana", role: "ADMIN", passwordHash: await bcrypt.hash(GOOD, 4) },
  });
  session = testUser([...ALL_PERMISSION_KEYS], "SUPERADMIN");
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("límite de intentos", () => {
  it("al quinto fallo se bloquea, y ni la clave correcta entra", async () => {
    for (let i = 0; i < 4; i++) expect(await login("ana", "mala")).toBeNull();
    await expect(login("ana", "mala")).rejects.toMatchObject({ code: "locked" });
    await expect(login("ana", GOOD)).rejects.toMatchObject({ code: "locked" });
    expect(await login("ana", GOOD, "9.9.9.9")).toMatchObject({ id: user.id });
  });

  it("[NEG] 30 intentos en paralelo no pasan del límite: solo 5 llegan a comparar la clave", async () => {
    const compare = vi.spyOn(bcrypt, "compare");
    const results = await Promise.allSettled(Array.from({ length: 30 }, () => login("ana", "mala")));
    expect(compare).toHaveBeenCalledTimes(5);
    expect(results.filter((r) => r.status === "rejected").length).toBeGreaterThanOrEqual(25);
    compare.mockRestore();
  });

  it("un usuario inexistente también pasa por bcrypt y se bloquea igual", async () => {
    const compare = vi.spyOn(bcrypt, "compare");
    for (let i = 0; i < 4; i++) expect(await login("fantasma", "x")).toBeNull();
    expect(compare).toHaveBeenCalledTimes(4);
    // El hash de relleno cuesta lo mismo que uno real (12).
    expect(bcrypt.getRounds(compare.mock.calls[0][1])).toBe(12);
    await expect(login("fantasma", "x")).rejects.toMatchObject({ code: "locked" });
    expect(await prisma.auditLog.count()).toBe(0);
    compare.mockRestore();
  });

  it("un usuario desactivado con la clave correcta no entra y queda auditado", async () => {
    await prisma.user.update({ where: { id: user.id }, data: { active: false } });
    expect(await login("ana", GOOD)).toBeNull();
    expect(await prisma.auditLog.findFirst()).toMatchObject({ action: "auth.login_failed", result: "denied" });
  });

  it("entrar bien borra los contadores", async () => {
    for (let i = 0; i < 4; i++) await login("ana", "mala");
    await login("ana", GOOD);
    expect(await prisma.loginThrottle.count()).toBe(0);
  });

  it("[NEG] sin la tabla (migración pendiente) el login sigue funcionando", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await prisma.$executeRawUnsafe(`ALTER TABLE "LoginThrottle" RENAME TO "LoginThrottle_off"`);
    try {
      expect(await login("ana", GOOD)).toMatchObject({ id: user.id });
      expect(await login("ana", "mala")).toBeNull();
      expect(await lockedUsernames()).toEqual(new Set());
      expect(log).toHaveBeenCalled();
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE "LoginThrottle_off" RENAME TO "LoginThrottle"`);
      log.mockRestore();
    }
  });
});

describe("desbloqueo", () => {
  const block = async () => { for (let i = 0; i < 5; i++) await login("ana", "mala").catch(() => {}); };

  it("un administrador desbloquea y queda auditado", async () => {
    await block();
    expect(await lockedUsernames()).toEqual(new Set(["ana"]));
    expect((await unlock(jsonRequest("POST"), routeParams(user.id))).status).toBe(200);
    expect(await login("ana", GOOD)).toMatchObject({ id: user.id });
    expect(await prisma.auditLog.count({ where: { action: "auth.unlock" } })).toBe(1);
  });

  it("no toca los contadores de un usuario de nombre parecido", async () => {
    const other = await prisma.user.create({ data: { username: "a_a", passwordHash: "x" } });
    await block();
    await unlock(jsonRequest("POST"), routeParams(other.id)); // "_" es comodín en LIKE
    expect(await lockedUsernames()).toEqual(new Set(["ana"]));
  });

  it("restablecer la clave también desbloquea", async () => {
    await block();
    expect((await patchUser(jsonRequest("PATCH", { password: "otra-clave-larga" }), routeParams(user.id))).status).toBe(200);
    expect(await login("ana", "otra-clave-larga")).toMatchObject({ id: user.id });
  });

  it("[NEG] sin permiso de gestionar usuarios ⇒ 403", async () => {
    await block();
    session = testUser(["inventory:view"]);
    expect((await unlock(jsonRequest("POST"), routeParams(user.id))).status).toBe(403);
    expect(await lockedUsernames()).toEqual(new Set(["ana"]));
  });
});

describe("clave mínima de 10 caracteres", () => {
  it.each([["123456789", 400], ["1234567890", 201], ["ñ".repeat(37), 400]])("crear usuario con «%s» ⇒ %i", async (password, status) => {
    expect((await createUser(jsonRequest("POST", { username: "nuevo", password }))).status).toBe(status);
  });

  it("[NEG] tampoco al restablecerla ni en el perfil propio", async () => {
    expect((await patchUser(jsonRequest("PATCH", { password: "corta" }), routeParams(user.id))).status).toBe(400);
    session!.user.id = user.id;
    const res = await patchProfile(jsonRequest("PATCH", { currentPassword: GOOD, newPassword: "corta" }));
    expect(res.status).toBe(400);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash).toBe(user.passwordHash);
  });
});

describe("refreshStandaloneSession", () => {
  const refresh = (token: Record<string, unknown>) => {
    const base = { ...testUser(["inventory:view"], "ADMIN"), expires: "" } as unknown as Session;
    return refreshStandaloneSession(base, { sub: user.id, ...token } as never);
  };

  it("con la clave vigente trae los permisos actuales", async () => {
    const s = await refresh({ passwordFingerprint: passwordFingerprint(user.passwordHash) });
    expect(s.user).toMatchObject({ role: "ADMIN", name: "Ana", inventoryAccess: true });
    expect(s.user.inventoryPermissions).toContain("inventory:stock:adjust");
  });

  it("[NEG] una sesión abierta con la clave anterior queda sin acceso", async () => {
    const token = { passwordFingerprint: passwordFingerprint(user.passwordHash) };
    await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await bcrypt.hash("clave-nueva-1", 4) } });
    expect((await refresh(token)).user).toMatchObject({ inventoryAccess: false, inventoryPermissions: [] });
  });

  it("[NEG] un usuario desactivado o borrado queda sin acceso", async () => {
    await prisma.user.update({ where: { id: user.id }, data: { active: false } });
    expect((await refresh({})).user).toMatchObject({ inventoryAccess: false, inventoryPermissions: [] });
    await prisma.user.delete({ where: { id: user.id } });
    expect((await refresh({})).user).toMatchObject({ inventoryAccess: false, inventoryPermissions: [] });
  });

  it("una sesión anterior a este cambio (sin huella) sigue valiendo", async () => {
    expect((await refresh({})).user.inventoryAccess).toBe(true);
  });
});

describe("prisma/turso-migrate-login-throttle.mjs", () => {
  it("es idempotente y deja la tabla igual que el schema de Prisma", async () => {
    const file = `node_modules/.cache/inv-test/migrate-${process.pid}.db`;
    const env = { ...process.env, TURSO_DATABASE_URL: `file:./${file}` };
    for (let i = 0; i < 2; i++) execFileSync(process.execPath, ["prisma/turso-migrate-login-throttle.mjs"], { env, stdio: "pipe" });

    const db = createClient({ url: `file:./${file}` });
    const columns = await db.execute(`PRAGMA table_info("LoginThrottle")`);
    const expected = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(`PRAGMA table_info("LoginThrottle")`);
    const shape = (rows: Record<string, unknown>[]) =>
      rows.map((r) => [r.name, r.type, Number(r.notnull), r.dflt_value == null ? null : String(r.dflt_value), Number(r.pk)]);
    expect(shape(columns.rows as unknown as Record<string, unknown>[])).toEqual(shape(expected));
    db.close();
  });
});
