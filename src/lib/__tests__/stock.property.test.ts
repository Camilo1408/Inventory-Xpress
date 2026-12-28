// Propiedades de la lógica pura de stock: valen para cualquier secuencia, no solo para los
// ejemplos que se nos ocurrieron.
//
// OJO: desde fast-check 5 `fc.assert` siempre devuelve una promesa. Sin `await` la prueba pasa
// aunque la propiedad falle.

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BOTTLE_LEVELS, bottleStock } from "@/lib/bottle";
import { HttpError } from "@/lib/http-error";
import { roundQty } from "@/lib/quantity";
import { planBottleMovement, planNumericMovement, type MovementInput, type StockProduct } from "@/lib/stock";

const qty = fc.double({ min: -500, max: 500, noNaN: true }).map(roundQty);

/** Aplica el plan como lo haría la base. Un rechazo (HttpError) deja el producto igual. */
function apply(product: StockProduct, plan: () => ReturnType<typeof planNumericMovement>) {
  try {
    const { movement, product: change } = plan();
    const stock = change.currentStock as number | { increment: number };
    return {
      moved: movement.quantity,
      product: {
        currentStock: typeof stock === "number" ? stock : product.currentStock + stock.increment,
        bottleLevel: "bottleLevel" in change ? (change.bottleLevel as string | null) : product.bottleLevel,
        reserveBottles: "reserveBottles" in change ? (change.reserveBottles as number) : product.reserveBottles,
      },
    };
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    return { moved: 0, product };
  }
}

describe("para cualquier secuencia de movimientos", () => {
  it("numéricos: stock = inicial + Σ movimientos, nunca negativo y siempre con 3 decimales", async () => {
    const input = fc.record({ type: fc.constantFrom("ENTRY", "EXIT", "ADJUSTMENT"), quantity: qty });
    await fc.assert(
      fc.property(fc.double({ min: 0, max: 1000, noNaN: true }).map(roundQty), fc.array(input, { maxLength: 60 }), (initial, inputs) => {
        let product: StockProduct = { currentStock: initial, bottleLevel: null, reserveBottles: null };
        let sum = 0;
        for (const i of inputs) {
          const r = apply(product, () => planNumericMovement(product, i));
          sum += r.moved;
          product = r.product;
          expect(product.currentStock).toBeGreaterThanOrEqual(0);
          expect(product.currentStock).toBe(roundQty(product.currentStock));
          expect(product.currentStock).toBe(roundQty(initial + sum));
        }
      }),
      { numRuns: 500 },
    );
  });

  it("licores: stock = reserva + botella abierta = inicial + Σ movimientos, nunca negativo", async () => {
    const level = fc.option(fc.constantFrom(...BOTTLE_LEVELS.map((l) => l.key)), { nil: null });
    const input: fc.Arbitrary<MovementInput> = fc.oneof(
      fc.record({ type: fc.constantFrom("ENTRY", "EXIT", "ADJUSTMENT"), quantity: fc.double({ min: -3, max: 12, noNaN: true }) }),
      fc.record({ type: fc.constant("BOTTLE_ADJUST"), bottleLevel: level, reserveBottles: fc.option(fc.integer({ min: 0, max: 20 }), { nil: undefined }) }),
    );
    await fc.assert(
      fc.property(level, fc.nat(20), fc.array(input, { maxLength: 60 }), (startLevel, reserve, inputs) => {
        const initial = bottleStock(startLevel, reserve);
        let product: StockProduct = { currentStock: initial, bottleLevel: startLevel, reserveBottles: reserve };
        let sum = 0;
        for (const i of inputs) {
          const r = apply(product, () => planBottleMovement(product, i));
          sum += r.moved;
          product = r.product;
          expect(product.reserveBottles).toBeGreaterThanOrEqual(0);
          expect(Number.isInteger(product.currentStock)).toBe(true);
          expect(product.currentStock).toBe(initial + sum);
          expect(product.currentStock).toBe(bottleStock(product.bottleLevel, product.reserveBottles));
        }
      }),
      { numRuns: 500 },
    );
  });
});
