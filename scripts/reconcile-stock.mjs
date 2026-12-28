/**
 * Conciliación de stock. SOLO LECTURA: no corrige nada.
 *
 * Lista los productos cuyo `currentStock` no es la suma de sus movimientos, los que están en
 * negativo y los licores cuyo stock no es reserva + botella abierta. Lee dentro de una
 * transacción de lectura, que la base rechaza si alguien intentara escribir en ella.
 *
 * Un descuadre no siempre es un error: un producto cargado con stock inicial (importación o
 * semilla) muestra esa partida como diferencia. Es sospechoso si la diferencia cambia entre
 * una corrida y la siguiente: guarda la salida de --json y compárala.
 *
 * Uso (PowerShell) — local:
 *   $env:TURSO_DATABASE_URL="file:./inventario.db"
 *   node scripts/reconcile-stock.mjs
 *
 * Uso (PowerShell) — producción, con un token que solo permita leer:
 *   $env:TURSO_DATABASE_URL="libsql://your-db.turso.io"
 *   $env:TURSO_AUTH_TOKEN = (turso db tokens create <base> --read-only --expiration 1d)
 *   node scripts/reconcile-stock.mjs            # tabla
 *   node scripts/reconcile-stock.mjs --json     # para guardar y comparar
 *
 * Sale con 0 si todo cuadra, 2 si hay algo que revisar y 1 si no pudo leer la base.
 */

import { existsSync } from "node:fs";
import { createClient } from "@libsql/client";

const url = process.env.TURSO_DATABASE_URL ?? "";
const authToken = process.env.TURSO_AUTH_TOKEN;
const asJson = process.argv.includes("--json");

const fail = (message) => {
  console.error(`❌  ${message}`);
  process.exit(1);
};
if (!url) fail("Falta TURSO_DATABASE_URL");
if (url.startsWith("libsql://") && !authToken) fail("Falta TURSO_AUTH_TOKEN para una base remota");
// Abrir un archivo que no existe lo crearía vacío y todo «cuadraría».
if (url.startsWith("file:") && !existsSync(url.slice("file:".length))) fail(`No existe ${url}`);

// Misma precisión que src/lib/quantity.ts: 3 decimales.
const round = (n) => Math.round(n * 1000) / 1000 || 0;

const QUERY = `
  SELECT p."id", p."name", p."unit", p."active", p."currentStock" AS stock,
         p."bottleLevel", p."reserveBottles", c."slug" AS slug, c."name" AS category,
         COALESCE(m.total, 0) AS total, COALESCE(m.n, 0) AS movements, m.last
  FROM "Product" p
  LEFT JOIN "Category" c ON c."id" = p."categoryId"
  LEFT JOIN (
    SELECT "productId", SUM("quantity") AS total, COUNT(*) AS n, MAX("createdAt") AS last
    FROM "StockMovement" GROUP BY "productId"
  ) m ON m."productId" = p."id"
  ORDER BY p."name"`;

function review(row) {
  const stock = round(Number(row.stock));
  const total = round(Number(row.total));
  const difference = round(stock - total);
  const problems = [];
  if (difference !== 0) problems.push(Number(row.movements) === 0 ? "sin movimientos (partida inicial)" : "descuadrado");
  if (stock < 0) problems.push("negativo");
  // Subcategoría que se controla por nivel de botella (BOTTLE_TRACKING_SLUGS de src/lib/bottle.ts).
  if (row.slug === "cocteles") {
    const open = row.bottleLevel ? 1 : 0;
    if (stock !== Number(row.reserveBottles ?? 0) + open) problems.push("botellas");
  }
  return {
    id: row.id, producto: row.name, categoria: row.category ?? "", unidad: row.unit, activo: Boolean(row.active),
    stock, movimientos: total, diferencia: difference, cantidadMovimientos: Number(row.movements), problemas: problems,
  };
}

const db = createClient(authToken ? { url, authToken } : { url });
try {
  const tx = await db.transaction("read");
  let rows;
  try {
    rows = (await tx.execute(QUERY)).rows.map(review);
  } finally {
    tx.close();
  }
  const found = rows.filter((r) => r.problemas.length > 0);
  if (asJson) {
    console.log(JSON.stringify({ productos: rows.length, porRevisar: found }, null, 2));
  } else {
    console.log(`Productos revisados: ${rows.length}. Por revisar: ${found.length}.`);
    if (found.length > 0) {
      console.table(found.map((r) => ({
        producto: r.producto, categoría: r.categoria, stock: r.stock, "Σ movimientos": r.movimientos,
        diferencia: r.diferencia, "n.º mov.": r.cantidadMovimientos, problema: r.problemas.join(", "),
      })));
    }
  }
  process.exitCode = found.length > 0 ? 2 : 0;
} catch (err) {
  console.error(`❌  No se pudo leer la base: ${err.message}`);
  process.exitCode = 1;
} finally {
  db.close();
}
