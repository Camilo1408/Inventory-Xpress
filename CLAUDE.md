# Inventory Xpress

Sistema web de gestión de inventario para cualquier negocio que maneje insumos o productos (tiendas, bodegas, farmacias, bares, restaurantes, etc.). Organiza productos en categorías configurables, registra movimientos, genera alertas y reportes. Funciona en modo standalone (auth propia) o integrado con Nomina Xpress (JWT compartido). Incluye un módulo opcional de control por nivel de botella (flag `cocktails`) para productos embotellados como licores.

## Comandos

- `pnpm dev` — Servidor de desarrollo en localhost:3001
- `pnpm build` — Build de producción
- `pnpm lint` — ESLint
- `pnpm test` — Vitest: pruebas unitarias y de integración. Las `*.db.test.ts` corren contra una
  **SQLite real** (no mocks): `vitest.global-setup.ts` crea una base plantilla con `prisma db push`
  y cada archivo trabaja sobre su copia. Su primer import debe ser `@/test/db`, que fija
  `TURSO_DATABASE_URL` antes de que cargue `@/lib/db`. Nunca tocan `inventario.db` ni Turso.
- `pnpm test:e2e` — Playwright contra el build de producción (correr antes `pnpm build`), en modo
  standalone y con una SQLite efímera (`e2e/`). `E2E_CHANNEL=chrome` usa el Chrome instalado.
- `pnpm test:coverage` — Lo mismo con cobertura. El CI falla si baja del umbral de
  `vitest.config.ts`; al subir la cobertura se sube el umbral, nunca se baja.
- `pnpm test:mutation` — Stryker sobre stock, jornada, botellas, fechas y permisos (~2 min, fuera
  del CI). Correrlo al tocar esos archivos. Con fast-check, `fc.assert` siempre lleva `await`.
- `node scripts/perf/seed-perf.mjs` y `node scripts/perf/measure.mjs` — Base local de volumen
  (2 000 productos, 500 000 movimientos) y tiempos de las pantallas con el build de producción.
- `node scripts/reconcile-stock.mjs` — Conciliación de stock, solo lectura (`--json` para comparar).
- Backups: diarios y cifrados, en el repositorio **privado** `Inventory-Xpress-Backups`
  (`scripts/store-backup.sh`). Este repositorio es público: nunca subir una copia como artefacto.
- `node scripts/restore-drill.mjs <backup.sql>` — Simulacro de restauración en un archivo temporal.
- `pnpm docs:pdf` — Regenera `DOCUMENTACION_COMPLETA_DEL_PROYECTO.pdf` y `MANUAL_DE_USUARIO.pdf`
  desde sus `.md` (Chrome o Edge headless; `CHROME_PATH` para otro). Correrlo en el mismo cambio
  que toque esos `.md` o `docs/img/`.
- CI (`.github/workflows/ci.yml`) en cada PR y push a `main`: `tsc`, ESLint con **0 errores**,
  Vitest con cobertura, `pnpm build` y `pnpm audit --prod --audit-level critical`. Sin secretos: SQLite vacía.
  Un segundo job, **Integración con Nómina**, levanta las dos aplicaciones en modo integrado con
  la rama `main` de Nómina Xpress y corre sus pruebas de `e2e-integracion/` (entrada desde Nómina,
  permisos por rol y revocación de sesión). Si falla sin que Nómina haya cambiado, el contrato
  lo rompió el cambio de este repositorio.
  El job **Secretos (gitleaks)** revisa todo el historial de la rama (`.gitleaks.toml`,
  `docs/SECRETOS.md`).
- Dependencias transitivas vulnerables: se fijan en `overrides` de `pnpm-workspace.yaml`, nunca
  en `package.json` (Dependabot pierde esas reglas y sus PR fallan).
- `npx prisma generate` — Regenerar cliente Prisma tras cambios de schema
- `npx prisma db push` — Aplicar schema a la DB (dev local)
- `npx tsx prisma/seed.ts` — Insertar datos iniciales (categorías + usuarios demo por rol)
- `npx tsx prisma/e2e-full-suite.ts` — Batería E2E de regresión (requiere `pnpm dev` con
  `AUTH_MODE=standalone`); baterías por función en `prisma/test-*.ts`

## Credenciales demo (modo standalone)

- SUPERADMIN: superadmin / superadmin123 — acceso completo
- ADMIN: admin / admin123 — todo excepto crear/editar productos y categorías, y gestión de usuarios/roles
- EMPLOYEE: empleado / empleado123 — inventario diario, movimientos, ver productos/alertas, dashboard

## Tech Stack

Next.js 16 App Router + TypeScript strict + Tailwind CSS v4 + shadcn/ui + Prisma 7 + SQLite local / Turso (prod) + NextAuth v5 + Vercel Blob

## Arquitectura

### Modo de Autenticación (`AUTH_MODE`)

```
AUTH_MODE=standalone  → Login propio en /login, tabla User en DB local
AUTH_MODE=integrated  → Sin login, valida JWT de cookie de Nomina Xpress
```

### Next.js 16 — Convenciones importantes

- El middleware en Next.js 16 es `src/proxy.ts` (no `middleware.ts` en la raíz)
- **CSP con nonce:** `src/proxy.ts` genera uno por petición de página y `src/lib/csp.ts` define la
  política. Sin `unsafe-inline` ni `unsafe-eval` en scripts: todo `<script>` en línea necesita el
  nonce del layout raíz. La API y los archivos reciben la política base desde `next.config.ts`.
- Prisma 7 no soporta `url` en `schema.prisma` — la URL va en `prisma.config.ts`
- El cliente Prisma se inicializa con adapter y está en `src/generated/prisma/`

### Estructura de directorios

- `src/app/(auth)/` — Ruta de login (solo en standalone)
- `src/app/(dashboard)/` — Todas las rutas protegidas bajo el shell sidebar+header
- `src/app/api/` — API routes: products, categories, movements, alerts, reports, upload, admin/users
- `src/components/layout/` — sidebar.tsx, header.tsx
- `src/components/products/` — product-table.tsx, product-form.tsx, image-upload.tsx
- `src/components/movements/` — movement-form.tsx
- `src/lib/` — auth.ts, db.ts, permissions.ts, blob.ts, utils.ts
- `src/types/` — next-auth.d.ts, index.ts
- `src/generated/prisma/` — Cliente Prisma generado (no editar)
- `prisma/` — schema.prisma + seed.ts
- `prisma.config.ts` — Adaptador Prisma (URL de DB aquí, no en schema)

### Flujo de datos

- Server Components leen datos directamente con `prisma` (no fetch interno)
- Client Components usan `fetch` a API routes para mutaciones
- `currentStock` se actualiza en transacción Prisma junto con cada `StockMovement`
- `userId` y `userName` en movimientos se copian del JWT (no FK)

### Permisos

El enforcement es **granular por acción**. Todos los helpers viven en
`src/lib/permissions.ts` y reciben el objeto `session.user` (no el `role` suelto),
porque el permiso se resuelve desde `inventoryPermissions` (arreglo de claves).

```typescript
// 13 claves globales (objeto INV); cada una tiene su helper:
canCreateProducts(user)       // inventory:products:create
canEditProducts(user)         // inventory:products:edit
canDeleteProducts(user)       // inventory:products:delete       (activar/desactivar)
canHardDeleteProducts(user)   // inventory:products:hard_delete  (borrado permanente sin historial)
canManageCategories(user)     // inventory:categories:manage
canDoStockCount(user)         // inventory:stock:count           (movimientos e inventario diario)
canAdjustStock(user)          // inventory:stock:adjust          (movimientos tipo ADJUSTMENT)
canEditMovements(user)        // inventory:movements:edit        (corregir/eliminar movimientos manuales)
canReopenDailyInventory(user) // inventory:daily:reopen
canViewReports(user)          // inventory:reports:view
canViewAudit(user)            // inventory:audit:view
canManageUsers(user)          // inventory:users:manage          (solo standalone)
canAccessInventory(user)      // gate del middleware             (inventory:view)

// Permisos por categoría de inventario diario (derivados del slug de la raíz):
canDailyCategory(user, slug, action)   // action: view | open | close | edit | history
```

En **modo integrado** la clave por categoría es la fuente de verdad para los usuarios
no-admin: no hay fallback a claves globales (`inventory:stock:count` habilita
Movimientos, nunca concede categorías del inventario diario). **Excepción — roles
admin:** PROPRIETARY/SUPERADMIN/ADMIN tienen fallback por **rol** (no por clave global),
así que operan todas las categorías aun sin la clave por categoría en el JWT; con esto
una categoría raíz nueva es visible/operable sin re-login (el listado se lee en vivo de
la DB). En **standalone** —donde el catálogo local no tiene claves por categoría— se
concede por rol/clave global.

**El PROPRIETARY con acceso vigente puede todo** (`can()` concede por rol), también las claves que
Nómina no conoce, como `products:hard_delete`. Los demás roles dependen de su clave.

**`canEditMovements` es la excepción al fallback por rol:** concede por clave y, si no,
**solo** a PROPRIETARY/SUPERADMIN. El ADMIN depende de la clave (para que Nómina pueda
revocársela); en standalone viene en el preset de ADMIN y es revocable desde la UI de roles.
Ver `docs/nomina-spec-permiso-movements-edit.md`.

**Los respaldos por rol exigen acceso vigente** (`isAdminRole` incluye `canAccessInventory`): un
ADMIN desactivado conserva su rol en la sesión y no debe operar nada. Cada página del panel
empieza con `requirePageSession()` (`src/lib/page-guard.ts`).

**Descartar/editar el conteo inicial de una jornada ABIERTA** se gobierna por la clave
`:edit` de la categoría (misma que "Reabrir/editar"), vía `canDailyCategory(user, slug,
"edit")` — no por un gate de rol aparte. Cualquiera con "Reabrir/editar" de la categoría
(o un rol admin, por el fallback) puede reabrir, descartar y corregir el conteo inicial.

Verificar permisos al inicio de cada API route antes de acceder a la DB. En modo
standalone los permisos efectivos se resuelven en `src/lib/roles.ts`
(`resolveUserPermissions`: rol base ∪ rol personalizado ∪ grant − revoke); en modo
integrated llegan firmados en el JWT de Nómina Xpress.

**Login standalone** (`src/lib/login.ts`): límite de intentos en `LoginThrottle`
(`login-throttle.ts`), contado **antes** de comparar la clave, y bcrypt siempre. Toda clave nueva
pasa por `password.ts` (mínimo 10 caracteres). El JWT lleva una huella de la clave: cambiarla
cierra las sesiones de ese usuario.

**Techo de delegación** (`src/lib/delegation.ts`): toda ruta que cree o cambie usuarios, roles o
permisos pasa por `targetError` / `grantError`, y deja su auditoría en la misma transacción con
`auditInTx`.

**Verificación de sesión contra Nómina (modo integrated, I-H1b).** El callback `jwt()` de
`auth.config.ts` llama `applyNominaSession()` (`src/lib/session-check.ts`): pregunta a
`${NOMINA_APP_URL}/api/inventory-permissions/session` si la sesión sigue vigente y por los
permisos actuales, como mucho una vez por minuto por sesión. `{ valid: false }` cierra la
sesión (usuario desactivado o con la clave o el rol cambiados en Nómina); si Nómina no
responde, **falla abierta** con lo último que respondió sobre esa sesión (o el JWT), no vuelve a
preguntar en 15 s y deja un aviso en el log. El tope son 4 h desde que empezó a fallar: después la
sesión queda sin acceso (`sessionAccess`), sin cerrarse, hasta que Nómina responda. La consulta va
cifrada con `NEXTAUTH_SECRET` y `SESSION_CHECK_SALT`, que debe ser idéntica en Nómina.

## Sistema de Diseño

### Colores

- Primary: `#2563EB` (blue-600) — botones CTA
- Background: `#F8FAFC` (slate-50)
- Surface: `#FFFFFF` — cards, panels
- Border: `#E2E8F0` (slate-200)
- Success: `#059669` (emerald-600) — stock ok
- Warning: `#D97706` (amber-600) — stock bajo
- Destructive: `#DC2626` (red-600) — sin stock, eliminar

### Badges de stock

- En stock: `bg-emerald-100 text-emerald-700`
- Bajo mínimo: `bg-amber-100 text-amber-700`
- Sin stock: `bg-red-100 text-red-700`

## Variables de Entorno

| Variable | Descripción |
|----------|-------------|
| `AUTH_MODE` | `standalone` o `integrated` |
| `NEXTAUTH_SECRET` | Secreto JWT — idéntico al de Nomina Xpress en modo integrated |
| `NEXTAUTH_URL` | URL base del inventario |
| `TURSO_DATABASE_URL` | URL Turso o `file:./inventario.db` en local |
| `TURSO_AUTH_TOKEN` | Token Turso (omitir en local) |
| `NOMINA_APP_URL` | URL de Nomina Xpress (server-side: redirects y verificación de sesión) |
| `NEXT_PUBLIC_NOMINA_APP_URL` | URL de Nomina Xpress (client-side, para links) |
| `BLOB_READ_WRITE_TOKEN` | Token Vercel Blob (server-only) |
| `CRON_SECRET` | Protege la purga mensual de auditoría (`/api/cron/audit-purge`) |

El servidor las valida al arrancar (`src/lib/env.ts`). Una variable nueva se agrega a `ENV_KEYS`
y a `.env.example`; `env.test.ts` lo exige.

## Reglas No Negociables

Aplican a **todo cambio futuro**: seguridad, robustez y escalabilidad no son opcionales.

1. **TypeScript strict sin `any`.** El contrato de integración depende de tipos correctos en el JWT payload.
2. **`currentStock` solo se modifica dentro de una transacción Prisma** que también crea el `StockMovement`. Nunca actualizar el stock sin registro del movimiento.
   **Leer, validar y escribir van juntos en `writeTx` (`src/lib/write-tx.ts`) y lo primero es
   `lockRow`** (toma el turno); si se lee antes, dos peticiones simultáneas ven el mismo stock.
   Para responder un error desde dentro se lanza `HttpError`, que revierte todo. Qué le hace al
   stock cada movimiento manual está en `src/lib/stock.ts`. Lo cuida `concurrency.db.test.ts`.
   Un valor repetido se detecta con `isUniqueViolation` (`src/lib/http-error.ts`), nunca con `P2002`:
   Turso responde otro código.
   En una transacción se escribe en bloque (`createMany`, `bulkUpdate` de `src/lib/bulk-update.ts`),
   nunca una consulta por producto: Turso corta las transacciones de más de ~5 s.
   Toda cantidad se redondea a 3 decimales con `roundQty` (`src/lib/quantity.ts`) al entrar
   (`quantityField`), al sumar y al guardar; nunca compares cantidades sin redondear.
   Una jornada pasada nunca cambia el stock que otra posterior ya contó (RN-I09): usa `laterDailies` y
   `compensateLater` de `src/lib/later-dailies.ts`. Lo vigila `past-daily.db.test.ts`.
   Un conteo inicial no deja el stock en negativo (RN-I10): `rejectNegativeCount` de
   `src/lib/negative-count.ts`, dentro de la transacción. La pantalla solo avisa.
   Lo vigilan `movements.db.test.ts` y `daily-inventory.db.test.ts` (reglas RN-I01 a RN-I08): toda ruta
   nueva que mueva stock agrega ahí su caso, con la comprobación `expectLedger` (stock = partida + Σ movimientos).
3. **No crear tabla de usuarios en modo integrated.** `userId` y `userName` en movimientos son strings copiados del JWT, no foreign keys.
4. **Verificar permisos explícitamente en cada API route** — el proxy no protege llamadas directas a `/api`.
   Toda ruta nueva se declara en `src/test/route-matrix.ts` con los roles que admite; sin eso la
   prueba falla. Corre en los dos modos: 401 sin sesión y 403 sin permiso.
   **Todo cuerpo pasa por Zod:** `parseBody(req, schema)` de `@/lib/api-body` (nunca
   `await req.json() as {...}`, que no valida). El schema fija los tipos; las reglas de negocio
   y sus mensajes siguen en la ruta.
   Todo método se exporta como `export const POST = apiRoute(handlePost)`: un fallo inesperado
   responde un código que también queda en el log. Los errores se registran con `reportError`
   (`src/lib/error-report.ts`), nunca con `console.error(err)`: los de Prisma traen datos. `src/app/api/__tests__/api-contract.test.ts` lo exige.
5. **El `NEXTAUTH_SECRET` debe ser idéntico al de Nomina Xpress en modo integrated.**
6. **El logout en modo integrated redirige al endpoint de logout de Nomina Xpress.**
7. **Prisma 7**: no hay `url` en `schema.prisma`, va en `prisma.config.ts`. El cliente requiere adapter.
8. **Next.js 16**: el middleware es `src/proxy.ts`, no `middleware.ts` en la raíz.
9. **Las ramas `client/<slug>` son punteros de release: nunca reciben commits propios.**
   Solo avanzan por fast-forward desde `main` (`scripts/promote-client.mjs`). Toda diferencia
   entre clientes va por env var/feature flag declarado en `clients/registry.json`.
10. **Ninguna consulta por producto.** Pantallas, reportes y cierres hacen los mismos viajes a la base con 10 que
    con 100 productos: `escalabilidad.db.test.ts` lo mide en todos los GET de la matriz y al abrir y cerrar jornadas.
11. **Toda pantalla cabe en un celular de 375 px**, donde se hace el conteo. `e2e/10-celular-y-cabeceras.spec.ts` lee
    las carpetas de `src/app`: una pantalla nueva entra sola.
12. **Lo que la pantalla calcula y lo que el servidor calcula debe coincidir**, y un rechazo dice de qué producto es
    y cómo corregirlo.
13. **Los mínimos solo suben.** Cobertura y mutación no se bajan para que pase el CI, y no se saltan pruebas (`skip`).
14. **Un dato que vive fuera de la base también se respalda** (hoy, las fotos: `scripts/backup-photos.mjs`).
