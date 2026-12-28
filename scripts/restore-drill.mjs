/**
 * Simulacro de restauración: prueba que un backup YA DESCIFRADO se puede usar de verdad.
 * Solo trabaja en un archivo temporal de este equipo; no acepta una base remota.
 *
 *   1. Restaura el dump y mide cuánto tarda.
 *   2. Compara filas por tabla con lo que el dump declara, y revisa la integridad del archivo.
 *   3. Muestra hasta qué momento llegan los datos: lo posterior se habría perdido.
 *   4. Corre la conciliación de stock sobre la copia.
 *
 * Uso:
 *   node scripts/restore-drill.mjs <backup.sql>               borra la copia al terminar
 *   node scripts/restore-drill.mjs <backup.sql> --conservar   la deja en restaurada.db
 *
 * Sale con 0 si el backup sirve (aunque la conciliación liste productos) y con 1 si no.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { createClient } from "@libsql/client";
import { restoreLocal } from "./lib/dump.mjs";

const file = process.argv[2];
const keep = process.argv.includes("--conservar");
const fail = (message) => { console.error(`❌  ${message}`); process.exit(1); };
if (!file || file.startsWith("--")) fail("Uso: node scripts/restore-drill.mjs <backup.sql> [--conservar]");
if (!existsSync(file)) fail(`No existe ${file}`);
if (file.endsWith(".gpg")) fail("El archivo sigue cifrado: descífralo primero (docs/BACKUP.md)");

// El trabajo lo hace un proceso hijo: en Windows, quien abrió la copia no puede borrarla, y no
// debe quedar en disco una copia de los datos del cliente.
if (!process.env.SIMULACRO_COPIA) {
  const target = keep ? "restaurada.db" : `.simulacro-${process.pid}.db`;
  if (existsSync(target)) fail(`Ya existe ${target}: muévela o bórrala antes`);
  const child = spawnSync(process.execPath, process.argv.slice(1), { stdio: "inherit", env: { ...process.env, SIMULACRO_COPIA: target } });
  if (!keep || child.status !== 0) {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(target + suffix, { force: true, maxRetries: 5, retryDelay: 200 });
  }
  process.exit(child.status ?? 1);
}
const copy = process.env.SIMULACRO_COPIA;

const sql = readFileSync(file, "utf8");
const expected = [...sql.matchAll(/^-- Tabla: (.+) \((\d+) filas\)\r?$/gm)].map((m) => [m[1], Number(m[2])]);
if (expected.length === 0) fail("El archivo no parece un dump de scripts/db-dump.mjs");

const db = createClient({ url: `file:${copy}` });
const one = async (q) => Object.values((await db.execute(q)).rows[0] ?? {})[0];
const problems = [];
try {
  const started = Date.now();
  console.log("Restaurando la copia…");
  await restoreLocal(db, sql);
  console.log(`Restaurado en ${((Date.now() - started) / 1000).toFixed(1)} s`);

  for (const [table, rows] of expected) {
    const real = Number(await one(`SELECT COUNT(*) FROM "${table}"`));
    console.log(`  ${real === rows ? "✅" : "❌"}  ${table}: ${real}`);
    if (real !== rows) problems.push(`${table}: se esperaban ${rows} filas y hay ${real}`);
  }
  if ((await one("PRAGMA integrity_check")) !== "ok") problems.push("integrity_check encontró daños");

  const last = await one(`SELECT MAX("createdAt") FROM "StockMovement"`);
  const when = last === null || last === undefined ? null : new Date(typeof last === "number" ? last : String(last));
  console.log(`Último movimiento guardado: ${when ? when.toLocaleString("es-CO", { timeZone: "America/Bogota" }) : "ninguno"}`);
} catch (e) {
  problems.push(`no se pudo restaurar (${e.message})`);
} finally {
  db.close();
}

if (problems.length === 0) {
  const r = spawnSync(process.execPath, ["scripts/reconcile-stock.mjs"], {
    encoding: "utf8", env: { ...process.env, TURSO_DATABASE_URL: `file:${copy}`, TURSO_AUTH_TOKEN: "" },
  });
  console.log(`\nConciliación de la copia:\n${r.stdout}`);
  if (r.status === 1 || r.status === null) problems.push(`la conciliación no pudo leer la copia: ${r.stderr}`);
}
if (problems.length > 0) fail(`El backup NO sirve:\n  - ${problems.join("\n  - ")}`);
console.log(`✅  El backup sirve.${keep ? ` Copia en ${copy}.` : ""} Borra ${file} cuando termines: contiene los datos sin cifrar.`);
