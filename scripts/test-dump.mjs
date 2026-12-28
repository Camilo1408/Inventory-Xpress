// Tests del volcado y la restauración local. Corre con: node scripts/test-dump.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { dumpChunks } from "./lib/dump.mjs";

const node = (args, env = {}) => spawnSync(process.execPath, args, { encoding: "utf8", env: { ...process.env, ...env } });
const tmp = mkdtempSync(path.join(tmpdir(), "dump-"));
try {
  // Textos hechos para confundir a quien parta el archivo.
  const tricky = ["O'Brien", "línea;\n-- esto no es un comentario\nCOMMIT;\nBEGIN TRANSACTION;\nfin", "'';\n'", "';", "\r\n;\n", ""];
  const url = `file:${path.join(tmp, "origen.db").replaceAll("\\", "/")}`;
  const db = createClient({ url });
  await db.executeMultiple(`CREATE TABLE "Padre" ("id" INTEGER PRIMARY KEY); CREATE TABLE "Hijo" ("id" INTEGER PRIMARY KEY, "padre" INTEGER REFERENCES "Padre"("id"), "nota" TEXT, "n" REAL); CREATE INDEX "Hijo_n" ON "Hijo"("n");`);
  await db.execute(`INSERT INTO "Padre" VALUES (1)`);
  const N = 40_000;
  for (let i = 0; i < N; i += 2000) {
    await db.batch(Array.from({ length: 2000 }, (_, k) => ({
      sql: `INSERT INTO "Hijo" VALUES (?, 1, ?, ?)`, args: [i + k, tricky[(i + k) % tricky.length] + "x".repeat(200), (i + k) / 7],
    })), "write");
  }
  db.close();

  const dump = path.join(tmp, "copia.sql");
  assert.equal(node(["scripts/db-dump.mjs", dump], { DUMP_URL: url }).status, 0);
  const sql = readFileSync(dump, "utf8");
  const chunks = [...dumpChunks(sql)];
  assert.ok(chunks.length > 20);
  assert.equal(chunks.join(""), sql, "partir no pierde nada");

  const started = Date.now();
  const verify = node(["scripts/db-verify.mjs", dump]);
  assert.equal(verify.status, 0, verify.stderr);
  assert.match(verify.stderr, new RegExp(`${N + 1} filas restauradas`));
  assert.ok(Date.now() - started < 30_000, "la restauración volvió a ser cuadrática");

  // El contenido vuelve igual, no solo el número de filas.
  const target = `file:${path.join(tmp, "destino.db").replaceAll("\\", "/")}`;
  assert.equal(node(["scripts/db-restore.mjs", dump], { RESTORE_URL: target, RESTORE_CONFIRM: "si" }).status, 0);
  const rows = async (u) => { const c = createClient({ url: u }); const r = await c.execute(`SELECT * FROM "Hijo" ORDER BY "id"`); c.close(); return JSON.stringify(r.rows); };
  assert.equal(await rows(target), await rows(url));
} finally {
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows: archivo aún abierto; datos inventados */ }
}
assert.deepEqual(readdirSync(".").filter((f) => f.startsWith(".verify-")), []);
console.log("OK: test-dump");
