// Tests del respaldo de fotos, contra un git local. Corre con: node scripts/test-backup-photos.mjs
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { photoFile, photoUrls, restorePhotos, savePhotos } from "./backup-photos.mjs";
import { expired } from "./backup-retention.mjs";

const photosTmp = mkdtempSync(path.join(tmpdir(), "fotos-"));
try {
  const blob = (n) => `https://tienda.public.blob.vercel-storage.com/products/${n}.png`;
  const file = path.join(photosTmp, "base.db").replaceAll("\\", "/");
  const db = createClient({ url: `file:${file}` });
  await db.execute(`CREATE TABLE "Product" (id TEXT, "imageUrl" TEXT)`);
  for (const [id, url] of [["1", blob("a")], ["2", blob("a")], ["3", null], ["4", "https://otro.example/x.png"], ["5", "http://169.254.169.254/"], ["6", blob("b")], ["7", ""]])
    await db.execute({ sql: `INSERT INTO "Product" VALUES (?, ?)`, args: [id, url] });
  assert.deepEqual((await photoUrls(db)).sort(), [blob("a"), blob("b")], "sin repetidas, y solo del almacén de fotos");
  const remote = path.join(photosTmp, "remoto.git").replaceAll("\\", "/");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  const asked = [];
  let down = "";
  const download = async (url) => {
    asked.push(url);
    if (url === down) return new Response("caído", { status: 503 });
    if (url === blob("borrada")) return new Response("", { status: 404 });
    return new Response(`foto ${url}`);
  };
  const save = (urls) => savePhotos({ remote, branch: "fotos/demo", urls, passphrase: "solo-de-prueba", download });
  const stored = () =>
    execFileSync("git", ["-C", remote, "ls-tree", "--name-only", "fotos/demo"], { encoding: "utf8" }).split("\n").filter(Boolean).sort();

  assert.deepEqual(await save([blob("a"), blob("b")]), { saved: 2, kept: 0, gone: [], failed: [] });
  assert.deepEqual(stored(), [photoFile(blob("a")), photoFile(blob("b"))].sort());

  // Lo guardado está cifrado y se abre con la clave.
  const raw = execFileSync("git", ["-C", remote, "show", `fotos/demo:${photoFile(blob("a"))}`]);
  assert.ok(!raw.includes("foto https"), "la foto no se guarda en claro");
  const gpg = spawnSync("gpg", ["--batch", "--quiet", "--pinentry-mode", "loopback", "--passphrase", "solo-de-prueba", "--decrypt"], { input: raw });
  assert.equal(gpg.stdout.toString(), `foto ${blob("a")}`, gpg.stderr.toString());

  // Y se restaura con la ruta que tenía en el almacén.
  const copy = path.join(photosTmp, "copia");
  const out = path.join(photosTmp, "salida");
  execFileSync("git", ["clone", "-q", "--branch", "fotos/demo", remote, copy]);
  assert.deepEqual(await restorePhotos({ db, dir: copy, out, passphrase: "solo-de-prueba" }), { restored: 2, missing: [] });
  assert.equal(readFileSync(path.join(out, "products", "a.png"), "utf8"), `foto ${blob("a")}`);
  rmSync(path.join(copy, photoFile(blob("b"))));
  assert.deepEqual((await restorePhotos({ db, dir: copy, out, passphrase: "solo-de-prueba" })).missing, [blob("b")]);
  db.close();

  // Al otro día solo se descarga la nueva, y la que ya no usa ningún producto se conserva.
  asked.length = 0;
  assert.deepEqual(await save([blob("b"), blob("c")]), { saved: 1, kept: 1, gone: [], failed: [] });
  assert.deepEqual(asked, [blob("c")]);
  assert.equal(stored().length, 3);

  // Sin novedades no hay commit.
  const head = () => execFileSync("git", ["-C", remote, "rev-parse", "fotos/demo"], { encoding: "utf8" });
  const before = head();
  assert.equal((await save([blob("c")])).saved, 0);
  assert.equal(head(), before);

  // Una que falla no impide guardar las demás, y queda señalada.
  down = blob("d");
  assert.deepEqual(await save([blob("d"), blob("e"), blob("borrada")]), { saved: 1, kept: 0, gone: [blob("borrada")], failed: [blob("d")] });
  assert.equal(stored().length, 4);
  assert.deepEqual(expired([`diario/${new Date().toISOString().slice(0, 10)}`, "fotos/demo"]), [], "la limpieza nunca borra las fotos");
} finally {
  try {
    rmSync(photosTmp, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // En Windows libsql tarda en soltar el archivo: queda en la carpeta temporal del sistema.
  }
}
console.log("OK: test-backup-photos");
