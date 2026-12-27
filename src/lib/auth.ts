import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { authConfig } from "./auth.config";
import { config } from "./config";
import { authorizeCredentials } from "./login";
import { refreshStandaloneSession } from "./standalone-session";

const isStandalone = config.authMode === "standalone";

export const { auth, handlers, signIn, signOut } = NextAuth({
  ...authConfig,
  providers: isStandalone
    ? [
        Credentials({
          credentials: {
            username: { label: "Usuario" },
            password: { label: "Contraseña", type: "password" },
          },
          authorize: (credentials, request) => authorizeCredentials(credentials, request),
        }),
      ]
    : [],
  callbacks: {
    ...authConfig.callbacks,
    async session({ session, token }) {
      // Campos base desde el token (idéntico a authConfig, que usa el proxy).
      session.user.id = token.sub as string;
      session.user.username = token.username as string;
      session.user.role = token.role as string;
      session.user.tenantId = token.tenantId as string;
      session.user.inventoryAccess = (token.inventoryAccess as boolean) ?? false;
      session.user.inventoryPermissions = (token.inventoryPermissions as string[]) ?? [];

      return isStandalone ? refreshStandaloneSession(session, token) : session;
    },
  },
});
