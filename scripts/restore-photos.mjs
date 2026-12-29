/**
 * Descifra las fotos de los productos de una base restaurada. No toca nada remoto.
 *   node scripts/restore-photos.mjs <base.db> <carpeta con los .gpg> <carpeta de salida>
 * Env: BACKUP_GPG_PASSPHRASE. Ver docs/BACKUP.md, "Restaurar las fotos".
 */
import { existsSync } from "node:fs";
import { createClient } from "@libsql/client";
import { restorePhotos } from "./backup-photos.mjs";

const [file, dir, out] = process.argv.slice(2);
const passphrase = process.env.BACKUP_GPG_PASSPHRASE;
if (!file || !dir || !out || !passphrase || !existsSync(file)) {
  console.error("Uso: BACKUP_GPG_PASSPHRASE=... node scripts/restore-photos.mjs <base.db> <carpeta .gpg> <salida>");
  process.exit(1);
}
const db = createClient({ url: `file:${file.replaceAll("\\", "/")}` });
const { restored, missing } = await restorePhotos({ db, dir, out, passphrase });
db.close();
console.log(`${restored} foto(s) en ${out}`);
if (missing.length > 0) {
  console.error(`Faltan ${missing.length}:\n${missing.join("\n")}`);
  process.exitCode = 1;
}
