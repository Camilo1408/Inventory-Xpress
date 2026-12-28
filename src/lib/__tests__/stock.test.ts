import { describe, expect, it } from "vitest";
import { planBottleMovement, planNumericMovement, type MovementInput, type StockProduct } from "@/lib/stock";

const flour: StockProduct = { currentStock: 10, bottleLevel: null, reserveBottles: null };
const rum: StockProduct = { currentStock: 4, bottleLevel: "half", reserveBottles: 3 };
const none: StockProduct = { currentStock: 0, bottleLevel: null, reserveBottles: null };

/** Mensaje y código del rechazo. */
function rejection(fn: () => unknown) {
  try { fn(); } catch (err) { return { status: (err as { status: number }).status, message: (err as Error).message }; }
  return null;
}

describe("planNumericMovement", () => {
  it.each<[MovementInput, number, number]>([
    [{ type: "ENTRY", quantity: 5 }, 5, 15],
    [{ type: "ENTRY", quantity: -5 }, 5, 15], // el tipo manda sobre el signo
    [{ type: "EXIT", quantity: 4 }, -4, 6],
    [{ type: "EXIT", quantity: -4 }, -4, 6],
    [{ type: "EXIT", quantity: 10 }, -10, 0],
    [{ type: "ADJUSTMENT", quantity: 2.5 }, 2.5, 12.5],
    [{ type: "ADJUSTMENT", quantity: -10 }, -10, 0],
  ])("%j ⇒ movimiento %d, stock %d", (input, quantity, stock) => {
    expect(planNumericMovement(flour, input)).toEqual({ movement: { type: input.type, quantity, notes: null }, product: { currentStock: stock } });
  });

  it.each<[MovementInput, string]>([
    [{ type: "EXIT", quantity: 10.001 }, "Stock insuficiente"],
    [{ type: "ADJUSTMENT", quantity: -11 }, "Stock insuficiente"],
    [{ type: "ENTRY", quantity: 0 }, "La cantidad no puede ser 0"],
    [{ type: "ENTRY" }, "quantity es requerido"],
    [{ type: "BOTTLE_ADJUST", quantity: 1 }, "BOTTLE_ADJUST solo aplica a licores de cócteles"],
  ])("[NEG] %j se rechaza: %s", (input, message) => {
    expect(rejection(() => planNumericMovement(flour, input))).toEqual({ status: 400, message });
  });

  it("una entrada se admite aunque el stock siga negativo: es la forma de corregirlo", () => {
    expect(planNumericMovement({ ...flour, currentStock: -5 }, { type: "ENTRY", quantity: 2 }).product).toEqual({ currentStock: -3 });
  });

  it("guarda las notas", () => expect(planNumericMovement(flour, { type: "EXIT", quantity: 1, notes: "merma" }).movement.notes).toBe("merma"));
});

describe("planBottleMovement", () => {
  it("entrada: suma a la reserva y conserva la botella abierta", () => {
    expect(planBottleMovement(rum, { type: "ENTRY", quantity: 2 })).toEqual({
      movement: { type: "ENTRY", quantity: 2, notes: null },
      product: { bottleLevel: "half", reserveBottles: 5, currentStock: { increment: 2 } },
    });
  });

  it("entrada sin botella abierta: destapa una llena y lo anota; una nota escrita manda", () => {
    const plan = planBottleMovement(none, { type: "ENTRY", quantity: 3 });
    expect(plan).toEqual({
      movement: { type: "ENTRY", quantity: 3, notes: "Entrada abrió botella (Llena) + 2 en reserva" },
      product: { bottleLevel: "full", reserveBottles: 2, currentStock: { increment: 3 } },
    });
    expect(planBottleMovement(none, { type: "ENTRY", quantity: 3, notes: "  compra " }).movement.notes).toBe("compra");
  });

  it("salida: descuenta de la reserva, hasta agotarla", () => {
    expect(planBottleMovement(rum, { type: "EXIT", quantity: 3, notes: "barra" })).toEqual({
      movement: { type: "EXIT", quantity: -3, notes: "barra" },
      product: { reserveBottles: 0, currentStock: { increment: -3 } },
    });
    expect(planBottleMovement(rum, { type: "EXIT", quantity: 1 }).movement.notes).toBeNull();
  });

  it("las botellas son enteras: 1.2 cuenta como 2", () =>
    expect(planBottleMovement(rum, { type: "EXIT", quantity: 1.2 }).movement.quantity).toBe(-2));

  it.each<[MovementInput, string]>([
    [{ type: "EXIT", quantity: 4 }, "Reserva insuficiente (3 disponibles en reserva)"],
    [{ type: "EXIT", quantity: 0 }, "Cantidad debe ser mayor a 0"],
    [{ type: "ENTRY", quantity: -1 }, "Cantidad debe ser mayor a 0"],
    [{ type: "ENTRY" }, "Cantidad debe ser mayor a 0"],
    [{ type: "ADJUSTMENT", quantity: 1 }, "Para licores de cócteles usa 'Ajuste Nivel' para cambiar el estado de la botella."],
  ])("[NEG] %j se rechaza: %s", (input, message) => {
    expect(rejection(() => planBottleMovement(rum, input))).toEqual({ status: 400, message });
  });

  it("ajuste: fija nivel y reserva, y el movimiento es la diferencia", () => {
    expect(planBottleMovement(rum, { type: "BOTTLE_ADJUST", bottleLevel: "quarter", reserveBottles: 1 })).toEqual({
      movement: { type: "ADJUSTMENT", source: "bottle_adjust", quantity: -2, notes: "Ajuste nivel: half → quarter | reserva: 3 → 1" },
      product: { bottleLevel: "quarter", reserveBottles: 1, currentStock: 2 },
    });
  });

  it("ajuste sin nivel ni reserva: queda sin botella abierta y conserva la reserva", () => {
    expect(planBottleMovement(rum, { type: "BOTTLE_ADJUST", bottleLevel: "raro" })).toEqual({
      movement: { type: "ADJUSTMENT", source: "bottle_adjust", quantity: -1, notes: "Ajuste nivel: half → sin botella | reserva: 3 → 3" },
      product: { bottleLevel: null, reserveBottles: 3, currentStock: 3 },
    });
    expect(planBottleMovement(none, { type: "BOTTLE_ADJUST", bottleLevel: "full", reserveBottles: 0, notes: " conteo " }).movement.notes).toBe("conteo");
  });

  it.each([[-2, 0], [2.9, 2]])("ajuste con reserva %d la guarda como %d", (sent, stored) =>
    expect(planBottleMovement(rum, { type: "BOTTLE_ADJUST", bottleLevel: "half", reserveBottles: sent }).product.reserveBottles).toBe(stored));

  it("el nivel inicial desconocido se anota como «sin botella»", () =>
    expect(planBottleMovement(none, { type: "BOTTLE_ADJUST", bottleLevel: "full" }).movement.notes).toBe("Ajuste nivel: sin botella → full | reserva: 0 → 0"));
});
