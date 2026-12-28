// Tests de la antesala de migraciones. Corre con: node scripts/test-migration-request.mjs
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { environmentFor, reviewRequest } from "./check-migration-request.mjs";
import { loadRegistry } from "./lib/registry.mjs";

const registry = loadRegistry();
const readScript = (f) => (existsSync(f) ? readFileSync(f, "utf8") : null);
const reviewed = { protection_rules: [{ type: "required_reviewers", reviewers: [{ type: "User" }] }] };
const ok = { client: "demo", migration: "indices", action: "aplicar", ref: "refs/heads/main", registry, environment: reviewed, readScript };
const check = (change, pattern) => {
  const problems = reviewRequest({ ...ok, ...change });
  assert.equal(problems.length, 1, problems.join(" | "));
  assert.match(problems[0], pattern);
};

assert.deepEqual(reviewRequest(ok), []);
assert.deepEqual(reviewRequest({ ...ok, action: "revertir" }), []);
check({ ref: "refs/heads/otra" }, /desde main/);
check({ client: "nadie" }, /cliente activo/);
check({ migration: "no-existe" }, /No existe/);
check({ migration: "../../scripts/db-restore" }, /No existe/);
check({ action: "borrar" }, /acción/);
check({ migration: "login-throttle", action: "revertir" }, /no tiene --revertir/);
for (const environment of [null, {}, { protection_rules: [] }, { protection_rules: [{ type: "required_reviewers", reviewers: [] }] }, { protection_rules: [{ type: "wait_timer" }] }]) {
  check({ environment }, /no exige aprobación/);
}
assert.equal(environmentFor("demo"), "migracion-demo");

// Las listas del workflow siguen al registro y a los scripts.
const yml = readFileSync(".github/workflows/migrate-db.yml", "utf8");
const [clients, migrations] = [...yml.matchAll(/options: \[(.+)\]/g)].map((m) => m[1].split(", ").sort());
assert.deepEqual(clients, registry.clients.filter((c) => c.active).map((c) => c.slug).sort());
assert.deepEqual(migrations, readdirSync("prisma").map((f) => f.match(/^turso-migrate-(.+)\.mjs$/)?.[1]).filter(Boolean).sort());

console.log("OK: test-migration-request");
