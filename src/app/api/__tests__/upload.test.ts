// Subida de imágenes: manda el contenido real del archivo, y el tamaño se corta al leer.

import { testUser } from "@/test/db"; // primero
import { beforeEach, describe, expect, it, vi } from "vitest";

let session: ReturnType<typeof testUser> | null;
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => session) }));
const put = vi.fn<(path: string, body: unknown, opts: unknown) => Promise<{ url: string }>>(
  async (path) => ({ url: `https://blob.test/${path}` }),
);
vi.mock("@vercel/blob", () => ({ put: (...args: Parameters<typeof put>) => put(...args) }));

import { MAX_IMAGE_BYTES } from "@/lib/image-upload";
import { POST } from "../upload/route";

const bytes = (...b: (number | string)[]) => Buffer.concat(b.map((x) => (typeof x === "string" ? Buffer.from(x, "latin1") : Buffer.from([x]))));
const PNG = bytes(0x89, "PNG\r\n", 0x1a, "\n", "resto");
const upload = (body: BodyInit | null, contentType: string, name = "foto.png", extra: Record<string, string> = {}) =>
  POST(new Request(`http://localhost/api/upload?filename=${encodeURIComponent(name)}`, {
    method: "POST", body, headers: { "content-type": contentType, ...extra }, duplex: "half",
  } as RequestInit));

beforeEach(() => {
  put.mockClear();
  session = testUser(["inventory:products:edit"]);
});

describe("POST /api/upload", () => {
  it.each([
    ["png", PNG, "image/png"],
    ["jpg", bytes(0xff, 0xd8, 0xff, 0xe0, "x"), "image/jpeg"],
    ["gif", bytes("GIF89a", "x"), "image/gif"],
    ["webp", bytes("RIFF", 1, 2, 3, 4, "WEBP", "x"), "image/webp"],
  ])("acepta %s y guarda el tipo real, no el declarado", async (ext, body, real) => {
    expect((await upload(new Uint8Array(body), "text/html", "../../raro ñ.html")).status).toBe(200);
    expect(put).toHaveBeenCalledWith(`products/raro__.${ext}`, expect.anything(), { access: "public", contentType: real, addRandomSuffix: true });
  });

  it.each([
    ["HTML", "<!doctype html><script>alert(1)</script>"],
    ["SVG", '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'],
    ["RIFF que no es WebP", "RIFF1234WAVE"],
    ["firma incompleta", "GIF8"],
  ])("[NEG] %s declarado como image/png ⇒ 400 y no se guarda", async (_, body) => {
    expect((await upload(body, "image/png")).status).toBe(400);
    expect(put).not.toHaveBeenCalled();
  });

  it("[NEG] un cuerpo enorme se corta al pasar el límite, sin leerlo entero", async () => {
    let sent = 0;
    const chunk = new Uint8Array(1024 * 1024);
    chunk.set(PNG);
    const body = new ReadableStream<Uint8Array>({
      pull(c) { if (++sent > 200) c.close(); else c.enqueue(chunk); },
    });
    expect((await upload(body, "image/png")).status).toBe(413);
    expect(sent).toBeLessThan(10);
    expect(put).not.toHaveBeenCalled();
  });

  it("[NEG] un Content-Length mayor al límite se rechaza sin leer nada; vacío ⇒ 400", async () => {
    expect((await upload(new Uint8Array(PNG), "image/png", "a.png", { "content-length": String(MAX_IMAGE_BYTES + 1) })).status).toBe(413);
    expect((await upload(null, "image/png")).status).toBe(400);
  });

  it("[NEG] 401 sin sesión y 403 sin permiso de productos", async () => {
    session = testUser(["inventory:stock:count"]);
    expect((await upload(new Uint8Array(PNG), "image/png")).status).toBe(403);
    session = null;
    expect((await upload(new Uint8Array(PNG), "image/png")).status).toBe(401);
  });
});
