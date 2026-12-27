import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { planBottleClose, planNumericClose } from "@/lib/daily-close";
import { roundQty } from "@/lib/quantity";

const count = { initial: 10, entries: 5, exits: 3, final: 12, entry: null, exit: null }; // se esperan 12
const stock = { currentStock: 12, previousClose: 0, laterNet: 0 };

describe("planNumericClose", () => {
  it.each([
    ["cuadra", {}, {}, { entry: 0, exit: 0, residual: 0, newStock: 12 }],
    ["sobra ⇒ entrada", { final: 14 }, {}, { entry: 2, exit: 0, residual: 0, newStock: 14 }],
    ["falta ⇒ salida", { final: 9 }, {}, { entry: 0, exit: 3, residual: 0, newStock: 9 }],
    ["entrada escrita y falta ⇒ la salida lo absorbe", { entry: 4 }, {}, { entry: 4, exit: 4, residual: 0, newStock: 12 }],
    ["salida escrita y sobra ⇒ la entrada lo absorbe", { exit: 1, final: 14 }, {}, { entry: 3, exit: 1, residual: 0, newStock: 14 }],
    ["entrada escrita y aún sobra ⇒ residual", { entry: 1, final: 15 }, {}, { entry: 1, exit: 0, residual: 2, newStock: 15 }],
    ["salida escrita y aún falta ⇒ residual", { exit: 1, final: 9 }, {}, { entry: 0, exit: 1, residual: -2, newStock: 9 }],
    ["los dos en cero ⇒ todo residual", { entry: 0, exit: 0, final: 9 }, {}, { entry: 0, exit: 0, residual: -3, newStock: 9 }],
    ["recerrar reemplaza el cierre anterior", { final: 9 }, { currentStock: 14, previousClose: 2 }, { entry: 0, exit: 3, residual: 0, newStock: 9 }],
    ["cierre tardío conserva lo posterior", { final: 9 }, { currentStock: 19, laterNet: 7 }, { entry: 0, exit: 3, residual: 0, newStock: 16 }],
    ["decimales sin residuo", { initial: 0.3, entries: 0, exits: 0.2, final: 0.1 }, { currentStock: 0.1 }, { entry: 0, exit: 0, residual: 0, newStock: 0.1 }],
  ])("%s", (_, c, s, expected) => expect(planNumericClose({ ...count, ...c }, { ...stock, ...s })).toEqual(expected));

  it("para cualquier cierre: lo no registrado es ≥ 0 y stock + cambio del cierre = conteo + posterior", async () => {
    const pos = fc.double({ min: 0, max: 500, noNaN: true }).map(roundQty);
    const any = fc.double({ min: -500, max: 500, noNaN: true }).map(roundQty);
    await fc.assert(
      fc.property(
        fc.record({ initial: pos, entries: pos, exits: pos, final: pos, entry: fc.option(pos), exit: fc.option(pos) }),
        fc.record({ currentStock: any, previousClose: any, laterNet: any }),
        (c, s) => {
          const p = planNumericClose(c, s);
          expect(Math.min(p.entry, p.exit)).toBeGreaterThanOrEqual(0);
          expect(roundQty(s.currentStock - s.previousClose + p.entry - p.exit + p.residual)).toBe(p.newStock);
          expect(p.newStock).toBe(roundQty(c.final + s.laterNet));
        },
      ),
      { numRuns: 1000 },
    );
  });
});

describe("planBottleClose", () => {
  it.each([
    [{ level: "half", reserve: 2 }, { currentStock: 5, previousClose: 0, laterNet: 0 }, { quantity: -2, reserve: 2, newStock: 3 }],
    [{ level: null, reserve: 2 }, { currentStock: 2, previousClose: 0, laterNet: 0 }, { quantity: 0, reserve: 2, newStock: 2 }],
    [{ level: "full", reserve: 1 }, { currentStock: 3, previousClose: -2, laterNet: 0 }, { quantity: -3, reserve: 1, newStock: 2 }],
    [{ level: "full", reserve: 3 }, { currentStock: 6, previousClose: 0, laterNet: -1 }, { quantity: -3, reserve: 2, newStock: 3 }],
  ])("%j con %j", (c, s, expected) => expect(planBottleClose(c, s)).toEqual(expected));
});
