import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { AUDIT_RETENTION_DAYS, purgeOldAudit } from "@/lib/audit";
import { apiRoute } from "@/lib/route-errors";

export const dynamic = "force-dynamic";

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Purga mensual de la auditoría. La llama Vercel Cron (vercel.json) con
 * `Authorization: Bearer ${CRON_SECRET}`. Sin el secreto configurado no opera nadie. No recibe
 * parámetros: la retención es fija, así que ni con el secreto se puede borrar lo reciente.
 */
async function handleGet(req: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  const sent = req.headers.get("authorization") ?? "";
  if (!secret || !timingSafeEqual(digest(sent), digest(`Bearer ${secret}`))) {
    return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  }
  const deleted = await purgeOldAudit();
  return NextResponse.json({ ok: true, retentionDays: AUDIT_RETENTION_DAYS, deleted });
}

export const GET = apiRoute(handleGet);
