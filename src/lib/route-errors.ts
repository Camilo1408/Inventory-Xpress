import { unstable_rethrow } from "next/navigation";
import { NextResponse } from "next/server";
import { reportError } from "@/lib/error-report";
import { HttpError } from "@/lib/http-error";

/**
 * Corre el cuerpo de una ruta y convierte los `HttpError` (lanzados para revertir una
 * transacción) en su respuesta. Cualquier otro error sigue su camino.
 */
export async function handleHttpErrors(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HttpError) return err.toResponse();
    throw err;
  }
}

/**
 * Envuelve cada método de la API. Un error inesperado responde 500 en JSON con un código que
 * la persona puede reportar; el mismo código queda en el log, sin datos sensibles.
 */
export function apiRoute<A extends unknown[]>(handler: (...args: A) => Promise<Response>) {
  return async (...args: A): Promise<Response> => {
    try {
      return await handleHttpErrors(() => handler(...args));
    } catch (err) {
      unstable_rethrow(err); // redirecciones y señales internas de Next
      const req = args[0] instanceof Request ? args[0] : undefined;
      const errorId = reportError(req ? `${req.method} ${new URL(req.url).pathname}` : "api", err);
      return NextResponse.json(
        { error: `Ocurrió un error inesperado. Si se repite, reporta el código ${errorId}.`, errorId },
        { status: 500 },
      );
    }
  };
}
