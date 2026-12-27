import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { canDoStockCount, canAdjustStock, canAccessInventory } from "@/lib/permissions";
import { isBottleTrackedSlug } from "@/lib/bottle";
import { HttpError } from "@/lib/http-error";
import { handleHttpErrors } from "@/lib/route-errors";
import { planBottleMovement, planNumericMovement } from "@/lib/stock";
import { lockRow, writeTx } from "@/lib/write-tx";
import { z } from "zod";
import { parseBody, quantityField } from "@/lib/api-body";

// z.number() rechaza NaN e Infinity (p. ej. 1e400): antes lo cuidaba un guarda manual.
const createMovementSchema = z.object({
  productId: z.string().nullish(),
  type: z.string().nullish(),
  quantity: quantityField("Cantidad inválida").optional(),
  notes: z.string().nullish(),
  // Solo para BOTTLE_ADJUST (licores de cócteles)
  bottleLevel: z.string().nullish(),
  reserveBottles: z.number({ error: "Reserva inválida" }).optional(),
});

export async function GET(req: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canAccessInventory(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const { searchParams } = new URL(req.url);
  const productId = searchParams.get("productId");
  const type = searchParams.get("type");
  const dateFrom = searchParams.get("dateFrom");
  const dateTo = searchParams.get("dateTo");
  // Saneo: "page" viene del query string; un valor no numérico o negativo
  // produciría un `skip` inválido y rompería la consulta. El techo evita que
  // un finito enorme (ej. 1e99) desborde el `skip` de Prisma.
  const MAX_PAGE = 1_000_000;
  const rawPage = Number(searchParams.get("page") ?? "1");
  const page = Number.isFinite(rawPage) ? Math.min(MAX_PAGE, Math.max(1, Math.floor(rawPage))) : 1;
  const limit = 20;

  const movements = await prisma.stockMovement.findMany({
    where: {
      ...(productId && { productId }),
      ...(type && { type }),
      ...((dateFrom || dateTo) ? {
        createdAt: {
          ...(dateFrom && { gte: new Date(dateFrom) }),
          ...(dateTo && { lte: new Date(dateTo + "T23:59:59") }),
        },
      } : {}),
    },
    include: { product: { select: { name: true, unit: true } } },
    orderBy: { createdAt: "desc" },
    skip: (page - 1) * limit,
    take: limit,
  });

  const total = await prisma.stockMovement.count({
    where: {
      ...(productId && { productId }),
      ...(type && { type }),
    },
  });

  return NextResponse.json({ movements, total, page, limit });
}

export async function POST(req: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  if (!canDoStockCount(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  const parsed = await parseBody(req, createMovementSchema);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  if (!body.productId || !body.type) {
    return NextResponse.json({ error: "productId y type son requeridos" }, { status: 400 });
  }

  const VALID_TYPES = ["ENTRY", "EXIT", "ADJUSTMENT", "BOTTLE_ADJUST"];
  if (!VALID_TYPES.includes(body.type)) {
    return NextResponse.json({ error: "Tipo de movimiento inválido" }, { status: 400 });
  }

  // No confiar en el cliente: `quantity` debe ser un número finito. Sin esto,
  // un JSON con "abc" o 1e400 (→ NaN/Infinity) pasa los guardas `<= 0` (NaN
  // compara false) y corrompe currentStock/reserveBottles en la DB.
  if (body.quantity !== undefined && (typeof body.quantity !== "number" || !Number.isFinite(body.quantity))) {
    return NextResponse.json({ error: "Cantidad inválida" }, { status: 400 });
  }
  if (
    body.reserveBottles !== undefined &&
    (typeof body.reserveBottles !== "number" || !Number.isFinite(body.reserveBottles))
  ) {
    return NextResponse.json({ error: "Reserva inválida" }, { status: 400 });
  }

  if ((body.type === "ADJUSTMENT" || body.type === "BOTTLE_ADJUST") && !canAdjustStock(session.user)) {
    return NextResponse.json({ error: "Sin permiso para ajustes" }, { status: 403 });
  }

  const input = { ...body, productId: body.productId, type: body.type };
  const userId = session.user.id;
  const userName = session.user.name ?? session.user.username;

  return handleHttpErrors(async () => {
    const result = await writeTx(async (tx) => {
      // El turno primero: el stock se lee y se valida ya sin nadie más escribiendo.
      await lockRow(tx, "Product", input.productId);
      const product = await tx.product.findUnique({
        where: { id: input.productId },
        include: { category: { select: { slug: true } } },
      });
      if (!product || !product.active) throw new HttpError(404, "Producto no encontrado o inactivo");

      const isBottle = isBottleTrackedSlug(product.category?.slug);
      const plan = isBottle ? planBottleMovement(product, input) : planNumericMovement(product, input);

      const movement = await tx.stockMovement.create({
        data: { ...plan.movement, productId: product.id, userId, userName },
      });
      const updated = await tx.product.update({ where: { id: product.id }, data: plan.product });
      return { movement, product: updated };
    });
    return NextResponse.json(result, { status: 201 });
  });
}
