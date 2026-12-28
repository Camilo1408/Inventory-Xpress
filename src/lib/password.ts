// Contraseñas del modo standalone.

import { createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";

export const PASSWORD_MIN_LENGTH = 10;
const BCRYPT_COST = 12;
// bcrypt solo mira los primeros 72 bytes: lo que pase de ahí no protege, así que se rechaza.
const BCRYPT_MAX_BYTES = 72;

/** Motivo por el que una clave NUEVA no sirve, o null. Las existentes siguen valiendo. */
export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return `La contraseña debe tener mínimo ${PASSWORD_MIN_LENGTH} caracteres`;
  }
  if (Buffer.byteLength(password, "utf8") > BCRYPT_MAX_BYTES) return "La contraseña es demasiado larga";
  return null;
}

/** Para los cuerpos de la API: cualquier texto; la regla se aplica con `passwordProblem`. */
export const passwordField = z.string().nullish();

export const hashPassword = (password: string) => bcrypt.hash(password, BCRYPT_COST);

/**
 * Huella de la clave guardada que viaja en la sesión: al cambiar la clave deja de coincidir
 * y las sesiones abiertas con la anterior pierden el acceso. No permite recuperar el hash.
 */
export function passwordFingerprint(passwordHash: string): string {
  return createHash("sha256").update(passwordHash).digest("base64url").slice(0, 22);
}
