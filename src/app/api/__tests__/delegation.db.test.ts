// Techo de delegación en usuarios y roles (standalone): nadie otorga permisos que no tiene,
// nadie gestiona a quien tiene más, nadie se cambia a sí mismo, y siempre queda un SUPERADMIN.

import { jsonRequest, routeParams, testUser } from "@/test/db-standalone"; // primero
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

let session: ReturnType<typeof testUser> | null;
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => session) }));

import { prisma } from "@/lib/db";
import { resolveUserPermissions } from "@/lib/roles";
import { POST as createUser } from "../admin/users/route";
import { PATCH as patchUser, DELETE as deleteUser } from "../admin/users/[id]/route";
import { POST as unlockUser } from "../admin/users/[id]/unlock/route";
import { POST as createRole } from "../admin/roles/route";
import { PATCH as patchRole, DELETE as deleteRole } from "../admin/roles/[id]/route";

const MANAGE = "inventory:users:manage";
const AUDIT = "inventory:audit:view";
const HARD_DELETE = "inventory:products:hard_delete";
const PASSWORD = "clave-de-prueba";

const user = (username: string, role: string, extra: Record<string, unknown> = {}) =>
  prisma.user.create({ data: { username, role, passwordHash: "x", ...extra }, include: { customRole: true } });

/** Sesión del usuario tal como la arma refreshStandaloneSession. */
async function actAs(id: string) {
  const u = await prisma.user.findUniqueOrThrow({ where: { id }, include: { customRole: true } });
  session = testUser(resolveUserPermissions(u), u.role);
  session.user.id = u.id;
}
const status = async (res: Promise<Response>) => (await res).status;
const edit = (id: string, body: unknown) => patchUser(jsonRequest("PATCH", body), routeParams(id));
const create = (body: object) => createUser(jsonRequest("POST", { username: "nuevo", password: PASSWORD, ...body }));

let boss: { id: string };
let manager: { id: string };
let employee: { id: string };

beforeEach(async () => {
  await prisma.auditLog.deleteMany();
  await prisma.user.deleteMany();
  await prisma.role.deleteMany();
  boss = await user("jefe", "SUPERADMIN");
  // Un ADMIN al que se le concedió gestionar usuarios, y nada más.
  manager = await user("gestor", "ADMIN", { permsGrant: JSON.stringify([MANAGE]) });
  employee = await user("empleado", "EMPLOYEE");
  await actAs(manager.id);
});
afterAll(() => prisma.$disconnect());

describe("nadie otorga lo que no tiene", () => {
  it.each([
    ["crear un SUPERADMIN", { role: "SUPERADMIN" }],
    ["crear con un permiso que no tiene", { permsGrant: [HARD_DELETE] }],
  ])("[NEG] %s ⇒ 403 y no se crea", async (_, body) => {
    expect(await status(create(body))).toBe(403);
    expect(await prisma.user.count({ where: { username: "nuevo" } })).toBe(0);
  });

  it("[NEG] ni al editar, ni por un rol personalizado", async () => {
    const strong = await prisma.role.create({ data: { name: "F", slug: "f", permissions: JSON.stringify([HARD_DELETE]) } });
    for (const body of [{ role: "SUPERADMIN" }, { permsGrant: [HARD_DELETE] }, { customRoleId: strong.id }]) {
      expect(await status(edit(employee.id, body)), JSON.stringify(body)).toBe(403);
    }
    expect(await prisma.user.findUnique({ where: { id: employee.id } })).toMatchObject({ role: "EMPLOYEE", permsGrant: "[]", customRoleId: null });
    expect(await prisma.auditLog.count()).toBe(0);
  });

  it("[NEG] un EMPLOYEE con todas las claves de un ADMIN no asigna el rol ADMIN (trae más que claves)", async () => {
    const keys = resolveUserPermissions({ role: "ADMIN" });
    const e = await user("casi-admin", "EMPLOYEE", { permsGrant: JSON.stringify([...keys, MANAGE]) });
    await actAs(e.id);
    expect(await status(edit(employee.id, { role: "ADMIN" }))).toBe(403);
  });

  it("dentro de su techo sí puede, y queda auditado", async () => {
    expect(await status(create({ role: "ADMIN" }))).toBe(201);
    expect(await status(edit(employee.id, { permsGrant: [AUDIT] }))).toBe(200);
    const actions = (await prisma.auditLog.findMany({ orderBy: { createdAt: "asc" } })).map((a) => a.action);
    expect(actions).toEqual(["user.create", "user.edit"]);
  });
});

describe("nadie gestiona a quien tiene más", () => {
  it("[NEG] editar, restablecer la clave, desactivar o desbloquear a un SUPERADMIN ⇒ 403", async () => {
    expect(await status(edit(boss.id, { name: "x" }))).toBe(403);
    expect(await status(edit(boss.id, { password: PASSWORD }))).toBe(403);
    expect(await status(deleteUser(jsonRequest("DELETE"), routeParams(boss.id)))).toBe(403);
    expect(await status(unlockUser(jsonRequest("POST"), routeParams(boss.id)))).toBe(403);
    expect(await prisma.user.findUnique({ where: { id: boss.id } })).toMatchObject({ active: true, passwordHash: "x", name: null });
  });

  it("[NEG] un usuario desactivado con más permisos no se reactiva desde abajo", async () => {
    const old = await user("antiguo", "SUPERADMIN", { active: false });
    expect(await status(edit(old.id, { active: true }))).toBe(403);
  });
});

describe("nadie se cambia a sí mismo", () => {
  it.each([
    [{ role: "EMPLOYEE" }], [{ active: false }], [{ permsGrant: [MANAGE, AUDIT] }], [{ permsRevoke: [AUDIT] }], [{ password: PASSWORD }],
  ])("[NEG] %j ⇒ 403", async (body) => {
    expect(await status(edit(manager.id, body))).toBe(403);
  });

  it("[NEG] desactivarse por DELETE o editar el rol personalizado que uno tiene ⇒ 403", async () => {
    expect(await status(deleteUser(jsonRequest("DELETE"), routeParams(manager.id)))).toBe(403);
    const own = await prisma.role.create({ data: { name: "G", slug: "g", permissions: JSON.stringify([MANAGE, AUDIT]) } });
    await prisma.user.update({ where: { id: manager.id }, data: { customRoleId: own.id } });
    await actAs(manager.id);
    expect(await status(patchRole(jsonRequest("PATCH", { permissions: [MANAGE] }), routeParams(own.id)))).toBe(403);
  });

  it("su nombre sí, aunque el formulario reenvíe los mismos permisos", async () => {
    expect(await status(edit(manager.id, { name: "Gestor", role: "ADMIN", active: true, customRoleId: null, permsGrant: [MANAGE], permsRevoke: [] }))).toBe(200);
  });
});

describe("roles personalizados", () => {
  it("[NEG] crear, ampliar o borrar un rol con permisos que no tiene ⇒ 403", async () => {
    expect(await status(createRole(jsonRequest("POST", { name: "X", permissions: [HARD_DELETE] })))).toBe(403);
    const weak = await prisma.role.create({ data: { name: "D", slug: "d", permissions: "[]" } });
    expect(await status(patchRole(jsonRequest("PATCH", { permissions: [HARD_DELETE] }), routeParams(weak.id)))).toBe(403);
    const strong = await prisma.role.create({ data: { name: "F", slug: "f", permissions: JSON.stringify([HARD_DELETE]) } });
    expect(await status(deleteRole(jsonRequest("DELETE"), routeParams(strong.id)))).toBe(403);
    expect((await prisma.role.findMany({ orderBy: { slug: "asc" } })).map((r) => r.permissions)).toEqual(["[]", JSON.stringify([HARD_DELETE])]);
  });

  it("[NEG] desactivar un rol que hoy limita a un SUPERIOR de rol base ⇒ 403", async () => {
    // El gestor EMPLOYEE no puede devolverle a un ADMIN sus permisos de rol base.
    const limited = await prisma.role.create({ data: { name: "L", slug: "l", permissions: JSON.stringify(["inventory:view"]) } });
    await user("admin-limitado", "ADMIN", { customRoleId: limited.id });
    const e = await user("gestor2", "EMPLOYEE", { permsGrant: JSON.stringify([MANAGE]) });
    await actAs(e.id);
    expect(await status(patchRole(jsonRequest("PATCH", { active: false }), routeParams(limited.id)))).toBe(403);
  });

  it("dentro del techo: crear, editar y borrar quedan auditados; con usuarios no se borra", async () => {
    const res = await createRole(jsonRequest("POST", { name: "Cajero", permissions: [AUDIT] }));
    const { role } = (await res.json()) as { role: { id: string } };
    expect(await status(patchRole(jsonRequest("PATCH", { name: "Caja" }), routeParams(role.id)))).toBe(200);
    await prisma.user.update({ where: { id: employee.id }, data: { customRoleId: role.id } });
    expect(await status(deleteRole(jsonRequest("DELETE"), routeParams(role.id)))).toBe(409);
    await prisma.user.update({ where: { id: employee.id }, data: { customRoleId: null } });
    expect(await status(deleteRole(jsonRequest("DELETE"), routeParams(role.id)))).toBe(200);
    expect(await prisma.auditLog.count({ where: { entityType: "Role" } })).toBe(3);
  });
});

describe("integridad", () => {
  it("[NEG] dos SUPERADMIN que se degradan a la vez: siempre queda uno", async () => {
    const other = await user("jefa", "SUPERADMIN");
    const as = (id: string) => { const s = testUser(resolveUserPermissions({ role: "SUPERADMIN" }), "SUPERADMIN"); s.user.id = id; return s; };
    const { auth } = await import("@/lib/auth");
    vi.mocked(auth).mockImplementationOnce((async () => as(boss.id)) as never).mockImplementationOnce((async () => as(other.id)) as never);
    const codes = await Promise.all([status(edit(other.id, { role: "ADMIN" })), status(edit(boss.id, { role: "ADMIN" }))]);
    expect(codes.sort()).toEqual([200, 409]);
    expect(await prisma.user.count({ where: { role: "SUPERADMIN", active: true } })).toBe(1);
  });

  it("[NEG] nombre de usuario repetido ⇒ 409; id inexistente ⇒ 404 (antes, 500)", async () => {
    expect(await status(create({ username: "empleado" }))).toBe(409);
    expect(await status(edit("no-existe", { name: "x" }))).toBe(404);
    expect(await status(deleteUser(jsonRequest("DELETE"), routeParams("no-existe")))).toBe(404);
  });

  it("[NEG] si la auditoría falla, el cambio de permisos se revierte", async () => {
    await prisma.$executeRawUnsafe(`CREATE TRIGGER no_audit BEFORE INSERT ON "AuditLog" BEGIN SELECT RAISE(ABORT, 'x'); END`);
    try {
      expect((await edit(employee.id, { permsGrant: [AUDIT] })).status).toBe(500);
      expect((await prisma.user.findUniqueOrThrow({ where: { id: employee.id } })).permsGrant).toBe("[]");
    } finally {
      await prisma.$executeRawUnsafe("DROP TRIGGER no_audit");
    }
  });
});
