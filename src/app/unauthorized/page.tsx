import Link from "next/link";
import { CloudOff, ShieldOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { auth } from "@/lib/auth";
import { config } from "@/lib/config";
import { canAccessInventory } from "@/lib/permissions";

export default async function UnauthorizedPage() {
  const user = (await auth())?.user;
  if (user?.nominaOutage) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
        <div className="text-center max-w-sm">
          <div className="flex justify-center mb-4">
            <div className="w-16 h-16 bg-amber-100 rounded-full flex items-center justify-center">
              <CloudOff className="w-8 h-8 text-amber-600" />
            </div>
          </div>
          <h1 className="text-xl font-bold text-slate-900 mb-2">Nómina no responde</h1>
          <p className="text-slate-500 mb-6 text-sm">
            Hace más de 4 horas que el inventario no puede confirmar tu acceso con Nómina, así que
            quedó en pausa. No se perdió nada: cuando Nómina vuelva, podrás seguir sin iniciar
            sesión de nuevo. Avisa al administrador.
          </p>
          <Button asChild variant="outline">
            {/* <a> y no <Link>: hay que pedir la página de nuevo para volver a consultar a Nómina. */}
            <a href="/unauthorized">Reintentar</a>
          </Button>
        </div>
      </div>
    );
  }

  const nominaUrl = process.env.NEXT_PUBLIC_NOMINA_APP_URL;

  return (
    <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
      <div className="text-center max-w-sm">
        <div className="flex justify-center mb-4">
          <div className="w-16 h-16 bg-red-100 rounded-full flex items-center justify-center">
            <ShieldOff className="w-8 h-8 text-red-600" />
          </div>
        </div>
        <h1 className="text-xl font-bold text-slate-900 mb-2">Acceso denegado</h1>
        <p className="text-slate-500 mb-6 text-sm">
          No tienes permiso para acceder al sistema de inventario. Contacta al administrador.
        </p>
        {nominaUrl && (
          <Button asChild variant="outline">
            <Link href={nominaUrl}>← Volver a Nómina</Link>
          </Button>
        )}
        {config.authMode === "standalone" && (
          <Button asChild variant="outline">
            <Link href="/login">Iniciar sesión con otra cuenta</Link>
          </Button>
        )}
      </div>
    </div>
  );
}
