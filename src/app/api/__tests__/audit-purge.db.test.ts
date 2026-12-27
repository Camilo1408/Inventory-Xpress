// La purga de auditoría: solo con el secreto, solo lo vencido y dejando constancia.

import "@/test/db"; // primero
import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUDIT_RETENTION_DAYS } from "@/lib/audit";
import { prisma } from "@/lib/db";
import { GET } from "../cron/audit-purge/route";

const SECRET = "valor-de-prueba";
const DAY = 86_400_000;
const call = (authorization?: string) =>
  GET(new Request("http://localhost/api/cron/audit-purge?days=0", { headers: authorization ? { authorization } : {} }));
const row = (id: string, ageDays: number) =>
  prisma.auditLog.create({
    data: { id, action: "x", entityType: "x", userId: "u", userName: "u", summary: "x", createdAt: new Date(Date.now() - ageDays * DAY) },
  });

beforeEach(async () => {
  vi.stubEnv("CRON_SECRET", SECRET);
  await prisma.auditLog.deleteMany();
  await row("vieja", AUDIT_RETENTION_DAYS + 1);
  await row("reciente", AUDIT_RETENTION_DAYS - 1);
});
afterEach(() => vi.unstubAllEnvs());
afterAll(() => prisma.$disconnect());

describe("GET /api/cron/audit-purge", () => {
  it.each([["sin cabecera", undefined], ["otro secreto", "Bearer otro"], ["sin Bearer", SECRET], ["vacío", "Bearer "]])(
    "[NEG] %s ⇒ 401 y no borra nada",
    async (_, header) => {
      expect((await call(header)).status).toBe(401);
      expect(await prisma.auditLog.count()).toBe(2);
    },
  );

  it.each(["", " "])("[NEG] sin CRON_SECRET configurado no opera nadie", async (value) => {
    vi.stubEnv("CRON_SECRET", value);
    for (const header of ["Bearer ", "Bearer undefined", undefined]) expect((await call(header)).status).toBe(401);
    expect(await prisma.auditLog.count()).toBe(2);
  });

  it("borra solo lo vencido y deja un registro; repetirla no hace nada", async () => {
    expect(await (await call(`Bearer ${SECRET}`)).json()).toEqual({ ok: true, retentionDays: 180, deleted: 1 });
    const left = await prisma.auditLog.findMany({ orderBy: { createdAt: "asc" } });
    expect(left.map((r) => r.action)).toEqual(["x", "audit.purge"]);
    expect(left[1].summary).toContain("1 registro");
    expect(await (await call(`Bearer ${SECRET}`)).json()).toMatchObject({ deleted: 0 });
    expect(await prisma.auditLog.count()).toBe(2);
  });

  it("está programada en vercel.json", () => {
    const { crons } = JSON.parse(readFileSync("vercel.json", "utf8")) as { crons: { path: string }[] };
    expect(crons.map((c) => c.path)).toContain("/api/cron/audit-purge");
  });
});
