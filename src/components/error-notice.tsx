"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";

/** Pantalla de error. `digest` es el código que Next genera y que queda en el log del servidor. */
export function ErrorNotice({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const router = useRouter();
  const [retrying, startTransition] = useTransition();
  // `reset` solo vuelve a pintar; sin `refresh` no se piden de nuevo los datos al servidor.
  const retry = () => startTransition(() => { router.refresh(); reset(); });

  return (
    <div role="alert" className="mx-auto mt-16 max-w-md rounded-lg border border-slate-200 bg-white p-6 text-center">
      <h1 className="text-lg font-semibold text-slate-900">No se pudo cargar esta pantalla</h1>
      <p className="mt-2 text-sm text-slate-600">
        Lo que ya estaba guardado no se pierde. Intenta de nuevo en un momento.
      </p>
      {error.digest && (
        <p className="mt-3 text-sm text-slate-600">
          Si se repite, reporta el código <strong className="font-mono text-slate-900">{error.digest}</strong>
        </p>
      )}
      <Button className="mt-5" onClick={retry} disabled={retrying}>{retrying ? "Cargando…" : "Reintentar"}</Button>
    </div>
  );
}
