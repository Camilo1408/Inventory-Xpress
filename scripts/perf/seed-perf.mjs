/**
 * Base LOCAL de volumen para medir rendimiento: 2 000 productos y 500 000 movimientos
 * (configurable con PERF_PRODUCTS y PERF_MOVEMENTS). Datos inventados y reproducibles.
 *
 *   node scripts/perf/seed-perf.mjs        → crea ./perf.db (la borra si existía)
 *
 * Se niega a escribir en otra cosa que no sea ese archivo local.
 */
import { createClient } from "@libsql/client";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const PRODUCTS = Number(process.env.PERF_PRODUCTS ?? 2000);
const MOVEMENTS = Number(process.env.PERF_MOVEMENTS ?? 500_000);
const DAYS = 365;
const URL_LOCAL = "file:./perf.db";

for (const s of ["", "-journal", "-shm", "-wal"]) rmSync(path.join(root, `perf.db${s}`), { force: true });
const push = spawnSync(process.execPath, [path.join(root, "node_modules/prisma/build/index.js"), "db", "push"], {
  cwd: root,
  stdio: ["ignore", "ignore", "inherit"],
  env: { ...process.env, TURSO_DATABASE_URL: URL_LOCAL, TURSO_AUTH_TOKEN: "" },
});
if (push.status !== 0) process.exit(1);

// Generador determinista (mulberry32): dos corridas producen la misma base.
let seed = 20261227;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
// Mismo formato de fecha que escribe el adaptador de Prisma.
const iso = (ms) => new Date(ms).toISOString().replace("Z", "+00:00");

const db = createClient({ url: URL_LOCAL });
await db.execute("PRAGMA synchronous=OFF");
const t0 = Date.now();
const now = Date.now();
const start = now - DAYS * 86_400_000;

async function insertMany(table, cols, rows) {
  const CHUNK = Math.floor(900 / cols.length);
  const stmts = [];
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK);
    const one = `(${cols.map(() => "?").join(",")})`;
    stmts.push({
      sql: `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(",")}) VALUES ${part.map(() => one).join(",")}`,
      args: part.flat(),
    });
  }
  for (let i = 0; i < stmts.length; i += 200) await db.batch(stmts.slice(i, i + 200), "write");
}

const roots = ["cocina", "bar", "limpieza", "empaques"];
const cats = [];
const leaf = [];
for (const [r, slug] of roots.entries()) {
  cats.push([`cat-${slug}`, slug, slug, null, r, iso(start), iso(start)]);
  for (let s = 0; s < 5; s++) {
    const child = slug === "bar" && s === 0 ? "cocteles" : slug === "bar" && s === 1 ? "licores" : `${slug}-${s}`;
    cats.push([`cat-${child}`, child, child, `cat-${slug}`, s, iso(start), iso(start)]);
    leaf.push({ id: `cat-${child}`, root: `cat-${slug}`, bottle: child === "cocteles" });
  }
}
await insertMany("Category", ["id", "name", "slug", "parentId", "sortOrder", "createdAt", "updatedAt"], cats);

const products = Array.from({ length: PRODUCTS }, (_, i) => {
  const c = leaf[i % leaf.length];
  return { id: `prod-${i}`, cat: c, stock: 0, min: Math.floor(rnd() * 40) };
});

const stock = new Map(products.map((p) => [p.id, 0]));
const movements = [];
for (let i = 0; i < MOVEMENTS; i++) {
  const p = products[Math.floor(rnd() * products.length)];
  const s = stock.get(p.id);
  let type = rnd() < 0.5 ? "ENTRY" : "EXIT";
  let q = 1 + Math.floor(rnd() * 10);
  if (type === "EXIT" && s < q) type = "ENTRY";
  if (type === "EXIT") q = -q;
  stock.set(p.id, s + q);
  movements.push([
    `mov-${i}`, p.id, type, q, rnd() < 0.2 ? "Nota de prueba" : null, `user-${i % 8}`, `Usuario ${i % 8}`,
    iso(start + ((now - start) * i) / MOVEMENTS),
  ]);
}
await insertMany(
  "Product",
  ["id", "categoryId", "name", "unit", "currentStock", "minStock", "bottleLevel", "reserveBottles", "createdAt", "updatedAt"],
  products.map((p, i) => {
    const s = stock.get(p.id);
    const bottle = p.cat.bottle && s > 0;
    return [p.id, p.cat.id, `Producto ${String(i).padStart(4, "0")}`, "und", s, p.min, bottle ? "full" : null, p.cat.bottle ? Math.max(0, s - 1) : null, iso(start), iso(start)];
  }),
);
await insertMany("StockMovement", ["id", "productId", "type", "quantity", "notes", "userId", "userName", "createdAt"], movements);

// Una jornada cerrada por día y categoría raíz durante 90 días, con todos sus productos.
const jornadas = [];
const items = [];
for (let d = 90; d >= 1; d--) {
  const date = new Date(now - d * 86_400_000).toISOString().slice(0, 10);
  for (const slug of roots) {
    const id = `day-${date}-${slug}`;
    jornadas.push([id, date, `cat-${slug}`, "closed", "user-0", "Usuario 0", iso(now - d * 86_400_000)]);
    for (const p of products) {
      if (p.cat.root === `cat-${slug}`) items.push([`${id}-${p.id}`, id, p.id, 10, 10, iso(now), iso(now)]);
    }
  }
}
await insertMany("DailyInventory", ["id", "date", "categoryId", "status", "userId", "userName", "createdAt"], jornadas);
await insertMany("DailyInventoryItem", ["id", "dailyInventoryId", "productId", "initialCount", "finalCount", "createdAt", "updatedAt"], items);

const audit = Array.from({ length: 50_000 }, (_, i) => [
  `aud-${i}`, "daily.close", "DailyInventory", `user-${i % 8}`, `Usuario ${i % 8}`, "Evento de prueba", iso(now - (i % 170) * 86_400_000),
]);
await insertMany("AuditLog", ["id", "action", "entityType", "userId", "userName", "summary", "createdAt"], audit);

// Usuario de la sesión que firma measure.mjs. El hash no corresponde a ninguna clave.
await insertMany("User", ["id", "username", "passwordHash", "name", "role", "createdAt", "updatedAt"], [
  ["perf-user", "perf", "sin-clave", "Medición", "SUPERADMIN", iso(start), iso(start)],
]);

console.log(`perf.db lista: ${PRODUCTS} productos, ${MOVEMENTS} movimientos, ${items.length} ítems de jornada, ${audit.length} eventos (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
db.close();
