import "@/test/db"; // primero
import { afterAll, afterEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { prisma } from "@/lib/db";
import { GET } from "../health/route";

let log: MockInstance;
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
afterAll(() => prisma.$disconnect());
const mute = () => { log = vi.spyOn(console, "error").mockImplementation(() => {}); };

describe("GET /api/health", () => {
  it("200 si la base responde, sin guardarse en caché", async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("[NEG] 503 si la base falla, sin decir por qué", async () => {
    mute();
    vi.spyOn(prisma, "$queryRaw").mockRejectedValueOnce(new Error("libsql://cliente.turso.io rechazó el token") as never);
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "error" });
    expect(log).toHaveBeenCalledOnce();
    expect(String(log.mock.calls[0])).not.toContain("cliente.turso.io");
  });

  it("[NEG] 503 si la base no responde en 5 s", async () => {
    mute();
    vi.useFakeTimers();
    vi.spyOn(prisma, "$queryRaw").mockReturnValueOnce(new Promise(() => {}) as never);
    const res = GET();
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await res).status).toBe(503);
  });
});
