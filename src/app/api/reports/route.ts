import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { roundQty } from "@/lib/quantity";
import { prisma } from "@/lib/db";
import { canViewReports } from "@/lib/permissions";
import { businessToday, businessDayStart } from "@/lib/dates";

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

export async function GET(req: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canViewReports(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const { searchParams } = new URL(req.url);
  const period = (searchParams.get("period") ?? "month") as Period;

  const dateFrom = getPeriodDateFrom(period);

  // Productos + movimientos del período en paralelo (son independientes).
  const [products, movements] = await Promise.all([
    // Todos los productos con categoría y categoría padre
    prisma.product.findMany({
      include: {
        category: {
          include: { parent: { select: { id: true, name: true } } },
        },
      },
      orderBy: [{ active: "desc" }, { name: "asc" }],
    }),
    // Movimientos del período (todos los productos)
    prisma.stockMovement.findMany({
      where: dateFrom ? { createdAt: { gte: dateFrom } } : {},
      select: { productId: true, type: true, quantity: true },
    }),
  ]);

  // Acumular por producto:
  // - entries: suma de cantidades positivas (ENTRY y ajustes positivos)
  // - exits: suma de cantidades absolutas negativas (EXIT y ajustes negativos)
  // - netDelta: suma algebraica de todos los deltas (como se almacena en DB)
  const byProduct = new Map<string, { entries: number; exits: number; netDelta: number }>();

  for (const mv of movements) {
    const agg = byProduct.get(mv.productId) ?? { entries: 0, exits: 0, netDelta: 0 };
    agg.netDelta += mv.quantity;

    if (mv.type === "ENTRY") {
      agg.entries += mv.quantity; // siempre positivo
    } else if (mv.type === "EXIT") {
      agg.exits += Math.abs(mv.quantity); // en DB es negativo, mostramos positivo
    } else if (mv.type === "ADJUSTMENT") {
      if (mv.quantity > 0) agg.entries += mv.quantity;
      else agg.exits += Math.abs(mv.quantity);
    }

    byProduct.set(mv.productId, agg);
  }

  // Construir filas del reporte
  // stock_inicial = currentStock - netDelta
  // (ya que currentStock = stock_inicial + netDelta_del_período)
  const rows = products.map((p) => {
    const agg = byProduct.get(p.id) ?? { entries: 0, exits: 0, netDelta: 0 };
    const stockInitial = roundQty(p.currentStock - agg.netDelta);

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
