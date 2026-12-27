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
