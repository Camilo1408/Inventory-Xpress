// Lado del navegador de idempotency.ts: la misma clave mientras se reintente el mismo envío.

/** 128 bits aleatorios. No usa crypto.randomUUID, que falta en páginas sin HTTPS. */
function randomKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function createSubmissionKeys() {
  let current: { payload: string; key: string } | null = null;
  return {
    /** Clave para estos datos: se repite mientras no cambien y no se haya confirmado el envío. */
    keyFor(payload: unknown): string {
      const text = JSON.stringify(payload);
      if (current?.payload !== text) current = { payload: text, key: randomKey() };
      return current.key;
    },
    /** El servidor confirmó: el siguiente envío es otro movimiento, aunque sea idéntico. */
    confirm() {
      current = null;
    },
  };
}
