import { NextResponse } from "next/server";

/**
 * Error con respuesta HTTP propia. Se lanza dentro de una transacción para revertirla y
 * responder con el código y el mensaje correctos.
 */
export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "HttpError";
  }
  toResponse() {
    return NextResponse.json({ error: this.message, ...this.extra }, { status: this.status });
  }
}

/** ¿Es el error de Prisma con este código? (P2002 = único repetido, P2025 = no existe). */
export function isPrismaError(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === code;
}
