import { put } from "@vercel/blob";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { MAX_IMAGE_BYTES, detectImageType, readCapped } from "@/lib/image-upload";
import { canCreateProducts, canEditProducts } from "@/lib/permissions";
import { apiRoute } from "@/lib/route-errors";

/** Base del filename sin rutas ni caracteres raros, acotada en longitud. */
function sanitizeFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const noExt = base.replace(/\.[^.]*$/, "");
  const clean = noExt.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 60);
  return clean || "product-image";
}

async function handlePost(req: Request) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "No autorizado" }, { status: 401 });
  // La subida de imagen ocurre en los formularios de crear/editar producto:
  // usa el mismo permiso granular que esos formularios, no el rol crudo.
  if (!canCreateProducts(session.user) && !canEditProducts(session.user)) {
    return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
  }

  // El tipo sale de los bytes del archivo: el `Content-Type` lo elige quien lo envía.
  const bytes = await readCapped(req, MAX_IMAGE_BYTES);
  if (!bytes) return NextResponse.json({ error: "La imagen no puede superar 5MB" }, { status: 413 });
  if (bytes.byteLength === 0) return NextResponse.json({ error: "No se recibió archivo" }, { status: 400 });
  const type = detectImageType(bytes);
  if (!type) {
    return NextResponse.json({ error: "El archivo no es una imagen JPEG, PNG, WebP o GIF" }, { status: 400 });
  }

  const { searchParams } = new URL(req.url);
  const filename = sanitizeFilename(searchParams.get("filename") ?? "product-image");

  // addRandomSuffix evita que una subida sobrescriba el blob de otro producto
  // que casualmente (o a propósito) use el mismo nombre de archivo.
  const blob = await put(`products/${filename}.${type.ext}`, Buffer.from(bytes), {
    access: "public",
    contentType: type.contentType,
    addRandomSuffix: true,
  });
  return NextResponse.json(blob);
}

export const POST = apiRoute(handlePost);
