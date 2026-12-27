import { expect, type Page } from "@playwright/test";

// Usuarios demo de prisma/seed.ts: credenciales públicas, documentadas en CLAUDE.md, que
// aquí solo existen en la base efímera de estas pruebas.
export const USERS = {
  superadmin: { username: "superadmin", password: "superadmin123" },
  admin: { username: "admin", password: "admin123" },
  empleado: { username: "empleado", password: "empleado123" },
} as const;

/** Llena y envía el formulario de inicio de sesión (sin esperar el resultado). */
export async function submitLogin(page: Page, username: string, password: string) {
  await page.goto("/login");
  await page.getByLabel("Usuario").fill(username);
  await page.getByLabel("Contraseña", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Ingresar" }).click();
}

/** Inicia sesión por la interfaz y espera a llegar al panel. */
export async function login(page: Page, who: keyof typeof USERS) {
  await submitLogin(page, USERS[who].username, USERS[who].password);
  await page.waitForURL((url) => url.pathname === "/");
}

/**
 * Registra lo que no debe pasar en ninguna pantalla: errores de JavaScript, errores de
 * consola (incluidos los bloqueos de la CSP) y respuestas 5xx. Llamar antes de navegar.
 */
export function watchPage(page: Page) {
  const problems: string[] = [];
  page.on("pageerror", (err) => problems.push(`error de página: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`consola: ${msg.text()}`);
  });
  page.on("response", (res) => {
    if (res.status() >= 500) problems.push(`${res.status()} en ${res.url()}`);
  });
  return { expectClean: () => expect(problems, problems.join("\n")).toEqual([]) };
}
