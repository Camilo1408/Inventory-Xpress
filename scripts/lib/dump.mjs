// Restaura en una base LOCAL un dump de scripts/db-dump.mjs, por partes. Pasarlo entero a
// `executeMultiple` tarda el cuadrado de las filas: en cada instrucción se vuelve a copiar todo
// el texto que falta (minutos con 38 000 filas).

/** Parte el dump entre instrucciones, nunca dentro de un texto entre comillas. Puro. */
export function* dumpChunks(sql, maxChars = 128 * 1024) {
  let start = 0;
  let pos = 0;
  let inText = false;
  while (pos < sql.length) {
    const eol = sql.indexOf("\n", pos);
    const end = eol === -1 ? sql.length : eol + 1;
    const line = sql.slice(pos, end);
    const comment = !inText && line.startsWith("--");
    // Una comilla escapada ('') suma dos y no cambia la paridad.
    if (!comment && (line.split("'").length - 1) % 2 === 1) inText = !inText;
    pos = end;
    if (!inText && !comment && pos - start >= maxChars && line.trimEnd().endsWith(";")) {
      yield sql.slice(start, pos);
      start = pos;
    }
  }
  if (start < sql.length) yield sql.slice(start);
}

/** `db` debe ser una base local (file:): cada parte se confirma por separado. */
export async function restoreLocal(db, sql) {
  // El BEGIN del dump abarca todo; aquí cada parte lleva el suyo.
  const head = sql.indexOf("BEGIN TRANSACTION;\n");
  const tail = sql.lastIndexOf("\nCOMMIT;\n");
  if (head === -1 || tail < head) throw new Error("no es un dump completo de scripts/db-dump.mjs");
  await db.executeMultiple(sql.slice(0, head));
  for (const chunk of dumpChunks(sql.slice(head + "BEGIN TRANSACTION;\n".length, tail + 1))) {
    await db.executeMultiple(`BEGIN;\n${chunk}\nCOMMIT;`);
  }
  await db.executeMultiple(sql.slice(tail + "\nCOMMIT;\n".length));
}
