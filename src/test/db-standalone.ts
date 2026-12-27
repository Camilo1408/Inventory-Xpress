// Igual que `@/test/db`, pero con la app en modo standalone (login y usuarios propios).
// También debe ser el PRIMER import del archivo de prueba.
export * from "./db";

process.env.AUTH_MODE = "standalone";
