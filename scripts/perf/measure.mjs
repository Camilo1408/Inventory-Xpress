/**
 * Mide las pantallas y rutas principales contra ./perf.db con el build de producción.
 *
 *   node scripts/perf/seed-perf.mjs
 *   pnpm build                                 (con las NEXT_PUBLIC_FEATURE_* en "true")
 *   node scripts/perf/measure.mjs [salida.json]
 *
 * Arranca su propio `next start` en modo standalone y firma una sesión de prueba con un
 * secreto de relleno. Reporta mediana y p95 del tiempo de respuesta completo y el peso.
 * Es SQLite local: no incluye la latencia de red hacia Turso, que se suma por consulta.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { encode } from "next-auth/jwt";

const root = path.resolve(import.meta.dirname, "../..");
const PORT = process.env.PERF_PORT ?? "3190";
const RUNS = Number(process.env.PERF_RUNS ?? 8);
const base = `http://localhost:${PORT}`;
const secret = "perf-only-not-a-real-secret-000000000000";
if (!existsSync(path.join(root, "perf.db"))) throw new Error("Falta perf.db: corre scripts/perf/seed-perf.mjs");

const server = spawn(process.execPath, [path.join(root, "node_modules/next/dist/bin/next"), "start", "-p", PORT], {
  cwd: root,
  stdio: ["ignore", "ignore", "inherit"],
  env: {
    ...process.env,
    AUTH_MODE: "standalone", AUTH_TRUST_HOST: "true", AUTH_COOKIE_DOMAIN: "",
    NEXTAUTH_SECRET: secret, AUTH_SECRET: secret, NEXTAUTH_URL: base,
    TURSO_DATABASE_URL: "file:./perf.db", TURSO_AUTH_TOKEN: "",
  },
});

const cookieName = "authjs.session-token";
const token = await encode({
  secret, salt: cookieName, maxAge: 3600,
  token: { sub: "perf-user", username: "perf", role: "SUPERADMIN", tenantId: "standalone", inventoryAccess: true, inventoryPermissions: ["inventory:view"] },
});
const headers = { cookie: `${cookieName}=${token}` };

const TARGETS = {
  "Panel": "/",
  "Productos": "/productos",
  "Movimientos": "/movimientos",
  "Historial (pág. 1)": "/movimientos/historial",
  "Historial (pág. 20000)": "/movimientos/historial?page=20000",
  "Historial por producto": "/movimientos/historial?productId=prod-7",
  "Alertas": "/alertas",
  "Auditoría": "/auditoria",
  "Inventario diario": "/inventario-diario?categoria=cocina",
  "API productos": "/api/products",
  "API movimientos": "/api/movements",
  "API alertas": "/api/alerts",
  "API reporte del mes": "/api/reports?period=month",
  "API reporte completo": "/api/reports?period=all",
};

const results = { bundle: bundleSize(), routes: {} };
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${base}/login`)).ok) break; } catch { /* aún arrancando */ }
    if (i > 100) throw new Error("next start no respondió");
    await new Promise((r) => setTimeout(r, 200));
  }
  for (const [label, url] of Object.entries(TARGETS)) {
    const times = [];
    let bytes = 0;
    for (let i = 0; i < RUNS + 1; i++) {
      const t = performance.now();
      const res = await fetch(base + url, { headers, redirect: "manual" });
      bytes = (await res.arrayBuffer()).byteLength;
      if (res.status !== 200) throw new Error(`${url} respondió ${res.status}`);
      if (i > 0) times.push(performance.now() - t); // la primera calienta
    }
    times.sort((a, b) => a - b);
    const at = (q) => Math.round(times[Math.min(times.length - 1, Math.floor(times.length * q))]);
    results.routes[label] = { p50: at(0.5), p95: at(0.95), kb: Math.round(bytes / 1024) };
  }
} finally {
  server.kill();
}
console.table(results.routes);
console.log("Bundle JS del navegador:", results.bundle);
if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(results, null, 2));

function bundleSize() {
  let raw = 0, gzip = 0, files = 0;
  const walk = (dir) => {
    for (const f of readdirSync(dir)) {
      const full = path.join(dir, f);
      if (statSync(full).isDirectory()) walk(full);
      else if (f.endsWith(".js")) {
        const b = readFileSync(full);
        raw += b.length; gzip += gzipSync(b).length; files++;
      }
    }
  };
  walk(path.join(root, ".next/static"));
  return { archivos: files, kb: Math.round(raw / 1024), gzipKb: Math.round(gzip / 1024) };
}
