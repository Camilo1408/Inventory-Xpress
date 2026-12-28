import type { NextConfig } from "next";
import path from "path";
import { buildCsp } from "./src/lib/csp";

// Cabeceras de seguridad para todas las respuestas (hallazgo I-H6 del Plan de Calidad).
// Las mismas que usa Nómina Xpress. La Content-Security-Policy va aparte (más abajo).
const securityHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // La cámara se permite al propio origen: la carga de fotos de productos puede usarla.
  { key: "Permissions-Policy", value: "camera=(self), microphone=(), geolocation=()" },
];

// Las páginas reciben su Content-Security-Policy, con un nonce por petición, desde
// src/proxy.ts. Aquí va la política base, sin scripts en línea, solo para lo que el proxy no
// atiende (la API y los archivos). Las dos listas no se solapan a propósito: así una
// respuesta nunca lleva dos políticas distintas. La política se define en src/lib/csp.ts.
const baseCsp = [{ key: "Content-Security-Policy", value: buildCsp() }];
const BASE_CSP_SOURCES = ["/api/:path*", "/_next/:path*", "/favicon.ico"];

const nextConfig: NextConfig = {
  serverExternalPackages: [
    "@libsql/client",
    "@prisma/adapter-libsql",
    "@prisma/client",
    "prisma",
  ],
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "*.public.blob.vercel-storage.com" },
    ],
  },
  turbopack: {
    root: path.resolve(__dirname),
  },
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      ...BASE_CSP_SOURCES.map((source) => ({ source, headers: baseCsp })),
    ];
  },
};

export default nextConfig;
