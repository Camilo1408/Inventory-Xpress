import { describe, expect, it } from "vitest";
import { negativeAfterCount, roundQty, sumQty } from "@/lib/quantity";
import { formatStock } from "@/lib/utils";

describe("roundQty", () => {
  it.each([
    [0.1 + 0.2, 0.3], [1 - 0.9 - 0.1, 0], [1 / 3, 0.333], [2 / 3, 0.667], [1.0005, 1.001], [-1.0005, -1.001],
    [0.0004, 0], [7.5, 7.5], [123456.789, 123456.789], [-0.0001, 0],
  ])("%d ⇒ %d", (n, expected) => expect(roundQty(n)).toBe(expected));

  it("nunca devuelve −0 y es idempotente", () => {
    expect(Object.is(roundQty(-0.0001), 0)).toBe(true);
    for (let i = -5000; i <= 5000; i += 7) expect(roundQty(roundQty(i / 997))).toBe(roundQty(i / 997));
  });
  it("sumQty suma sin arrastrar error", () => expect(sumQty(Array(10).fill(0.1))).toBe(1));
});

describe("formatStock", () => {
  it.each([[3, "3 kg"], [1.5, "1.50 kg"], [0.005, "0.005 kg"], [1.234, "1.234 kg"], [0.30000000000000004, "0.30 kg"], [2.9999999999, "3 kg"]])(
    "%d ⇒ %s", (n, text) => expect(formatStock(n, "kg")).toBe(text));
});

describe("negativeAfterCount: aviso al contar menos de lo que ya salió", () => {
  it("[LIM] avisa solo por debajo de cero y dice con cuánto queda", () => {
    // Empezó con 10, hoy salieron 6 (stock 4).
    expect(negativeAfterCount(5, 10, 4)).toBe(-1);
    expect(negativeAfterCount(6, 10, 4)).toBeNull(); // queda justo en 0
    expect(negativeAfterCount(10, 10, 4)).toBeNull();
  });
  it("los decimales no dan un falso aviso", () => {
    expect(negativeAfterCount(0.3, 0.1 + 0.2, 0)).toBeNull();
  });
});
