// Se ejecuta una vez al arrancar el servidor (convención de Next.js): valida las variables de
// entorno antes de atender la primera petición.
export async function register() {
  // Solo en el servidor Node: el runtime edge no ve el mismo entorno.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { assertEnv } = await import("@/lib/env");
  assertEnv();
}
