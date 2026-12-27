import type { Instrumentation } from "next";

// Se ejecuta una vez al arrancar el servidor (convención de Next.js): valida las variables de
// entorno antes de atender la primera petición.
export async function register() {
  // Solo en el servidor Node: el runtime edge no ve el mismo entorno.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { assertEnv } = await import("@/lib/env");
  assertEnv();
}

// Errores al renderizar una página: la pantalla muestra el `digest` y aquí queda en el log con
// lo necesario para investigarlo. Los de la API los registra `apiRoute`.
export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { reportError } = await import("@/lib/error-report");
  const digest = (err as { digest?: unknown } | null)?.digest;
  reportError(`${request.method} ${context.routePath}`, err, typeof digest === "string" ? digest : undefined);
};
