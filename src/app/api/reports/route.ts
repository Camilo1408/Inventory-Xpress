import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { roundQty } from "@/lib/quantity";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { canViewReports } from "@/lib/permissions";
import { businessToday, businessDayStart } from "@/lib/dates";
import { apiRoute } from "@/lib/route-errors";

type Period = "week" | "fortnight" | "month" | "all";

// Los límites del período se calculan sobre el día operativo en la ZONA DEL
// NEGOCIO (dates.ts), no sobre el reloj UTC del servidor: con `new Date()` a
// secas la semana/quincena/mes empezaban ~5h antes (medianoche UTC) y los
// movimientos cerca de medianoche caían en el período equivocado.
function getPeriodDateFrom(period: Period): Date | null {
  const today = businessToday(); // "YYYY-MM-DD" en la zona del negocio
  const [y, m, d] = today.split("-").map(Number);

  if (period === "week") {
    // Lunes de la semana operativa actual.
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Dom ... 6=Sáb
    const daysFromMonday = dow === 0 ? 6 : dow - 1;
    const monday = new Date(Date.UTC(y, m - 1, d - daysFromMonday));
    return businessDayStart(monday.toISOString().slice(0, 10));
  }

  if (period === "fortnight") {
    // Primera quincena: 1–15 → inicia día 1; segunda: 16–fin → inicia día 16.
    const startDay = d <= 15 ? 1 : 16;
    return businessDayStart(`${today.slice(0, 8)}${String(startDay).padStart(2, "0")}`);
  }

  if (period === "month") {
    return businessDayStart(`${today.slice(0, 8)}01`);
  }

  return null; // "all" — sin límite de fecha
}

async function handleGet(req: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canViewReports(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const { searchParams } = new URL(req.url);
  const period = (searchParams.get("period") ?? "month") as Period;

  const dateFrom = getPeriodDateFrom(period);

  // Las sumas las hace la base: traer los movimientos para sumarlos aquí tardaba 3,4 s con
  // 500 000. Entradas y salidas incluyen los ajustes según su signo; `net` suma todo.
  const [products, sums] = await Promise.all([
    prisma.product.findMany({
      select: {
        id: true, name: true, unit: true, currentStock: true, active: true,
        category: { select: { name: true, parent: { select: { name: true } } } },
      },
      orderBy: [{ active: "desc" }, { name: "asc" }],
    }),
    prisma.$queryRaw<{ productId: string; entries: number; exits: number; net: number }[]>`
      SELECT "productId",
        SUM(CASE WHEN "type" = 'ENTRY' OR ("type" = 'ADJUSTMENT' AND "quantity" > 0) THEN "quantity" ELSE 0.0 END) AS "entries",
        SUM(CASE WHEN "type" = 'EXIT' OR ("type" = 'ADJUSTMENT' AND "quantity" < 0) THEN ABS("quantity") ELSE 0.0 END) AS "exits",
        SUM("quantity") AS "net"
      FROM "StockMovement"
      ${dateFrom ? Prisma.sql`WHERE "createdAt" >= ${dateFrom}` : Prisma.empty}
      GROUP BY "productId"`,
  ]);
  const byProduct = new Map(sums.map((s) => [s.productId, s]));

  // Construir filas del reporte
  // stock_inicial = currentStock - netDelta
  // (ya que currentStock = stock_inicial + netDelta_del_período)
  const rows = products.map((p) => {
    const agg = byProduct.get(p.id) ?? { entries: 0, exits: 0, net: 0 };
    const stockInitial = roundQty(p.currentStock - agg.net);

    let category = "";
    let subcategory = "";
    if (p.category) {
      if (p.category.parent) {
        category = p.category.parent.name;
        subcategory = p.category.name;
      } else {
        category = p.category.name;
      }
    }

    return {
      id: p.id,
      name: p.name,
      unit: p.unit,
      category,
      subcategory,
      stockInitial,
      entries: roundQty(agg.entries),
      exits: roundQty(agg.exits),
      currentStock: p.currentStock,
      active: p.active,
    };
  });

  return NextResponse.json({ rows, period });
}

export const GET = apiRoute(handleGet);
