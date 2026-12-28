// Doble envío: un doble toque o un reintento de red no registra dos veces el mismo movimiento.
//
// El navegador genera una clave por envío y la repite si reintenta. El id del movimiento se
// deriva de esa clave, así que la clave primaria que ya tiene la tabla impide el duplicado:
// no hace falta otra tabla ni migrar la base.

import { createHash } from "node:crypto";
import { z } from "zod";

export const idempotencyKeyField = z
  .string()
  .regex(/^[A-Za-z0-9-]{16,64}$/, "Clave de envío inválida")
  .optional();

/** Id del movimiento de este envío. Incluye al usuario: dos personas nunca comparten clave. */
export function movementIdFor(userId: string, key: string): string {
  return `idem_${createHash("sha256").update(JSON.stringify([userId, key])).digest("hex").slice(0, 32)}`;
}
