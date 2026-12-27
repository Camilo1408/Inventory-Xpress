/**
 * Antesala del workflow de migraciones (migrate-db.yml). No toca ninguna base: comprueba que lo
 * pedido existe y que un humano tendrá que aprobarlo. GitHub crea al vuelo, SIN protección, un
 * environment que no existe; sin esta comprobación la migración correría sin aprobación.
 *
 * Env: CLIENT, MIGRATION, ACTION (aplicar | revertir), REF, REPO, GITHUB_TOKEN
 */
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadRegistry, clientBySlug } from "./lib/registry.mjs";

export const environmentFor = (slug) => `migracion-${slug}`;

/** Devuelve los motivos para no seguir. Pura, salvo `readScript`. */
export function reviewRequest({ client, migration, action, ref, registry, environment, readScript }) {
  const problems = [];
  if (ref !== "refs/heads/main") problems.push("Las migraciones solo se corren desde main: ahí ya pasaron la revisión.");
  if (!clientBySlug(registry, client)?.active) problems.push(`"${client}" no es un cliente activo de clients/registry.json.`);

  const script = /^[a-z0-9-]+$/.test(migration) ? readScript(`prisma/turso-migrate-${migration}.mjs`) : null;
  if (script === null) problems.push(`No existe prisma/turso-migrate-${migration}.mjs.`);
  if (action !== "aplicar" && action !== "revertir") problems.push('La acción debe ser "aplicar" o "revertir".');
  else if (action === "revertir" && script !== null && !script.includes('"--revertir"')) {
    problems.push("Esa migración no tiene --revertir: su reversa está en la cabecera del script.");
  }

  const reviewers = environment?.protection_rules?.find((r) => r.type === "required_reviewers")?.reviewers ?? [];
  if (reviewers.length === 0) {
    problems.push(`El environment "${environmentFor(client)}" no existe o no exige aprobación. Créalo en Settings → Environments con "Required reviewers".`);
  }
  return problems;
}

async function main() {
  const { CLIENT = "", MIGRATION = "", ACTION = "", REF = "", REPO, GITHUB_TOKEN } = process.env;
  const res = await fetch(`https://api.github.com/repos/${REPO}/environments/${encodeURIComponent(environmentFor(CLIENT))}`, {
    headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
  });
  if (!res.ok && res.status !== 404) throw new Error(`GitHub respondió ${res.status} al leer el environment`);
  const problems = reviewRequest({
    client: CLIENT, migration: MIGRATION, action: ACTION, ref: REF,
    registry: loadRegistry(),
    environment: res.ok ? await res.json() : null,
    readScript: (file) => (existsSync(file) ? readFileSync(file, "utf8") : null),
  });
  for (const p of problems) console.error(`::error::${p}`);
  if (problems.length > 0) process.exit(1);
  console.log(`Listo para aprobar: ${ACTION} ${MIGRATION} en ${CLIENT}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`::error::${e.message}`); process.exit(1); });
}
