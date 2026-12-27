// Arranca la app para las pruebas E2E contra una base SQLite efímera.
//
// Lo invoca Playwright (`webServer` en playwright.config.ts):
//   1. Borra y recrea e2e.db con el schema actual (`prisma db push`).
//   2. La siembra con las categorías y usuarios demo (prisma/seed.ts).
//   3. Sirve el build de producción (`next start`): así las pruebas ven la CSP real.
//
// Nunca toca inventario.db ni una base remota: TURSO_DATABASE_URL se fija aquí.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const PORT = process.env.E2E_PORT ?? "3180";

const env = {
  ...process.env,
  AUTH_MODE: "standalone",
  TURSO_DATABASE_URL: "file:./e2e.db",
  // Definidos (aunque vacíos) para que Next no cargue los de un .env local.
  TURSO_AUTH_TOKEN: "",
  AUTH_COOKIE_DOMAIN: "",
  NEXTAUTH_SECRET: "e2e-only-not-a-real-secret-0000000000000",
  NEXTAUTH_URL: `http://localhost:${PORT}`,
  AUTH_TRUST_HOST: "true",
  NEXT_TELEMETRY_DISABLED: "1",
};

if (!existsSync(path.join(root, ".next", "BUILD_ID"))) {
  console.error("Falta el build de producción. Corre `pnpm build` antes de `pnpm test:e2e`.");
  process.exit(1);
}

for (const suffix of ["", "-journal", "-shm", "-wal"]) {
  rmSync(path.join(root, `e2e.db${suffix}`), { force: true });
}

// Los binarios se ejecutan con el mismo Node, sin shell: así Playwright puede detener el
// servidor al terminar (en Windows un shell intermedio lo dejaba vivo, con la base abierta).
const bin = {
  prisma: path.join(root, "node_modules/prisma/build/index.js"),
  tsx: path.join(root, "node_modules/tsx/dist/cli.mjs"),
  next: path.join(root, "node_modules/next/dist/bin/next"),
};

function run(script, args) {
  const res = spawnSync(process.execPath, [script, ...args], { cwd: root, env, stdio: "inherit" });
  if (res.status !== 0) process.exit(res.status ?? 1);
}
run(bin.prisma, ["db", "push"]);
run(bin.tsx, ["prisma/seed.ts"]);

const server = spawn(process.execPath, [bin.next, "start", "-p", PORT], { cwd: root, env, stdio: "inherit" });
server.on("exit", (code) => process.exit(code ?? 0));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => server.kill(signal));
}
process.on("exit", () => server.kill());
