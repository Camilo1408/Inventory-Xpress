import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { describeError, redact } from "@/lib/error-report";
import { HttpError } from "@/lib/http-error";
import { apiRoute } from "@/lib/route-errors";
import { onRequestError } from "@/instrumentation";

let log: MockInstance;
beforeEach(() => { log = vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
const logged = () => log.mock.calls.flat().map(String).join("\n");

describe("apiRoute", () => {
  const req = new Request("http://localhost/api/products?buscar=dato-privado", { method: "POST" });

  it("un error inesperado responde 500 con un código que también queda en el log", async () => {
    const res = await apiRoute((r: Request) => Promise.reject<Response>(new Error(r.method && "algo falló")))(req);
    const body = (await res.json()) as { error: string; errorId: string };
    expect(res.status).toBe(500);
    expect(body.errorId).toMatch(/^[0-9A-F]{8}$/);
    expect(body.error).toContain(body.errorId);
    expect(body.error).not.toContain("algo falló");
    expect(JSON.parse(logged())).toMatchObject({ errorId: body.errorId, where: "POST /api/products", message: "algo falló" });
    expect(logged()).not.toContain("dato-privado");
  });

  it("[NEG] un error de la base no escribe en el log los valores enviados", async () => {
    const err = new Prisma.PrismaClientKnownRequestError('Invalid create: notes: "secreto del cliente"', { code: "P2003", clientVersion: "7" });
    await apiRoute(async () => { throw err; })();
    expect(logged()).toContain("P2003");
    expect(logged()).not.toContain("secreto del cliente");
  });

  it("los HttpError conservan su respuesta y no se registran; una redirección sigue su camino", async () => {
    expect((await apiRoute(async () => { throw new HttpError(409, "ocupado"); })()).status).toBe(409);
    expect(log).not.toHaveBeenCalled();
    const redirect = Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
    await expect(apiRoute(async () => { throw redirect; })()).rejects.toBe(redirect);
  });
});

it.each([
  ["no abre libsql://base-cliente.turso.io?authToken=abc", "abc"],
  [`token ${"eyJhbGciOiJIUzI1NiJ9"}.eyJzdWIiOiIxIn0.firma`, "eyJ"],
  ["falla para persona@example.com", "persona"],
  ['no existe "Harina especial"', "Harina"],
  ["primera línea\nsegunda con datos", "segunda"],
])("[NEG] redact quita los datos de «%s»", (message, secret) => expect(redact(message)).not.toContain(secret));

it("describeError acepta lo que no es un Error", () => expect(describeError("texto privado")).toEqual({ type: "string" }));

it("onRequestError registra el digest que muestra la pantalla", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  await onRequestError(
    Object.assign(new Error("x"), { digest: "123456" }),
    { path: "/productos?q=privado", method: "GET", headers: {} },
    { routerKind: "App Router", routePath: "/productos", routeType: "render", renderSource: "react-server-components", revalidateReason: undefined },
  );
  expect(JSON.parse(logged())).toMatchObject({ errorId: "123456", where: "GET /productos" });
  expect(logged()).not.toContain("privado");
});
