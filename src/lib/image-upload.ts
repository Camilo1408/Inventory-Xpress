// Validación de las imágenes que se suben (I-H): por su contenido, no por lo que declara
// quien las envía. El blob es público, así que un HTML con `Content-Type: image/png` quedaría
// alojado como si fuera nuestro.

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // mismo límite que el formulario

export type ImageType = { ext: "jpg" | "png" | "webp" | "gif"; contentType: string };

const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));

const SIGNATURES: { type: ImageType; parts: [offset: number, bytes: number[]][] }[] = [
  { type: { ext: "png", contentType: "image/png" }, parts: [[0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]]] },
  { type: { ext: "jpg", contentType: "image/jpeg" }, parts: [[0, [0xff, 0xd8, 0xff]]] },
  { type: { ext: "gif", contentType: "image/gif" }, parts: [[0, ascii("GIF87a")]] },
  { type: { ext: "gif", contentType: "image/gif" }, parts: [[0, ascii("GIF89a")]] },
  // WebP: contenedor RIFF con la marca "WEBP" en el byte 8.
  { type: { ext: "webp", contentType: "image/webp" }, parts: [[0, ascii("RIFF")], [8, ascii("WEBP")]] },
];

/** Formato real según los primeros bytes, o null si no es uno aceptado (SVG incluido). */
export function detectImageType(bytes: Uint8Array): ImageType | null {
  const match = SIGNATURES.find(({ parts }) =>
    parts.every(([offset, sig]) => sig.every((b, i) => bytes[offset + i] === b)),
  );
  return match?.type ?? null;
}

/**
 * Lee el cuerpo sin guardar nunca más de `max` bytes: corta en cuanto se pasa. Devuelve null
 * si es demasiado grande. `Content-Length` solo sirve para rechazar antes; puede mentir.
 */
export async function readCapped(req: Request, max: number): Promise<Uint8Array | null> {
  if (Number(req.headers.get("content-length")) > max) {
    await req.body?.cancel();
    return null;
  }
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
