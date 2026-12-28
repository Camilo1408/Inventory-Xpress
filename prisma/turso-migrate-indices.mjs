/**
 * Índices para el inventario diario, el historial por producto y los reportes. Seguro para
 * ejecutar varias veces. No cambia datos.
 *
 * ORDEN DE DESPLIEGUE: conviene correrla ANTES de promover el código, pero el código funciona
 * sin ella (solo más lento). Crear los índices bloquea las escrituras un momento (2,5 s con
 * 500 000 movimientos; con unos cientos es inmediato): hacerlo con el restaurante cerrado.
 *
 * Uso (PowerShell) — local:
 *   $env:TURSO_DATABASE_URL="file:./inventario.db"
 *   node prisma/turso-migrate-indices.mjs
 *
 * Uso (PowerShell) — producción:
 *   $env:TURSO_DATABASE_URL="libsql://your-db.turso.io"
 *   $env:TURSO_AUTH_TOKEN="eyJ..."
 *   node prisma/turso-migrate-indices.mjs
 *
 * ROLLBACK (deja los índices como estaban; tampoco toca datos):
 *   node prisma/turso-migrate-indices.mjs --revertir
 */

import { createClient } from "@libsql/client";

const url = process.env.TURSO_DATABASE_URL ?? "";
const authToken = process.env.TURSO_AUTH_TOKEN;

if (!url) {
  console.error("❌  Falta TURSO_DATABASE_URL");
  process.exit(1);
}
if (url.startsWith("libsql://") && !authToken) {
  console.error("❌  Falta TURSO_AUTH_TOKEN para una base remota");
  process.exit(1);
}

const db = createClient(authToken ? { url, authToken } : { url });

const NEW = {
  StockMovement_productId_createdAt_source_type_quantity_idx: `"StockMovement"("productId", "createdAt", "source", "type", "quantity")`,
  DailyInventoryItem_productId_idx: `"DailyInventoryItem"("productId")`,
};
// Sobran: el nuevo índice de movimientos y el único de ítems empiezan por la misma columna.
const OLD = {
  StockMovement_productId_idx: `"StockMovement"("productId")`,
  DailyInventoryItem_dailyInventoryId_idx: `"DailyInventoryItem"("dailyInventoryId")`,
};

async function migrate() {
  const revert = process.argv.includes("--revertir");
  console.log(`🔄  ${revert ? "Rollback" : "Migración"}: índices de movimientos y jornadas`);
  console.log(`    Base: ${url.replace(/\/\/([^.]{3})[^.]*/, "//$1***")}\n`);
  const [create, drop] = revert ? [OLD, NEW] : [NEW, OLD];

  // Primero se crean y después se borran: en ningún momento falta un índice.
  for (const [name, on] of Object.entries(create)) {
    await db.execute(`CREATE INDEX IF NOT EXISTS "${name}" ON ${on}`);
    console.log(`  ✅  Creado ${name}`);
  }
  for (const name of Object.keys(drop)) {
    await db.execute(`DROP INDEX IF EXISTS "${name}"`);
    console.log(`  ✅  Retirado ${name}`);
  }

  const { rows } = await db.execute(`SELECT name FROM sqlite_master WHERE type = 'index'`);
  const names = rows.map((r) => r.name);
  for (const name of Object.keys(create)) if (!names.includes(name)) throw new Error(`Falta el índice ${name} tras migrar`);
  console.log("✅  Terminado\n");
}

migrate()
  .catch((err) => {
    console.error(`\n❌  ${err.message}\n`);
    process.exit(1);
  })
  .finally(() => db.close());
