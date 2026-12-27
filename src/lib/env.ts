// Las variables de entorno se validan al arrancar el servidor (mismo criterio que Nómina Xpress).
//
//   - ERROR: sin la variable la aplicación no puede funcionar. El servidor no arranca y el
//     mensaje dice cuál falta.
//   - AVISO: funciona, pero algo opcional falta o es débil. Se registra y el servidor arranca.
//
// Los mensajes nombran la variable, nunca su valor.

/** Variables que usa la app; `.env.example` las documenta todas (lo exige env.test.ts). */
export const ENV_KEYS = [
  "AUTH_MODE",
  "NEXTAUTH_SECRET",
  "AUTH_SECRET",
  "NEXTAUTH_URL",
  "TURSO_DATABASE_URL",
  "TURSO_AUTH_TOKEN",
  "NOMINA_APP_URL",
  "NEXT_PUBLIC_NOMINA_APP_URL",
  "NOMINA_PERMISSION_SYNC_URL",
  "NOMINA_SYNC_SECRET",
  "AUTH_COOKIE_DOMAIN",
  "BLOB_READ_WRITE_TOKEN",
  "CRON_SECRET",
  "APP_TIMEZONE",
  "APP_DAY_START_HOUR",
  "NEXT_PUBLIC_BRAND_NAME",
  "NEXT_PUBLIC_BRAND_LOGO",
  "NEXT_PUBLIC_FEATURE_COCKTAILS",
  "NEXT_PUBLIC_FEATURE_DAILY_INV",
] as const;

type EnvKey = (typeof ENV_KEYS)[number];
type EnvSource = Record<string, string | undefined>;
export type EnvReport = { errors: string[]; warnings: string[] };

const isUrl = (value: string) => {
  try {
    return /^https?:$/.test(new URL(value).protocol);
  } catch {
    return false;
  }
};

const isTimezone = (value: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

/** Revisa el entorno sin efectos: devuelve todo lo que falta de una sola vez. */
export function checkEnv(source: EnvSource, opts: { production: boolean }): EnvReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const get = (key: EnvKey) => source[key]?.trim() || undefined;

  const db = get("TURSO_DATABASE_URL");
  if (!db) errors.push("TURSO_DATABASE_URL falta: es la URL de la base de datos (file:… o libsql://…)");
  else if (!/^(file:|libsql:\/\/|https?:\/\/|wss?:\/\/)/.test(db)) {
    errors.push("TURSO_DATABASE_URL debe empezar por file:, libsql://, https:// o wss://");
  } else if (db.startsWith("libsql://") && !get("TURSO_AUTH_TOKEN")) {
    errors.push("TURSO_AUTH_TOKEN falta: una base libsql:// de Turso exige su token");
  }

  const secret = get("NEXTAUTH_SECRET") ?? get("AUTH_SECRET");
  if (!secret) errors.push("NEXTAUTH_SECRET falta: sin el secreto no se pueden firmar ni leer las sesiones");
  else if (secret.length < 32) warnings.push("NEXTAUTH_SECRET tiene menos de 32 caracteres: genera uno con `openssl rand -base64 32`");

  const mode = get("AUTH_MODE");
  if (mode && mode !== "standalone" && mode !== "integrated") {
    errors.push("AUTH_MODE debe ser standalone o integrated");
  } else if (!mode) {
    warnings.push("AUTH_MODE no está definida: se usa integrated");
  }

  if (!mode || mode === "integrated") {
    const nomina = get("NOMINA_APP_URL");
    // Sin ella, quien llega sin sesión recibe un error 500 y las sesiones no se verifican.
    if (!nomina) errors.push("NOMINA_APP_URL falta: en modo integrated es a donde se envía a iniciar sesión");
    else if (!isUrl(nomina)) errors.push("NOMINA_APP_URL no es una URL http(s) válida");
    if (!get("NEXT_PUBLIC_NOMINA_APP_URL")) warnings.push("NEXT_PUBLIC_NOMINA_APP_URL falta: los enlaces a Nómina no funcionarán");
    if (opts.production && nomina && !/\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(nomina) && !get("AUTH_COOKIE_DOMAIN")) {
      warnings.push("AUTH_COOKIE_DOMAIN falta: el inventario no verá la sesión de Nómina");
    }
  }

  // Una zona inválida hace fallar cada cálculo de jornada.
  const timezone = get("APP_TIMEZONE");
  if (timezone && !isTimezone(timezone)) errors.push("APP_TIMEZONE no es una zona horaria IANA (ejemplo: America/Bogota)");

  const hour = get("APP_DAY_START_HOUR");
  if (hour && !(Number.isInteger(Number(hour)) && Number(hour) >= 0 && Number(hour) <= 12)) {
    warnings.push("APP_DAY_START_HOUR no es un entero de 0 a 12: se usa 6");
  }
  for (const key of ["NEXT_PUBLIC_FEATURE_COCKTAILS", "NEXT_PUBLIC_FEATURE_DAILY_INV"] as const) {
    const value = get(key);
    if (value && value !== "true" && value !== "false") warnings.push(`${key} solo se activa con "true": queda apagada`);
  }
  for (const key of ["NEXTAUTH_URL", "NEXT_PUBLIC_NOMINA_APP_URL", "NOMINA_PERMISSION_SYNC_URL"] as const) {
    const value = get(key);
    if (value && !isUrl(value)) warnings.push(`${key} no es una URL http(s) válida`);
  }
  const domain = get("AUTH_COOKIE_DOMAIN");
  if (domain && !/^\.?[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(domain)) {
    warnings.push("AUTH_COOKIE_DOMAIN no parece un dominio (ejemplo: .midominio.com)");
  }
  if (opts.production && !get("BLOB_READ_WRITE_TOKEN")) {
    warnings.push("BLOB_READ_WRITE_TOKEN falta: no se podrán subir fotos de productos");
  }
  if (opts.production && !get("CRON_SECRET")) {
    warnings.push("CRON_SECRET falta: la purga mensual de la auditoría no se ejecutará");
  }

  return { errors, warnings };
}

/** Valida el entorno al arrancar (src/instrumentation.ts). Con errores, detiene el servidor. */
export function assertEnv(
  source: EnvSource = process.env,
  opts: { production: boolean } = { production: process.env.NODE_ENV === "production" },
): void {
  const { errors, warnings } = checkEnv(source, opts);
  for (const warning of warnings) console.warn(`[env] aviso: ${warning}`);
  if (errors.length > 0) {
    throw new Error(`Configuración de entorno inválida:\n${errors.map((e) => `  - ${e}`).join("\n")}\nRevisa .env.example.`);
  }
}
