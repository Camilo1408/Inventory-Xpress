import "@/test/db"; // primero
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { audit, purgeOldAudit, AUDIT_RETENTION_DAYS } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { getNumericAlertProducts } from "@/lib/alert-data";
import { buildPermissionRegistry, notifyNominaCategoryCreated } from "@/lib/permission-registry";
import { slugify, uniqueSlug } from "@/lib/slug";
import { getStockStatus, parsePage } from "@/lib/utils";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("slug (base de las claves de permiso)", () => {
  it.each([["Cócteles", "cocteles"], ["  Congelador #1 ", "congelador-1"], ["¡¡!!", "categoria"], ["Año Ñandú", "ano-nandu"]])(
    "%s ⇒ %s", (name, slug) => expect(slugify(name)).toBe(slug));
  it("si ya existe, agrega el siguiente número libre", () =>
    expect(uniqueSlug("Barra", new Set(["barra", "barra-2"]))).toBe("barra-3"));
});

describe("getStockStatus", () => {
  it.each([[-1, 0, "empty"], [0, 5, "empty"], [5, 5, "low"], [5.001, 5, "ok"], [1, 0, "ok"]] as const)(
    "stock %d, mínimo %d ⇒ %s", (stock, min, status) => expect(getStockStatus(stock, min)).toBe(status));
});

describe("parsePage", () => {
  it.each([[null, 1], ["3", 3], ["2.9", 2], ["0", 1], ["-4", 1], ["abc", 1], ["1e99", 1_000_000]])("%s ⇒ %d", (v, page) => expect(parsePage(v)).toBe(page));
});

describe("getNumericAlertProducts", () => {
  it("solo productos activos con mínimo definido", async () => {
    await prisma.product.deleteMany();
    for (const [name, minStock, active] of [["B", 2, true], ["A", 1, true], ["sin mínimo", 0, true], ["inactivo", 5, false]] as const) {
      await prisma.product.create({ data: { name, unit: "kg", minStock, active } });
    }
    expect((await getNumericAlertProducts()).map((p) => p.name)).toEqual(["A", "B"]);
  });
});

describe("aviso a Nómina", () => {
  const entry = { slug: "bar", name: "Bar", keys: ["inventory:daily:bar:view"] };

  it("sin URL configurada no llama a nadie", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await notifyNominaCategoryCreated(entry);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("[NEG] envía las claves con límite de tiempo, y si Nómina falla no rompe nada", async () => {
    vi.stubEnv("NOMINA_PERMISSION_SYNC_URL", "https://nomina.test/sync");
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<never>>().mockRejectedValue(new Error("caída"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(notifyNominaCategoryCreated(entry)).resolves.toBeUndefined();
    const init = fetchMock.mock.calls[0][1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body as string)).toMatchObject({ category: { slug: "bar" }, keys: entry.keys });
  });

  it("el registro ignora categorías sin slug", () =>
    expect(buildPermissionRegistry([{ slug: null, name: "x" }, { slug: "bar", name: "Bar" }]).categories.map((c) => c.slug)).toEqual(["bar"]));
});

describe("auditoría", () => {
  const row = (createdAt: Date) =>
    prisma.auditLog.create({ data: { action: "x", entityType: "x", userId: "u", userName: "u", summary: "x", createdAt } });
  const DAY = 86_400_000;
  beforeEach(() => prisma.auditLog.deleteMany());

  it("la purga borra solo lo que pasa de la retención", async () => {
    await row(new Date(Date.now() - (AUDIT_RETENTION_DAYS + 1) * DAY));
    const recent = await row(new Date(Date.now() - (AUDIT_RETENTION_DAYS - 1) * DAY));
    expect(await purgeOldAudit()).toBe(1);
    expect((await prisma.auditLog.findMany()).map((r) => r.id)).toEqual([recent.id]);
  });

  it("[NEG] si no se puede escribir, `audit` lo deja en el log y no lanza", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(prisma.auditLog, "create").mockRejectedValueOnce(new Error("sin base") as never);
    await expect(audit({ action: "x", entityType: "x", userId: "u", userName: "u", summary: "x" })).resolves.toBeUndefined();
    expect(log).toHaveBeenCalled();
  });
});
