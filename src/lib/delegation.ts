// Techo de delegación (standalone): nadie otorga permisos que no tiene, nadie gestiona a quien
// tiene más que él, y nadie se cambia a sí mismo el rol, el estado o los permisos.
// Mismo criterio que src/lib/delegation.ts de Nómina Xpress.

import { PERMISSION_CATALOG, isBaseRole, resolveUserPermissions, type ResolvableUser } from "@/lib/roles";

export type Actor = { id: string; role: string; inventoryPermissions?: string[] };

// Los roles base traen capacidades que no son claves (operar todas las categorías, corregir
// movimientos), así que también se comparan por rango.
const RANK = { EMPLOYEE: 0, ADMIN: 1, SUPERADMIN: 2 } as const;
const rank = (role: string) => (isBaseRole(role) ? RANK[role] : 0);

const LABELS = new Map(PERMISSION_CATALOG.map((p) => [p.key, p.label]));
const describe = (keys: string[]) =>
  keys.slice(0, 5).map((k) => LABELS.get(k) ?? k).join(", ") + (keys.length > 5 ? ` y ${keys.length - 5} más` : "");

/** Claves de `keys` que el actor no tiene (vacío = puede otorgarlas). */
export function ungrantable(actor: Actor, keys: Iterable<string>): string[] {
  const own = new Set(actor.inventoryPermissions ?? []);
  return [...keys].filter((k) => !own.has(k));
}

/** ¿Qué tiene este usuario que el actor no? Un usuario inactivo cuenta como si estuviera activo. */
function above(actor: Actor, user: ResolvableUser): string | null {
  if (rank(user.role) > rank(actor.role)) return `rol ${user.role}`;
  const keys = ungrantable(actor, resolveUserPermissions({ ...user, active: true }));
  return keys.length ? describe(keys) : null;
}

export const SELF_CHANGE_ERROR = "No puedes cambiar tu propio rol, estado ni permisos";

/** Error si el actor no puede gestionar a `user`; null si puede. */
export function targetError(actor: Actor, user: ResolvableUser): string | null {
  const extra = above(actor, user);
  return extra && `No puedes gestionar a un usuario con permisos que tú no tienes (${extra})`;
}

/** Error si el resultado del cambio queda por encima del actor; null si está dentro del techo. */
export function grantError(actor: Actor, after: ResolvableUser): string | null {
  const extra = above(actor, after);
  return extra && `No puedes otorgar permisos que tú no tienes (${extra})`;
}

/** Igual que `grantError`, para una lista suelta de claves (roles personalizados). */
export function grantKeysError(actor: Actor, keys: Iterable<string>): string | null {
  const extra = ungrantable(actor, keys);
  return extra.length ? `No puedes otorgar permisos que tú no tienes (${describe(extra)})` : null;
}

type Access = { role: string; active: boolean; customRoleId: string | null; permsGrant: string; permsRevoke: string };

/** ¿Cambia el rol, el estado o los permisos? Reenviar los mismos valores no cuenta. */
export function changesAccess(before: Access, after: Access): boolean {
  const same = (a: string, b: string) => {
    const [x, y] = [a, b].map((raw) => JSON.stringify([...(JSON.parse(raw || "[]") as string[])].sort()));
    return x === y;
  };
  return (
    before.role !== after.role ||
    before.active !== after.active ||
    before.customRoleId !== after.customRoleId ||
    !same(before.permsGrant, after.permsGrant) ||
    !same(before.permsRevoke, after.permsRevoke)
  );
}
