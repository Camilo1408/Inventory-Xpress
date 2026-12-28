import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { reportError } from "@/lib/error-report";
import { apiRoute } from "@/lib/route-errors";

export const dynamic = "force-dynamic";

const TIMEOUT_MS = 5_000;

/**
 * Salud para un monitor externo: 200 si la base responde, 503 si no. Es pública, así que no
 * dice nada más (ni versión, ni cliente, ni el error); el detalle queda en el log.
 */
async function handleGet() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ok = true;
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("la base no respondió a tiempo")), TIMEOUT_MS); }),
    ]);
  } catch (err) {
    ok = false;
    reportError("salud", err);
  } finally {
    clearTimeout(timer);
  }
  return NextResponse.json({ status: ok ? "ok" : "error" }, { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } });
}

export const GET = apiRoute(handleGet);
