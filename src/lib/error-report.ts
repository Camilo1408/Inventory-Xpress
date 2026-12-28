import { randomUUID } from "node:crypto";

// Errores inesperados del servidor. La persona ve un código corto; el log guarda ese código con
// lo necesario para investigar y sin datos: los mensajes de Prisma y de la base incluyen los
// valores enviados (nombres, notas, cantidades), así que nunca se escriben.

const DATA_CARRIERS = /prisma|libsql|sqlite|syntaxerror|zod/i;

/** Quita credenciales, tokens, correos y textos entre comillas de un mensaje. */
export function redact(message: string): string {
  return message
    .split("\n")[0]
    .replace(/(\w+:\/\/)\S+/g, "$1***")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "***")
    .replace(/(["'`]).*?\1/g, "$1***$1")
    .replace(/[\w-]{20,}(\.[\w-]+)*/g, "***")
    .slice(0, 200);
}

/** Lo que se puede guardar de un error: tipo, código, mensaje limpio y dónde ocurrió. */
export function describeError(err: unknown) {
  if (!(err instanceof Error)) return { type: typeof err };
  const code = (err as { code?: unknown }).code;
  const type = err.name === "Error" ? err.constructor.name : err.name;
  const inner = err.cause instanceof Error ? err.cause.name : "";
  return {
    type,
    ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
    ...(DATA_CARRIERS.test(`${type} ${inner}`) ? {} : { message: redact(err.message) }),
    // Solo las líneas "at …": el mensaje se repite al principio de `stack`.
    stack: (err.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l)).slice(0, 6).map((l) => l.trim()),
  };
}

/** Escribe el error en el log con su código y devuelve el código. */
export function reportError(where: string, err: unknown, id: string = newErrorId()): string {
  console.error(JSON.stringify({ level: "error", errorId: id, where, ...describeError(err) }));
  return id;
}

export const newErrorId = () => randomUUID().slice(0, 8).toUpperCase();
