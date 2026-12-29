/**
 * Respalda las fotos de los productos. Viven en Vercel Blob, fuera de la base: la copia diaria
 * solo guarda su dirección. Cada foto tiene un nombre único que nunca se reutiliza, así que se
 * descarga y se cifra UNA vez y se acumula en la rama `fotos/<cliente>` del repositorio privado.
 *   - Las que ya no usa ningún producto se conservan: una copia vieja de la base las puede necesitar.
 *   - Una descarga que falla no impide guardar las demás, pero el proceso termina en error.
 *   - Una foto que ya no existe (404) solo avisa: no hay nada que copiar.
 *
 * Lo llama `store-backup.sh fotos`, que prepara la llave del repositorio.
 * Env: DB_TARGETS, BACKUP_GPG_PASSPHRASE, BACKUP_REMOTE.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createClient } from "@libsql/client";

// La dirección sale de la base, que un usuario puede editar: solo se visita el almacén de fotos.
const PHOTO_URL = /^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\/[^\s]+$/i;

export const photoFile = (url) => `${createHash("sha256").update(url).digest("hex")}.gpg`;

export async function photoUrls(db) {
  const { rows } = await db.execute(`SELECT DISTINCT "imageUrl" AS url FROM "Product" WHERE "imageUrl" IS NOT NULL`);
  return rows.map((r) => String(r.url)).filter((url) => PHOTO_URL.test(url));
}

function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  if (r.error || r.status !== 0) throw new Error(`${cmd} ${args[0]} falló: ${r.error?.message ?? r.stderr}`);
  return r.stdout;
}

const fetchPhoto = (url) => fetch(url, { redirect: "error", signal: AbortSignal.timeout(30_000) });

export async function savePhotos({ remote, branch, urls, passphrase, download = fetchPhoto }) {
  const tmp = mkdtempSync(path.join(tmpdir(), "fotos-"));
  try {
    const repo = path.join(tmp, "repo");
    const git = (...args) => run("git", ["-C", repo, ...args]);
    const isNew = run("git", ["ls-remote", remote, `refs/heads/${branch}`]).trim() === "";
    if (isNew) {
      mkdirSync(repo);
      git("init", "-q");
      git("checkout", "-q", "--orphan", "fotos");
    } else {
      // Solo la lista de archivos: las fotos ya guardadas no se vuelven a bajar.
      run("git", ["clone", "-q", "--depth", "1", "--filter=blob:none", "--no-checkout", "--single-branch", "--branch", branch, remote, repo]);
      git("read-tree", "HEAD");
    }
    const stored = new Set(isNew ? [] : git("ls-tree", "--name-only", "HEAD").split("\n").filter(Boolean));

    const result = { saved: 0, kept: 0, gone: [], failed: [] };
    for (const url of urls) {
      const name = photoFile(url);
      if (stored.has(name)) {
        result.kept++;
        continue;
      }
      let res;
      try {
        res = await download(url);
        if (res.status === 404) {
          result.gone.push(url);
          continue;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        writeFileSync(path.join(tmp, "foto"), Buffer.from(await res.arrayBuffer()));
      } catch {
        result.failed.push(url);
        continue;
      }
      // La clave va por la entrada estándar: en los argumentos la vería cualquier proceso.
      run("gpg", ["--batch", "--yes", "--quiet", "--pinentry-mode", "loopback", "--passphrase-fd", "0", "--symmetric",
        "--cipher-algo", "AES256", "--output", "repo/" + name, "foto"], { cwd: tmp, input: passphrase });
      git("add", name);
      result.saved++;
    }

    if (result.saved > 0) {
      git("-c", "user.name=Backups", "-c", "user.email=backups@users.noreply.github.com", "commit", "-q", "-m", `${result.saved} foto(s)`);
      git("push", "-q", remote, `HEAD:refs/heads/${branch}`); // sin forzar: nunca reemplaza lo guardado
      if (run("git", ["ls-remote", remote, `refs/heads/${branch}`]).split("\t")[0] !== git("rev-parse", "HEAD").trim())
        throw new Error("La copia de las fotos no quedó en el destino");
    }
    return result;
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Descifra las fotos de una base restaurada en `out`, con la ruta que tenían en el almacén. */
export async function restorePhotos({ db, dir, out, passphrase }) {
  const missing = [];
  let restored = 0;
  for (const url of await photoUrls(db)) {
    const source = path.join(dir, photoFile(url));
    const target = path.resolve(out, "." + path.posix.normalize(decodeURIComponent(new URL(url).pathname)));
    if (!existsSync(source) || !target.startsWith(path.resolve(out) + path.sep)) {
      missing.push(url);
      continue;
    }
    mkdirSync(path.dirname(target), { recursive: true });
    const r = spawnSync("gpg", ["--batch", "--yes", "--quiet", "--pinentry-mode", "loopback", "--passphrase-fd", "0", "--decrypt", path.basename(source)],
      { cwd: dir, input: passphrase, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`No se pudo descifrar: ${r.stderr}`);
    writeFileSync(target, r.stdout);
    restored++;
  }
  return { restored, missing };
}

async function main() {
  const { DB_TARGETS, BACKUP_GPG_PASSPHRASE: passphrase, BACKUP_REMOTE: remote } = process.env;
  if (!DB_TARGETS || !passphrase || !remote) throw new Error("Faltan DB_TARGETS, BACKUP_GPG_PASSPHRASE o BACKUP_REMOTE");
  let failed = false;
  for (const { name, url, token } of JSON.parse(DB_TARGETS)) {
    const db = createClient({ url, authToken: token });
    try {
      const r = await savePhotos({ remote, branch: `fotos/${name}`, urls: await photoUrls(db), passphrase });
      console.log(`${name}: ${r.saved} foto(s) nueva(s), ${r.kept} ya guardada(s)`);
      // Solo cuántas: el registro del CI es público.
      if (r.gone.length > 0) console.log(`::warning::${name}: ${r.gone.length} foto(s) ya no existen en el almacén`);
      if (r.failed.length > 0) {
        console.log(`::error::${name}: ${r.failed.length} foto(s) no se pudieron descargar`);
        failed = true;
      }
    } catch (e) {
      console.log(`::error::${name}: ${String(e.message).split("\n")[0]}`);
      failed = true;
    } finally {
      db.close();
    }
  }
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
