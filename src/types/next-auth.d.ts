import "next-auth";

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      username: string;
      name?: string | null;
      role: string;
      tenantId: string;
      inventoryAccess: boolean;
      inventoryPermissions: string[];
      /** Nómina lleva sin responder más del tope: la sesión existe, pero sin acceso. */
      nominaOutage?: boolean;
    };
  }
  interface User {
    role: string;
    tenantId: string;
    username: string;
    inventoryAccess: boolean;
    inventoryPermissions?: string[];
    /** Solo standalone: huella de la clave con la que se abrió la sesión. */
    passwordFingerprint?: string;
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    /** Solo integrated: desde cuándo no responde Nómina, y si ya pasó el tope (session-check.ts). */
    nominaFailingSince?: number;
    nominaOutage?: boolean;
    role: string;
    tenantId: string;
    username: string;
    inventoryAccess: boolean;
    inventoryPermissions?: string[];
    /** Solo standalone: huella de la clave con la que se abrió la sesión. */
    passwordFingerprint?: string;
  }
}
