import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ENV_KEYS, assertEnv, checkEnv } from "@/lib/env";

const root = path.resolve(__dirname, "../../..");
const production = { production: true };
const standalone = {
  AUTH_MODE: "standalone",
  NEXTAUTH_SECRET: "s".repeat(32),
  TURSO_DATABASE_URL: "file:./x.db",
  BLOB_READ_WRITE_TOKEN: "t",
  CRON_SECRET: "c",
};
const integrated = {
  ...standalone,
  AUTH_MODE: "integrated",
  NOMINA_APP_URL: "https://nomina.example.com",
  NEXT_PUBLIC_NOMINA_APP_URL: "https://nomina.example.com",
  AUTH_COOKIE_DOMAIN: ".example.com",
};

describe("checkEnv", () => {
  it.each([["standalone", standalone], ["integrated", integrated]])("un entorno completo en %s no reporta nada", (_, env) => {
    expect(checkEnv(env, production)).toEqual({ errors: [], warnings: [] });
  });

  it.each([
    ["TURSO_DATABASE_URL", standalone, { TURSO_DATABASE_URL: " " }],
    ["TURSO_DATABASE_URL", standalone, { TURSO_DATABASE_URL: "postgres://x" }],
    ["TURSO_AUTH_TOKEN", standalone, { TURSO_DATABASE_URL: "libsql://x.turso.io" }],
    ["NEXTAUTH_SECRET", standalone, { NEXTAUTH_SECRET: undefined }],
    ["AUTH_MODE", standalone, { AUTH_MODE: "Standalone" }],
    ["NOMINA_APP_URL", integrated, { NOMINA_APP_URL: undefined }],
    ["NOMINA_APP_URL", integrated, { NOMINA_APP_URL: "nomina.example.com" }],
    ["APP_TIMEZONE", standalone, { APP_TIMEZONE: "Bogota" }],
  ])("[NEG] %s: imprescindible o inválida ⇒ error", (key, base, change) => {
    const { errors } = checkEnv({ ...base, ...change }, production);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(new RegExp(`^${key} `));
  });

  it.each([
    ["NEXTAUTH_SECRET", standalone, { NEXTAUTH_SECRET: "corto" }],
    ["AUTH_MODE", integrated, { AUTH_MODE: undefined }],
    ["AUTH_COOKIE_DOMAIN", integrated, { AUTH_COOKIE_DOMAIN: undefined }],
    ["AUTH_COOKIE_DOMAIN", integrated, { AUTH_COOKIE_DOMAIN: "https://x.com" }],
    ["NEXT_PUBLIC_NOMINA_APP_URL", integrated, { NEXT_PUBLIC_NOMINA_APP_URL: undefined }],
    ["APP_DAY_START_HOUR", standalone, { APP_DAY_START_HOUR: "25" }],
    ["NEXT_PUBLIC_FEATURE_DAILY_INV", standalone, { NEXT_PUBLIC_FEATURE_DAILY_INV: "True" }],
    ["BLOB_READ_WRITE_TOKEN", standalone, { BLOB_READ_WRITE_TOKEN: undefined }],
    ["NEXTAUTH_URL", standalone, { NEXTAUTH_URL: "localhost" }],
  ])("%s: opcional a medias ⇒ aviso, y arranca", (key, base, change) => {
    const { errors, warnings } = checkEnv({ ...base, ...change }, production);
    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(new RegExp(`^${key} `));
  });
});

describe("assertEnv", () => {
  it("[NEG] lista todo lo que falta y nunca muestra un valor", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const env = { AUTH_MODE: "valor-secreto-1", NEXTAUTH_SECRET: "valor-secreto-2", TURSO_DATABASE_URL: "valor-secreto-3", APP_TIMEZONE: "valor-secreto-4" };
    let message = "";
    try { assertEnv(env, production); } catch (err) { message = (err as Error).message; }
    expect(message).toMatch(/AUTH_MODE[\s\S]*APP_TIMEZONE/);
    expect(message + warn.mock.calls.flat().join()).not.toContain("valor-secreto");
    warn.mockRestore();
  });
});

describe("catálogo de variables", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return ["generated", "__tests__", "test"].includes(e.name) ? [] : files(full);
      return /\.tsx?$/.test(e.name) ? [full] : [];
    });

  it("toda variable que usa el código está en ENV_KEYS, y .env.example las documenta", () => {
    const known = new Set<string>([...ENV_KEYS, "NODE_ENV", "NEXT_RUNTIME"]);
    const used = new Set(files(path.join(root, "src")).flatMap((f) => [...readFileSync(f, "utf8").matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1])));
    expect([...used].filter((k) => !known.has(k))).toEqual([]);
    const example = readFileSync(path.join(root, ".env.example"), "utf8");
    expect(ENV_KEYS.filter((k) => k !== "AUTH_SECRET" && !example.includes(`${k}=`))).toEqual([]);
  });
});
