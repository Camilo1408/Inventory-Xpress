// Límite de intentos de inicio de sesión. Lógica pura con un almacén en memoria.

import { describe, expect, it } from "vitest";
import {
  THROTTLE, applyFailure, beginAttempt, clearThrottle, lockDurationMs, lockRemainingMs, throttleKeys,
  type ThrottleRecord, type ThrottleStore,
} from "@/lib/login-throttle";

const MIN = 60_000;
const T0 = new Date("2026-12-27T12:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

function memoryStore(): ThrottleStore & { rows: Map<string, ThrottleRecord> } {
  const rows = new Map<string, ThrottleRecord>();
  return {
    rows,
    async exclusive(staleBefore, fn) {
      for (const [k, r] of rows) if (r.lastFailureAt < staleBefore) rows.delete(k);
      return fn({
        get: async (key) => rows.get(key) ?? null,
        set: async (key, rec) => void rows.set(key, { ...rec }),
      });
    },
    async remove(keys) { for (const k of keys) rows.delete(k); },
  };
}

function failTimes(n: number, limit: number, start: ThrottleRecord | null = null, now = T0) {
  let rec = start;
  for (let i = 0; i < n; i++) rec = applyFailure(rec, now, limit);
  return rec!;
}

describe("applyFailure", () => {
  it("bloquea justo al llegar al límite, no antes", () => {
    const four = failTimes(4, 5);
    expect(lockRemainingMs(four, T0)).toBe(0);
    expect(lockRemainingMs(applyFailure(four, T0, 5), T0)).toBe(15 * MIN);
  });

  it("el bloqueo se levanta solo al vencer", () => {
    const locked = failTimes(5, 5);
    expect(lockRemainingMs(locked, at(15 * MIN - 1))).toBe(1);
    expect(lockRemainingMs(locked, at(15 * MIN))).toBe(0);
  });

  it("es progresivo: 15, 30 y 60 min como tope", () => {
    expect([1, 2, 3, 9].map(lockDurationMs)).toEqual([15 * MIN, 30 * MIN, 60 * MIN, 60 * MIN]);
    const second = failTimes(5, 5, failTimes(5, 5), at(16 * MIN));
    expect(lockRemainingMs(second, at(16 * MIN))).toBe(30 * MIN);
  });

  it("los fallos fuera de la ventana no se acumulan y a las 24 h se olvida el historial", () => {
    expect(applyFailure(failTimes(4, 5), at(15 * MIN), 5).failures).toBe(1);
    expect(failTimes(5, 5, failTimes(5, 5), at(THROTTLE.staleMs)).lockCount).toBe(1);
  });
});

describe("beginAttempt", () => {
  it("5 intentos desde una IP bloquean esa IP y no las demás", async () => {
    const store = memoryStore();
    const keys = throttleKeys("admin", "1.1.1.1");
    for (let i = 0; i < 4; i++) expect(await beginAttempt(store, keys, T0)).toEqual({ allowed: true, lockMs: 0 });
    expect(await beginAttempt(store, keys, T0)).toEqual({ allowed: true, lockMs: 15 * MIN });
    expect(await beginAttempt(store, keys, T0)).toEqual({ allowed: false });
    expect(await beginAttempt(store, throttleKeys("admin", "2.2.2.2"), T0)).toMatchObject({ allowed: true });
  });

  it("20 intentos desde IPs distintas bloquean al usuario en todas", async () => {
    const store = memoryStore();
    for (let i = 0; i < 20; i++) await beginAttempt(store, throttleKeys("admin", `10.0.0.${i}`), T0);
    expect(await beginAttempt(store, throttleKeys("admin", "9.9.9.9"), T0)).toEqual({ allowed: false });
  });

  it("un intento rechazado por bloqueo no lo alarga", async () => {
    const store = memoryStore();
    const keys = throttleKeys("admin", "1.1.1.1");
    for (let i = 0; i < 5; i++) await beginAttempt(store, keys, T0);
    for (let i = 0; i < 50; i++) await beginAttempt(store, keys, at(MIN));
    expect(await beginAttempt(store, keys, at(15 * MIN))).toMatchObject({ allowed: true });
  });

  it("clearThrottle borra los contadores del usuario", async () => {
    const store = memoryStore();
    const keys = throttleKeys("admin", "1.1.1.1");
    await beginAttempt(store, keys, T0);
    await clearThrottle(store, keys);
    expect(store.rows.size).toBe(0);
  });

  it("la clave no distingue mayúsculas y recorta usuarios muy largos", () => {
    expect(throttleKeys("  Admin ", "1.2.3.4")).toEqual({ userIp: "u:admin|ip:1.2.3.4", user: "u:admin" });
    expect(throttleKeys("x".repeat(500), null).user).toHaveLength(102);
  });
});
