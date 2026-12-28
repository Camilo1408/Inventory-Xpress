import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { roundQty } from "@/lib/quantity";
import { prisma } from "@/lib/db";
import { canAccessInventory } from "@/lib/permissions";
import { apiRoute } from "@/lib/route-errors";

async function handleGet(req: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canAccessInventory(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const { searchParams } = new URL(req.url);
  const categoryId = searchParams.get("categoryId");

  const products = await prisma.product.findMany({
    where: {
      active: true,
      minStock: { gt: 0 }, currentStock: { lte: prisma.product.fields.minStock },
      ...(categoryId && { categoryId }),
    },
    include: { category: { select: { name: true } } },
  });

  const alerts = products.map((p) => ({
      product: { id: p.id, name: p.name, unit: p.unit },
      currentStock: p.currentStock,
      minStock: p.minStock,
      deficit: roundQty(p.minStock - p.currentStock),
      category: p.category,
    }));

  return NextResponse.json({ alerts, total: alerts.length });
}

export const GET = apiRoute(handleGet);
