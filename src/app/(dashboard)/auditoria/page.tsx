import { requirePageSession } from "@/lib/page-guard";
import { prisma } from "@/lib/db";
import { redirect } from "next/navigation";
import { Prisma } from "@/generated/prisma";
import { Badge } from "@/components/ui/badge";
import { canViewAudit } from "@/lib/permissions";
import { purgeOldAudit } from "@/lib/audit";
import { formatDate, parsePage } from "@/lib/utils";
import { businessRangeFilter, isBusinessDate } from "@/lib/dates";
import { AuditFilters } from "./audit-filters";

const ACTION_LABEL: Record<string, string> = {
  "daily.open": "Apertura inventario",
  "daily.close": "Cierre inventario",
  "daily.reopen": "Reapertura inventario",
  "daily.edit": "Edición inventario",
  "daily.edit_initial": "Corrección conteo inicial",
  "daily.delete": "Jornada descartada",
  "movement.edit": "Corrección de movimiento",
  "movement.delete": "Eliminación de movimiento",
  "category.create": "Categoría creada",
  "category.permissions.autocreate": "Permisos auto-creados",
  "access.denied": "Acceso denegado",
  "auth.login_failed": "Inicio de sesión fallido",
  "auth.unlock": "Inicio de sesión desbloqueado",
  "user.create": "Usuario creado",
  "user.edit": "Usuario editado",
  "role.create": "Rol creado",
  "role.edit": "Rol editado",
  "role.delete": "Rol eliminado",
  "product.create": "Producto creado",
  "product.edit": "Producto editado",
  "product.delete": "Producto borrado",
  "category.edit": "Categoría editada",
  "category.delete": "Categoría eliminada",
  "profile.edit": "Datos de acceso propios",
};

const ACTION_BADGE: Record<string, string> = {
  "daily.open": "bg-blue-100 text-blue-700 border-0",
  "daily.close": "bg-emerald-100 text-emerald-700 border-0",
  "daily.reopen": "bg-amber-100 text-amber-700 border-0",
  "daily.edit": "bg-slate-100 text-slate-600 border-0",
  "daily.edit_initial": "bg-amber-100 text-amber-700 border-0",
  "daily.delete": "bg-red-100 text-red-700 border-0",
  "movement.edit": "bg-amber-100 text-amber-700 border-0",
  "movement.delete": "bg-red-100 text-red-700 border-0",
  "category.create": "bg-violet-100 text-violet-700 border-0",
  "category.permissions.autocreate": "bg-violet-100 text-violet-700 border-0",
  "access.denied": "bg-red-100 text-red-700 border-0",
  "auth.login_failed": "bg-red-100 text-red-700 border-0",
  "auth.unlock": "bg-amber-100 text-amber-700 border-0",
  "user.create": "bg-violet-100 text-violet-700 border-0",
  "user.edit": "bg-amber-100 text-amber-700 border-0",
  "role.create": "bg-violet-100 text-violet-700 border-0",
  "role.edit": "bg-amber-100 text-amber-700 border-0",
  "role.delete": "bg-red-100 text-red-700 border-0",
  "product.create": "bg-violet-100 text-violet-700 border-0",
  "product.edit": "bg-amber-100 text-amber-700 border-0",
  "product.delete": "bg-red-100 text-red-700 border-0",
  "category.edit": "bg-amber-100 text-amber-700 border-0",
  "category.delete": "bg-red-100 text-red-700 border-0",
  "profile.edit": "bg-amber-100 text-amber-700 border-0",
};

export default async function AuditoriaPage({
  searchParams,
}: {
  searchParams: Promise<{
    page?: string; q?: string; user?: string; action?: string; result?: string; from?: string; to?: string;
  }>;
}) {
  const session = await requirePageSession();
  if (!canViewAudit(session.user)) redirect("/");

  // Mantener la tabla acotada a 6 meses en cada visita al panel.
  await purgeOldAudit().catch(() => 0);

  const sp = await searchParams;
  const page = parsePage(sp.page);
  const limit = 30;

  // Construir el filtro a partir de los parámetros de búsqueda.
  const where: Prisma.AuditLogWhereInput = {};
  if (sp.action) where.action = sp.action;
  if (sp.result) where.result = sp.result;
  if (sp.user) where.userName = sp.user;
  // Fechas de jornada (6:00 a 5:59). Una fecha mal escrita en la dirección se ignora.
  const validDate = (d?: string) => (d && isBusinessDate(d) ? d : undefined);
  where.createdAt = businessRangeFilter(validDate(sp.from), validDate(sp.to));
  if (sp.q?.trim()) {
    const q = sp.q.trim();
    where.OR = [
      { summary: { contains: q } },
      { userName: { contains: q } },
      { categoryName: { contains: q } },
    ];
  }

  const [logs, total, distinctUsers, directoryUsers] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({ distinct: ["userName"], select: { userName: true } }),
    // Directorio de usuarios con acceso a inventario (modo standalone: tabla User).
    // En modo integrado esta tabla está vacía y los usuarios vienen del JWT de Nómina.
    prisma.user.findMany({ where: { active: true }, select: { name: true, username: true } }),
  ]);

  // El nombre mostrado en auditoría es `name ?? username`; el directorio usa la misma regla.
  // En standalone todos los usuarios activos tienen acceso a inventario (modelo por rol),
  // así que aparecen automáticamente al crearlos en Gestión de usuarios.
  const directoryNames = directoryUsers.map((u) => u.name ?? u.username);
  const auditNames = distinctUsers.map((u) => u.userName);
  // Unión: todos los usuarios con acceso + cualquiera que ya tenga eventos (auto-actualizable).
  const users = Array.from(new Set([...directoryNames, ...auditNames])).sort((a, b) => a.localeCompare(b));
  const actionOptions = Object.entries(ACTION_LABEL).map(([value, label]) => ({ value, label }));

  // Querystring base para conservar los filtros en la paginación.
  const baseParams = new URLSearchParams();
  for (const k of ["q", "user", "action", "result", "from", "to"] as const) {
    if (sp[k]) baseParams.set(k, sp[k] as string);
  }
  const pageHref = (p: number) => {
    const params = new URLSearchParams(baseParams);
    params.set("page", String(p));
    return `?${params.toString()}`;
  };

  return (
    <div>
      <div className="mb-6">
        <h1 className="text-xl sm:text-2xl font-bold text-slate-900">Auditoría</h1>
        <p className="text-slate-500 text-sm mt-1">
          Registro de acciones del sistema · {total} eventos · retención de 6 meses
        </p>
      </div>

      <div className="mb-4">
        <AuditFilters
          users={users}
          actions={actionOptions}
          current={{ q: sp.q, user: sp.user, action: sp.action, result: sp.result, from: sp.from, to: sp.to }}
        />
      </div>

      <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
        {/* Móvil: tarjeta por evento */}
        <div className="md:hidden divide-y divide-slate-100">
          {logs.map((l) => (
            <div key={l.id} className="px-4 py-3 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Badge className={ACTION_BADGE[l.action] ?? "bg-slate-100 text-slate-600 border-0"}>
                  {ACTION_LABEL[l.action] ?? l.action}
                </Badge>
                {l.result === "denied" ? (
                  <Badge className="bg-red-100 text-red-700 border-0 shrink-0">Denegado</Badge>
                ) : (
                  <Badge className="bg-emerald-100 text-emerald-700 border-0 shrink-0">OK</Badge>
                )}
              </div>
              {l.summary && <p className="text-sm text-slate-600 break-words">{l.summary}</p>}
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400">
                <span className="font-medium text-slate-500">{l.userName}</span>
                {l.categoryName && <span>· {l.categoryName}</span>}
                <span>· {formatDate(l.createdAt)}</span>
              </div>
            </div>
          ))}
          {logs.length === 0 && (
            <div className="px-4 py-10 text-center text-sm text-slate-400">No hay eventos registrados</div>
          )}
        </div>

        {/* Escritorio: tabla */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-sm min-w-[820px]">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200">
                <th className="text-left text-xs font-medium text-slate-500 uppercase tracking-wide px-4 py-3 whitespace-nowrap">Fecha</th>
                <th className="text-left text-xs font-medium text-slate-500 uppercase tracking-wide px-4 py-3">Acción</th>
                <th className="text-left text-xs font-medium text-slate-500 uppercase tracking-wide px-4 py-3">Categoría</th>
                <th className="text-left text-xs font-medium text-slate-500 uppercase tracking-wide px-4 py-3">Usuario</th>
                <th className="text-left text-xs font-medium text-slate-500 uppercase tracking-wide px-4 py-3">Detalle</th>
                <th className="text-center text-xs font-medium text-slate-500 uppercase tracking-wide px-4 py-3">Resultado</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {logs.map((l) => (
                <tr key={l.id} className="hover:bg-slate-50">
                  <td className="px-4 py-3 text-xs text-slate-500 whitespace-nowrap">{formatDate(l.createdAt)}</td>
                  <td className="px-4 py-3">
                    <Badge className={ACTION_BADGE[l.action] ?? "bg-slate-100 text-slate-600 border-0"}>
                      {ACTION_LABEL[l.action] ?? l.action}
                    </Badge>
                  </td>
                  <td className="px-4 py-3 text-sm text-slate-600">{l.categoryName ?? "—"}</td>
                  <td className="px-4 py-3 text-sm text-slate-600">{l.userName}</td>
                  <td className="px-4 py-3 text-sm text-slate-500">{l.summary}</td>
                  <td className="px-4 py-3 text-center">
                    {l.result === "denied" ? (
                      <Badge className="bg-red-100 text-red-700 border-0">Denegado</Badge>
                    ) : (
                      <Badge className="bg-emerald-100 text-emerald-700 border-0">OK</Badge>
                    )}
                  </td>
                </tr>
              ))}
              {logs.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-sm text-slate-400">
                    No hay eventos registrados
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {total > limit && (
          <div className="px-4 py-3 border-t border-slate-200 flex items-center justify-between text-sm text-slate-500">
            <span>Página {page} de {Math.ceil(total / limit)}</span>
            <div className="flex gap-2">
              {page > 1 && <a href={pageHref(page - 1)} className="text-blue-600 hover:underline">Anterior</a>}
              {page * limit < total && <a href={pageHref(page + 1)} className="text-blue-600 hover:underline">Siguiente</a>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
