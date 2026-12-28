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

/**
 * ¿La base rechazó un valor repetido en un campo único? La SQLite local da P2002. Turso no manda
 * el código numérico de SQLite y Prisma responde el genérico P2039: ahí solo lo dice el mensaje.
 */
export function isUniqueViolation(err: unknown): boolean {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  return code === "P2002" || (code === "P2039" && /UNIQUE constraint failed/i.test(String(message)));
}
