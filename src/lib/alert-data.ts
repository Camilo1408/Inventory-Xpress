import { cache } from "react";
import { prisma } from "./db";

/**
 * Productos numéricos en alerta: activos, con mínimo definido y stock en el mínimo o por debajo,
 * con el nombre de su categoría, ordenados por nombre.
 *
 * `cache()` de React: el layout (contador) y el panel comparten una sola consulta por petición.
 */
export const getNumericAlertProducts = cache(async () => {
  return prisma.product.findMany({
    where: { active: true, minStock: { gt: 0 }, currentStock: { lte: prisma.product.fields.minStock } },
    select: {
      id: true,
      name: true,
      unit: true,
      currentStock: true,
      minStock: true,
      category: { select: { name: true } },
    },
    orderBy: { name: "asc" },
  });
});
