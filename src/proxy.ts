import NextAuth from "next-auth";
import { NextResponse, type NextRequest } from "next/server";
import { authConfig } from "@/lib/auth.config";
import { canAccessInventory } from "@/lib/permissions";
import { config as appConfig } from "@/lib/config";
import { NONCE_HEADER, buildCsp, createNonce } from "@/lib/csp";

const { auth } = NextAuth(authConfig);

const isStandalone = appConfig.authMode === "standalone";

/**
 * Deja pasar la página con un nonce nuevo. Va en la petición (Next.js lo toma de ahí para sus
 * scripts y el layout raíz lo lee de `x-nonce`) y en la respuesta (para el navegador).
 */
function nextWithCsp(req: NextRequest) {
  const nonce = createNonce();
  const csp = buildCsp({ nonce, dev: process.env.NODE_ENV !== "production" });
  const headers = new Headers(req.headers);
  headers.set(NONCE_HEADER, nonce);
  headers.set("Content-Security-Policy", csp);
  const res = NextResponse.next({ request: { headers } });
  res.headers.set("Content-Security-Policy", csp);
  return res;
}

export default auth((req) => {
  const session = req.auth;
  const { pathname } = req.nextUrl;

  if (pathname.startsWith("/unauthorized")) return nextWithCsp(req);
  if (isStandalone && pathname.startsWith("/login")) return nextWithCsp(req);

  if (!session) {
    if (isStandalone) {
      return Response.redirect(new URL("/login", req.url));
    }
    const loginUrl = new URL(`${process.env.NOMINA_APP_URL}/login`);
    loginUrl.searchParams.set("callbackUrl", req.url);
    return Response.redirect(loginUrl);
  }

  // Un único gate por acceso efectivo (incluye PROPRIETARY, que llega con
  // inventoryAccess=true desde nómina, y roles personalizados con permisos).
  if (!canAccessInventory(session.user)) {
    return Response.redirect(new URL("/unauthorized", req.url));
  }

  return nextWithCsp(req);
});

export const config = {
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico).*)"],
};
