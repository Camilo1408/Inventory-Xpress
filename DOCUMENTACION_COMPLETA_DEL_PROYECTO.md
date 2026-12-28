# Documentación Completa del Proyecto — Inventory Xpress

> Documento técnico para desarrolladores y mantenedores. Para el uso funcional del
> sistema por parte del cliente, ver [MANUAL_DE_USUARIO.md](MANUAL_DE_USUARIO.md).
> Última revisión de contenido contra el código: **2026-11-09** (incluye corrección y
> eliminación de movimientos manuales, cierre de botellas con estado vivo y rastro
> `daily_close_bottle`, "Esperado" con ajustes manuales, baterías E2E de `prisma/`,
> paginación/filtros de productos, edición y descarte de jornada abierta, fracciones en
> conteos, indicador shots/copeo, verificación de sesión contra Nómina, CI obligatorio y
> pruebas automáticas de las reglas de negocio).

## Tabla de contenido

1. [Introducción general](#1-introducción-general)
2. [Objetivo del proyecto](#2-objetivo-del-proyecto)
3. [Alcance](#3-alcance)
4. [Visión general del sistema](#4-visión-general-del-sistema)
5. [Arquitectura](#5-arquitectura)
6. [Estructura de carpetas y archivos](#6-estructura-de-carpetas-y-archivos)
7. [Tecnologías y su propósito](#7-tecnologías-y-su-propósito)
8. [Dependencias principales](#8-dependencias-principales)
9. [Configuración del entorno](#9-configuración-del-entorno)
10. [Instalación](#10-instalación)
11. [Ejecución local](#11-ejecución-local)
12. [Base de datos](#12-base-de-datos)
13. [Módulos principales](#13-módulos-principales)
14. [Funcionalidades, una por una](#14-funcionalidades-una-por-una)
15. [Roles, permisos y restricciones](#15-roles-permisos-y-restricciones)
16. [Flujos de trabajo principales](#16-flujos-de-trabajo-principales)
17. [Reglas de negocio](#17-reglas-de-negocio)
18. [Validaciones importantes](#18-validaciones-importantes)
19. [Manejo de errores](#19-manejo-de-errores)
20. [Seguridad](#20-seguridad)
21. [Auditabilidad y trazabilidad](#21-auditabilidad-y-trazabilidad)
22. [Despliegue y producción](#22-despliegue-y-producción)
23. [Mantenimiento](#23-mantenimiento)
24. [Recomendaciones para futuros desarrolladores](#24-recomendaciones-para-futuros-desarrolladores)
25. [Limitaciones actuales](#25-limitaciones-actuales)
26. [Posibles mejoras futuras](#26-posibles-mejoras-futuras)
27. [Inconsistencias detectadas](#27-inconsistencias-detectadas)

---

## 1. Introducción general

**Inventory Xpress** es una aplicación web para la **gestión de inventario de
cualquier negocio** que necesite controlar el stock de sus insumos o productos:
tiendas, minimercados, bodegas, ferreterías, farmacias, bares, restaurantes,
cafeterías, etc. Permite organizar los productos en **categorías configurables**,
registrar **movimientos** de entrada/salida/ajuste, llevar un **conteo diario** por
área, emitir **alertas de reposición** y generar **reportes** por período. Incluye un
módulo de **auditoría** que registra las acciones sensibles del sistema.

El sistema **se despliega de forma independiente para cada cliente**: cada negocio
tiene su **propio despliegue y su propia base de datos**. Un único código base
(`main`) alimenta todos los despliegues; la diferencia entre clientes es
**configuración** (variables de entorno + un registro de clientes), nunca código.

> **Modelo de despliegue (importante):** no es un SaaS multi-tenant compartido (muchos
> clientes en una misma base). Cada cliente = una **base Turso** + un **proyecto Vercel**
> + un **dominio**, con aislamiento físico de datos.

El sistema funciona en dos modos de autenticación:

- **Standalone:** autenticación propia (usuarios en la base de datos local, login en `/login`).
- **Integrated:** sin login propio; valida el JWT de sesión emitido por **Nómina Xpress**
  (inicio de sesión único entre ambas aplicaciones), que actúa como **fuente de verdad
  de los permisos**.

## 2. Objetivo del proyecto

Dar a cualquier negocio una herramienta simple y confiable para saber **qué hay en
stock y cuánto** en todo momento, con soporte para:

- **Catálogo de productos** organizados en categorías y subcategorías configurables.
- **Movimientos** de entrada, salida y ajuste con trazabilidad de quién y cuándo.
- **Conteo diario** estructurado por área/categoría, que detecta discrepancias entre el
  stock del sistema y el conteo físico real.
- **Alertas** cuando un producto cae por debajo de su mínimo.
- **Reportes** de consumo/movimiento por período (semana, quincena, mes, histórico).
- **Control de acceso granular** por rol, rol personalizado y permiso individual.
- **Auditoría** de las acciones sensibles.
- Un **módulo opcional** de control por nivel de botella para productos embotellados que
  no se cuentan por unidad exacta (p. ej. licores; útil en bares/restaurantes).

## 3. Alcance

**Incluye:** autenticación (standalone o integrada), gestión de productos y categorías
jerárquicas, movimientos de stock (entrada/salida/ajuste) con **corrección y eliminación**
de los movimientos manuales, conteo/inventario diario por
categoría (apertura, cierre, reapertura, entradas y salidas no registradas), alertas de
stock bajo, reportes por período, auditoría con retención de 6 meses, gestión de
usuarios/roles/permisos (en modo standalone), modelo multi-cliente con feature flags por
instancia y backups per-cliente.

**Módulo opcional (feature flag `cocktails`, OFF por defecto):** control de productos
**por nivel de botella** (semáforo de 5 estados + botellas en reserva) en lugar de conteo
numérico. Está pensado para líquidos embotellados que duran varias semanas y no se miden
por unidad exacta (p. ej. licores de bar). Se activa por cliente cuando aplica.

**No incluye (fuera de alcance):** facturación, ventas o punto de venta (POS);
contabilidad; recetas o escandallos; medición en unidades continuas (mililitros, gramos)
con conversión; multi-tenancy con base de datos compartida (cada cliente usa una base
**física e independiente**); respaldo de imágenes de producto en el sistema de backups
actual (solo se respaldan las bases de datos).

## 4. Visión general del sistema

- **Un solo código base** (`main`) alimenta todos los despliegues; la diferencia entre
  clientes se configura **solo con variables de entorno** (branding, feature flags,
  credenciales) más el registro versionado `clients/registry.json`.
- **Base de datos por cliente:** cada cliente tiene su propia base **Turso (libSQL)** en
  producción (un único negocio por base); en local se usa un archivo SQLite
  (`file:./inventario.db`) con el mismo adapter.
- **Dos modos de autenticación** (`AUTH_MODE`): standalone (login propio) o integrated
  (JWT compartido con Nómina Xpress).
- **Dos funciones conmutables por cliente** (feature flags, OFF por defecto): `cocktails`
  (control por nivel de botella) y `dailyInventory` (flujo de conteo diario).

```
┌──────────────────────────────────────────────────────────────┐
│                  Navegador (cliente final)                     │
└───────────────┬──────────────────────────────────────────────┘
                │ HTTPS
┌───────────────▼──────────────────────────────────────────────┐
│                Next.js 16 (App Router) — Vercel                │
│                                                                │
│  proxy.ts (middleware)  → gate de sesión + acceso              │
│  Server Components       → leen datos con Prisma directamente  │
│  API Routes (/api/*)     → mutaciones, validan permisos        │
│  Client Components        → fetch a las API routes             │
│                                                                │
│  lib/: auth · permissions · roles · config · bottle · audit    │
└───────────────┬──────────────────────────────────────────────┘
                │ @prisma/adapter-libsql
┌───────────────▼──────────────────────────────────────────────┐
│         Base de datos: SQLite (local) / Turso (prod)           │
└────────────────────────────────────────────────────────────────┘

Integraciones externas:
- Nómina Xpress  → emite el JWT compartido (modo integrated)
- Vercel Blob    → almacena imágenes de productos
```

## 5. Arquitectura

### 5.1 Patrón general

Aplicación **Next.js 16 (App Router)** con renderizado del lado del servidor:

- Los **Server Components** leen de la base de datos **directamente** vía el cliente
  Prisma (`src/lib/db.ts`); nunca hacen `fetch` a una API route propia.
- Las **mutaciones** (crear/editar/borrar, registrar movimientos) van por **API routes**
  (`src/app/api/*`) invocadas desde componentes cliente.
- La **autorización fina** se resuelve en cada página/API contra los permisos efectivos;
  el middleware (`src/proxy.ts`) solo hace el *gating* grueso de acceso.

### 5.2 Modo de autenticación (`AUTH_MODE`)

| Valor | Comportamiento |
|---|---|
| `standalone` | Login propio en `/login`. Tabla `User` en la BD local. Los permisos se resuelven desde la BD en cada request (un cambio de rol aplica sin re-login). |
| `integrated` | Sin login propio. El middleware valida el JWT de Nómina Xpress (cookie compartida, mismo `NEXTAUTH_SECRET`). `userId`/`userName` de los movimientos se copian del JWT (no son claves foráneas). |

El modo se centraliza en `src/lib/config.ts` (`config.authMode`), que lee `process.env`
una sola vez y expone configuración tipada.

### 5.3 Capa de datos (Prisma 7 + libSQL)

Prisma 7 usa un motor "client" que requiere un **adapter**. Se usa
**`@prisma/adapter-libsql`** con **`@libsql/client`** para local y producción por igual
(`src/lib/db.ts`):

```ts
const adapter = new PrismaLibSql({
  url: process.env.TURSO_DATABASE_URL!,   // file:./inventario.db en local; libsql://… en prod
  authToken: process.env.TURSO_AUTH_TOKEN,
});
export const prisma = new PrismaClient({ adapter });
```

- El `schema.prisma` **no** define `url` en el `datasource` — la URL vive en
  `prisma.config.ts` (que lee `TURSO_DATABASE_URL ?? "file:./inventario.db"`).
- El cliente Prisma se genera en `src/generated/prisma/` (output custom; no editar a mano).
- En desarrollo, la instancia de Prisma se cachea en `globalThis` para evitar múltiples
  conexiones con el hot-reload.

### 5.4 Middleware (`src/proxy.ts`)

En Next.js 16 el middleware se llama `proxy.ts` (no `middleware.ts` en la raíz). Corre en
**edge runtime**, por lo que solo hace el *gating* grueso:

- Sin sesión → redirige a `/login` (standalone) o a `NOMINA_APP_URL/login` (integrated).
- Con sesión pero sin acceso efectivo (`canAccessInventory`) → redirige a `/unauthorized`.
- El control fino se resuelve en cada Server Component / API route contra la BD.
- A cada página le genera un **nonce** y su Content-Security-Policy (ver §20).

### 5.5 Flujo de datos (invariante clave)

`currentStock` **solo** se modifica dentro de una transacción Prisma que también crea el
`StockMovement` correspondiente. Nunca se actualiza el stock sin registrar el movimiento.

## 6. Estructura de carpetas y archivos

```
inventario-restaurante/
├── prisma/
│   ├── schema.prisma          # Modelo de datos (Category, Product, StockMovement, ...)
│   ├── seed.ts                # Datos iniciales: categorías demo + 3 usuarios por rol
│   ├── backfill-*.ts          # Scripts puntuales de migración de datos
│   ├── e2e-full-suite.ts      # Batería E2E general (login, permisos, módulos)
│   └── test-*.ts              # Baterías E2E por función (ver §11.2)
├── prisma.config.ts           # Config Prisma (URL de la BD, seed, migraciones)
├── clients/registry.json      # Índice de clientes (sin secretos)
├── scripts/
│   ├── provision-client.mjs   # Alta de cliente (crea BD Turso, schema, seed)
│   ├── db-dump.mjs / db-restore.mjs / db-verify.mjs   # Backups y restauración
│   ├── reconcile-stock.mjs    # Conciliación de stock (solo lectura)
│   ├── backup-preflight.mjs   # Chequeo registry ↔ DB_TARGETS
│   └── apply-turso-sql.mjs    # Aplica un .sql a una BD Turso
├── .github/workflows/backup-db.yml   # Backup diario per-cliente
├── src/
│   ├── proxy.ts               # Middleware Next.js 16 (gate de sesión y acceso)
│   ├── app/
│   │   ├── (auth)/login/      # Login (solo standalone)
│   │   ├── (dashboard)/       # Rutas protegidas (shell sidebar + header)
│   │   │   ├── page.tsx        # Dashboard
│   │   │   ├── productos/      # Listado, alta y edición de productos
│   │   │   ├── movimientos/    # Registro e historial de movimientos
│   │   │   ├── inventario-diario/  # Conteo diario por categoría
│   │   │   ├── alertas/  reportes/  auditoria/  perfil/
│   │   │   └── admin/          # categorias / usuarios / roles
│   │   ├── api/                # API routes (ver §13.3)
│   │   └── unauthorized/       # Página de acceso denegado
│   ├── components/            # layout, products, movements, inventario, ui (shadcn/ui)
│   ├── lib/                   # auth, config, permissions, roles, bottle, audit, db, ...
│   ├── types/                 # next-auth.d.ts, index.ts
│   └── generated/prisma/      # Cliente Prisma generado (no editar)
├── docs/                      # Documentación (ver docs/README.md)
├── CLAUDE.md / AGENTS.md      # Instrucciones para asistentes de IA
└── README.md                  # Presentación y arranque rápido
```

## 7. Tecnologías y su propósito

| Tecnología | Propósito |
|---|---|
| **Next.js 16 (App Router)** | Framework full-stack: Server Components, API routes, middleware. |
| **TypeScript (strict)** | Tipado estricto, sin `any`; el contrato del JWT compartido depende de tipos correctos. |
| **Tailwind CSS v4 + shadcn/ui** | Estilos utilitarios y primitivas de UI accesibles (Radix). |
| **Prisma 7 ORM** | Acceso a datos tipado; motor "client" con adapter. |
| **libSQL / Turso** | Base de datos SQLite distribuida (una por cliente en prod); SQLite local en dev. |
| **NextAuth v5** | Autenticación (Credentials en standalone) con sesión JWT. |
| **bcryptjs** | Hash de contraseñas (modo standalone). |
| **Vercel Blob** | Almacenamiento de imágenes de productos. |
| **zod** | Validación de entradas de usuario. |
| **lucide-react / sonner / next-themes** | Iconografía, notificaciones *toast* y temas. |
| **pnpm** | Gestor de paquetes. |
| **GitHub Actions** | Backups automáticos per-cliente. |
| **Vercel** | Hosting, variables de entorno por proyecto y despliegue. |

## 8. Dependencias principales

Ver versiones exactas en `package.json`. **Producción:** `next@16`, `react`/`react-dom@19`,
`@prisma/client` + `@prisma/adapter-libsql` + `@libsql/client`, `next-auth` v5 (beta),
`@auth/prisma-adapter`, `@vercel/blob`, `bcryptjs`, `zod`, `lucide-react`, `sonner`,
`next-themes`, `class-variance-authority`, `clsx`, `tailwind-merge` y varios `@radix-ui/*`.
**Desarrollo:** `prisma`, `typescript`, `eslint` + `eslint-config-next`, `tailwindcss` +
`@tailwindcss/postcss`, `tsx`, `dotenv`, `@types/*`.

> `pnpm.onlyBuiltDependencies` limita los scripts de build a `@prisma/engines`, `prisma`
> y `bcryptjs`.

## 9. Configuración del entorno

Plantilla en `.env.example`. Copiar a `.env` (o `.env.local`) y completar:

| Variable | Ámbito | Descripción |
|---|---|---|
| `AUTH_MODE` | ambos | `standalone` o `integrated`. |
| `NEXTAUTH_SECRET` | ambos | Secreto JWT. **Idéntico al de Nómina Xpress en modo integrated**; único por cliente en standalone. |
| `NEXTAUTH_URL` | ambos | URL base de esta app (ej. `http://localhost:3001`). |
| `TURSO_DATABASE_URL` | ambos | Local: `file:./inventario.db`. Prod: `libsql://…turso.io`. |
| `TURSO_AUTH_TOKEN` | prod | Token de la BD Turso del cliente (omitir en local). |
| `NOMINA_APP_URL` | integrated | URL de Nómina Xpress (server-side, redirects de login/logout). |
| `NEXT_PUBLIC_NOMINA_APP_URL` | integrated | URL de Nómina Xpress (client-side, enlaces). |
| `BLOB_READ_WRITE_TOKEN` | opcional | Token de Vercel Blob (subida de imágenes). |
| `CRON_SECRET` | producción | Protege la purga mensual de la auditoría. |
| `AUTH_COOKIE_DOMAIN` | integrated/prod | Dominio de la cookie de sesión compartida con Nómina (ej. `.cucinadeifiori.com`). Lo lee `src/lib/auth.config.ts`. |
| `APP_TIMEZONE` | opcional | Zona horaria IANA del negocio para el cálculo de la jornada (def. `America/Bogota`). |
| `APP_DAY_START_HOUR` | opcional | Hora (0–12) a la que empieza la jornada operativa (def. `6`). Lo registrado antes de esa hora cuenta en la jornada de la noche anterior. |
| `NEXT_PUBLIC_BRAND_NAME` | opcional | Nombre de marca mostrado (def. `Inventario`). |
| `NEXT_PUBLIC_BRAND_LOGO` | opcional | URL del logo de marca. |
| `NEXT_PUBLIC_FEATURE_COCKTAILS` | opcional | `true` activa el control por nivel de botella (**OFF** por defecto). |
| `NEXT_PUBLIC_FEATURE_DAILY_INV` | opcional | `true` activa el inventario diario (**OFF** por defecto). |
| `NOMINA_PERMISSION_SYNC_URL` / `NOMINA_SYNC_SECRET` | opcional | Webhook a Nómina al crear categoría raíz (sync de permisos). |

> El servidor las valida al arrancar (`src/lib/env.ts`, desde `src/instrumentation.ts`): se niega
> a arrancar si falta algo imprescindible (base, secreto, `NOMINA_APP_URL` en integrated) y deja
> un `[env] aviso` en el log por lo opcional. Nunca muestra los valores.

> Las variables con prefijo `NEXT_PUBLIC_` se incrustan en el bundle del cliente;
> cambiarlas requiere **rebuild** del proyecto.

## 10. Instalación

Requisitos: **Node.js 20+** y **pnpm**.

```bash
pnpm install                # instalar dependencias
cp .env.example .env        # configurar variables (mínimo AUTH_MODE, NEXTAUTH_SECRET, TURSO_DATABASE_URL)
npx prisma generate         # generar el cliente Prisma en src/generated/prisma
npx prisma db push          # crear el esquema en la BD local (SQLite)
pnpm seed                   # datos iniciales (categorías demo + usuarios por rol)
```

## 11. Ejecución local

```bash
pnpm dev      # http://localhost:3001
```

Otros comandos: `pnpm build` (incluye `prisma generate`), `pnpm start`, `pnpm lint`,
`pnpm seed`, `npx prisma db push`, `npx prisma generate`. Credenciales demo: ver §15.6.

### 11.1 Pruebas automáticas (Vitest)

`pnpm test` corre la suite de Vitest, que el CI exige en cada Pull Request. Tiene dos tipos
de prueba:

- **Unitarias** (`src/lib/__tests__/`): lógica pura de botellas, fracciones, fechas de la
  jornada, permisos y validación de cuerpos.
- **De integración** (`*.db.test.ts`): llaman a los handlers de las rutas contra una
  **SQLite real**, sin mocks de Prisma. `vitest.global-setup.ts` crea una base plantilla con
  `prisma db push` y cada archivo de prueba trabaja sobre su propia copia
  (`src/test/db.ts`), así que corren en paralelo y nunca tocan `inventario.db` ni Turso.

Las de integración cubren las reglas de negocio del Plan de Calidad:

| Regla | Qué fija | Archivo |
|---|---|---|
| RN-I01 | `currentStock` cambia solo junto con su `StockMovement`, en la misma transacción (se provoca un fallo real con un trigger de SQLite y se comprueba que no queda nada a medias) | `movements.db.test.ts`, `daily-inventory.db.test.ts` |
| RN-I02, RN-I03 | El conteo inicial se concilia contra el stock de inicio del día; un ingreso previo a la apertura no se cuenta dos veces | `daily-inventory.db.test.ts` |
| RN-I04 | Stock de un licor = reserva + 1 si hay botella abierta | `bottle.test.ts`, `movements.db.test.ts` |
| RN-I05 | Decimales con coma, fracciones y números mixtos | `numeric.test.ts` |
| RN-I06 | Alerta cuando `currentStock ≤ minStock` | `alerts.db.test.ts`, `bottle.test.ts` |
| RN-I07 | Autorización por clave `inventory:*`, no por rol (salvo PROPRIETARY, §15.5) | `permissions.test.ts` y las tres de integración |
| RN-I08 | Corregir o eliminar un movimiento exige `inventory:movements:edit` y queda en auditoría | `movements.db.test.ts` |
| RN-I10 | Abrir una jornada o corregir su conteo inicial no deja ningún producto en negativo: responde 409 con el producto y sus salidas | `daily-inventory.db.test.ts`, `stock.property.db.test.ts` |

Toda prueba de integración termina con `expectLedger`: el stock actual debe ser igual al
stock de partida más la suma de sus movimientos.

### 11.1.b Pruebas de propiedades y de mutación

- **Propiedades** (`fast-check`, corren con `pnpm test`): secuencias al azar de movimientos,
  correcciones y acciones de jornada. Para cualquiera de ellas, stock = inicial + suma de
  movimientos y ningún movimiento ni conteo lo deja negativo. Para buscar más casos:
  `FC_SEED=123 FC_RUNS=500 pnpm vitest run stock.property`. `fc.assert` siempre lleva `await`.
- **Mutación** (`pnpm test:mutation`, unos 2 minutos, fuera del CI): Stryker cambia el código a
  propósito y comprueba que alguna prueba falle. Falla por debajo del 80 %. Correrla al tocar
  stock, jornada, botellas, fechas o permisos.

### 11.1.c Pruebas de navegador (Playwright)

`pnpm build` y luego `pnpm test:e2e` corren `e2e/` contra el build de producción en modo
standalone, con una SQLite efímera (`e2e.db`) y los usuarios demo. Comprueban que un script
inyectado no se ejecuta y que todas las pantallas cargan sin errores de consola ni respuestas
5xx. El CI las corre en cada PR. `E2E_CHANNEL=chrome` usa el Chrome instalado.

### 11.2 Baterías E2E manuales (`prisma/*.ts`)

Además de Vitest hay **scripts E2E propios**, fuera del CI, que se ejecutan con `tsx` contra el **servidor de desarrollo en standalone**
(`AUTH_MODE=standalone`, `pnpm dev` en :3001) y la **BD local sembrada** (`pnpm seed`).
Cada script inicia sesión por HTTP con los usuarios demo, ejerce la API real y limpia lo
que crea.

| Script | Qué cubre | Requiere |
|---|---|---|
| `prisma/e2e-full-suite.ts` | Regresión general: login, permisos por rol, movimientos, inventario diario (abrir/cerrar/reabrir), reportes, auditoría, roles/usuarios, overrides sin re-login y perfil. | Dev server |
| `prisma/test-daily-inventory.ts` | Inventario diario: "Esperado" con ajustes, cierre con el conteo real, botellas con estado vivo y rastro `daily_close_bottle` (sin duplicar al recerrar), invariante *stock final = stock inicial + Σ movimientos*. | Dev server |
| `prisma/test-movement-edit.ts` | Corrección de movimientos: permisos, edición por delta, guardas (movimiento auto, stock/reserva negativos, jornada cerrada → 409), eliminación con reversión y auditoría. | Dev server |
| `prisma/test-bottle-entry.ts` | Unitario puro de `addBottleEntry`/`bottleStock` (sin BD ni servidor). | — |

```bash
npx tsx prisma/e2e-full-suite.ts      # regresión general
npx tsx prisma/test-daily-inventory.ts
npx tsx prisma/test-movement-edit.ts
npx tsx prisma/test-bottle-entry.ts   # no necesita servidor
```

> Los scripts que tocan la BD **escriben sobre la base local**: úselos contra
> `file:./inventario.db` de desarrollo, nunca apuntando a una base de cliente.

## 12. Base de datos

Motor: **SQLite** en local, **Turso (libSQL)** en producción, vía el adapter
`@prisma/adapter-libsql`. Esquema en `prisma/schema.prisma`.

### 12.1 Tablas principales

| Modelo | Descripción |
|---|---|
| **Category** | Categorías jerárquicas (raíz + subcategorías, un nivel). `slug` único y estable (base de las claves de permiso por categoría), `sortOrder`, `active`. |
| **Product** | Producto de inventario: `name`, `unit`, `currentStock` (Float, admite fracciones), `minStock`, `imageUrl`, `categoryId`, `active`. Campos opcionales de control por botella (`bottleLevel`, `reserveBottles`, `alertBottleLevel`), `null` salvo en productos de la subcategoría bajo seguimiento. Indicador `shotsCopeo` (Bool) para licores/vinos vendidos por copa. |
| **StockMovement** | Movimiento: `type` (`ENTRY`/`EXIT`/`ADJUSTMENT`), `quantity` (Float con signo), `notes`, `userId`, `userName`, `createdAt`. Trazabilidad: `dailyInventoryItemId` + `source`. `source = null` marca el movimiento **manual** (el único corregible desde `/movimientos/historial`); los auto-generados llevan `daily_open_adjust`, `daily_nr_entry`, `daily_nr_exit`, `daily_close_adjust`, `daily_close_bottle` o `bottle_adjust`. |
| **DailyInventory** | Jornada de conteo por categoría raíz: `date` (`YYYY-MM-DD`), `status` (`open`/`closed`), `closedAt`/`closedBy`, `reopenedAt`/`reopenedBy`/`reopenReason`. Única por `(date, categoryId)`. |
| **DailyInventoryItem** | Ítem de una jornada: `initialCount`, `finalCount` (Float, admiten fracciones), `unregisteredEntry`/`unregisteredExit` (+ motivo/hora), snapshot de botella y `shotsCopeo`. Único por `(dailyInventoryId, productId)`. |
| **AuditLog** | Bitácora liviana: `action`, `entityType`, `entityId`, `categoryId`/`categoryName`, `userId`/`userName`, `summary`, `result` (`success`/`denied`). Retención 6 meses. |
| **User** *(solo standalone)* | Cuenta de acceso: `username` único, `passwordHash`, `role`, `customRoleId`, overrides `permsGrant`/`permsRevoke`, `active`. |
| **LoginThrottle** *(solo standalone)* | Intentos fallidos de inicio de sesión por usuario e IP: contador y bloqueo vigente. Sin la tabla, el login funciona sin límite y deja un error en el log. |
| **Role** *(solo standalone)* | Rol personalizado: `name`, `slug` único, `permissions` (JSON `string[]`), `active`. |

### 12.2 Relaciones clave

```
Category 1─N Product          Category 1─N Category (parent/children, un nivel)
Category 1─N DailyInventory    Product  1─N StockMovement
Product  1─N DailyInventoryItem
DailyInventory 1─N DailyInventoryItem   (onDelete: Cascade)
Role     1─N User              (customRole; solo standalone)
```

### 12.3 Reglas de persistencia (destacadas)

1. **`currentStock` solo cambia dentro de una transacción** que también crea el
   `StockMovement`. Nunca se toca el stock sin registro del movimiento.
   Leer, validar y escribir ocurre en la misma transacción, que empieza tomando el turno de
   escritura (`src/lib/write-tx.ts`): dos salidas simultáneas no dejan el stock en negativo y
   una jornada no se cierra, reabre o descarta dos veces. La auditoría de estas operaciones va
   en la misma transacción. Si la base está ocupada se reintenta hasta 4 veces.
   Las cantidades tienen **precisión única de 3 decimales** (`src/lib/quantity.ts`): 1 gramo en
   kilos o 1 mililitro en litros. Se redondean al entrar, al sumar y al guardar. Un tercio se
   guarda como 0.333: tres salidas de 1/3 dejan 0.001, que el siguiente conteo corrige.
   Un doble toque o un reintento de red no registra dos veces un movimiento: el formulario envía
   una clave por envío (`idempotencyKey`) y el id del movimiento se deriva de ella
   (`src/lib/idempotency.ts`). La respuesta repetida es 200 en vez de 201.
   Los filtros por fecha (movimientos, auditoría, reportes) usan jornadas de 6:00 a 5:59 con
   `businessRangeFilter` de `src/lib/dates.ts`; nunca `T23:59:59`.
   `node scripts/reconcile-stock.mjs` compara el stock con la suma de movimientos y lista
   descuadrados y negativos. Es de solo lectura: corregir es decisión de una persona, con un
   ajuste desde la aplicación.
2. En **modo integrated** no hay tabla de usuarios: `userId`/`userName` en los movimientos
   son *strings* copiados del JWT (no claves foráneas).
3. El `slug` de una categoría es **estable**: se genera una vez al crear y no cambia aunque
   se renombre (es la clave del contrato de permisos con Nómina).
4. Idempotencia del inventario diario vía `@@unique([dailyInventoryItemId, source])` y
   `@@unique([date, categoryId])`.

### 12.4 Migraciones

- **Local:** `npx prisma db push` + `npx prisma generate`.
- **Producción / alta de cliente:** `scripts/provision-client.mjs` genera el SQL con
  `prisma migrate diff --from-empty` y lo aplica con `scripts/apply-turso-sql.mjs`, luego
  corre el seed inicial.
- **Clientes ya en marcha:** scripts idempotentes `prisma/turso-migrate-*.mjs`, siempre **antes**
  de desplegar el código que los necesita. Cada uno documenta su reversa en la cabecera.
  `turso-migrate-login-throttle.mjs` crea `LoginThrottle` (solo hace falta en standalone).
  `turso-migrate-indices.mjs` cambia los índices de movimientos y jornadas (`--revertir` los deja
  como estaban); el código funciona sin ella, solo más lento.

### 12.5 Rendimiento e índices

Medido en local con 2 000 productos y 500 000 movimientos (`scripts/perf/`), build de producción.
Milisegundos en la mediana. No incluye el viaje de red a Turso.

| Pantalla | Antes | Después |
|---|---|---|
| Inventario diario | 918 | 84 |
| Reporte completo (API) | 3 430 | 309 |
| Reporte del mes (API) | 299 | 177 |
| Auditoría | 251 | 80 |
| Productos | 146 | 99 |
| Movimientos | 132 | 72 |
| Alertas | 112 | 51 |
| Panel | 58 | 37 |

| Índice | Consulta que lo justifica | Antes | Después |
|---|---|---|---|
| `StockMovement(productId, createdAt, source, type, quantity)` | stock de apertura de una jornada | 1 246 ms | 10 ms |
| (el mismo) | movimientos del día de una jornada | 1 193 ms | 12 ms |
| (el mismo) | sumas del reporte completo | 5 634 ms | 509 ms |
| `DailyInventoryItem(productId)` | jornadas de un producto | 78,7 ms | 0,1 ms |

Se retiran `StockMovement(productId)` y `DailyInventoryItem(dailyInventoryId)`: otro índice empieza
por la misma columna.

Reglas para no perderlo: las sumas y los filtros van en SQL; una pantalla pide con `select` solo lo
que usa, porque todo viaja al navegador; y en una transacción se escribe en bloque (`createMany`,
`bulkUpdate` de `src/lib/bulk-update.ts`), nunca una consulta por producto. Cerrar 89 productos
pasó de 279 consultas a 15 y abrirlos de 101 a 13; lo vigila `daily-bulk.db.test.ts`.

Productos, Movimientos e Inventario diario siguen enviando el catálogo completo: con 2 000
productos responden en menos de 100 ms, así que paginarlos no se justifica todavía.

## 13. Módulos principales

### 13.1 Autenticación (`src/lib/auth.ts`, `auth.config.ts`, `proxy.ts`)

`auth.config.ts` es la configuración *edge-safe* (solo callbacks JWT). `auth.ts` añade en
standalone el provider `Credentials` (`login.ts`: límite de intentos y bcrypt) y **re-resuelve los permisos desde la BD en
cada request**, de modo que un cambio de rol/overrides aplica **sin re-login**. En
integrated, los permisos llegan firmados en el JWT de Nómina.

### 13.2 Configuración y feature flags (`config.ts`)

Objeto `config` con `authMode`, `brand.{name, logoUrl}` y
`features.{userManagement, cocktails, dailyInventory}`. `userManagement` está acoplado
**intencionalmente** a `authMode === "standalone"`.

### 13.3 API routes (`src/app/api/`)

| Ruta | Métodos | Permiso |
|---|---|---|
| `/api/products` + `/[id]` | GET, POST, PUT, DELETE | crear/editar/eliminar/borrado permanente según clave |
| `/api/categories` + `/[id]` | GET, POST, PUT, DELETE | `canManageCategories` |
| `/api/movements` | GET, POST | `canDoStockCount` (+`canAdjustStock` para ajustes) |
| `/api/movements/[id]` | PATCH, DELETE | `canEditMovements` (solo movimientos manuales) |
| `/api/daily-inventory` + `/[id]` | GET, POST, PATCH, DELETE | `canDoStockCount` / `canReopenDailyInventory` + flag `dailyInventory` |
| `/api/alerts` + `/shopping-list` | GET | acceso |
| `/api/reports` | GET | `canViewReports` |
| `/api/health` | GET | pública (solo dice si la base responde) |
| `/api/cron/audit-purge` | GET | secreto `CRON_SECRET` (Vercel Cron) |
| `/api/inventory-permissions` | GET | rol administrativo (sync con Nómina) |
| `/api/upload` | POST | subida de imagen (Vercel Blob) |
| `/api/profile` | GET, PUT | solo standalone |
| `/api/admin/users` + `/roles` (+`/[id]`) | GET, POST, PUT, DELETE | `canManageUsers` (standalone) |

> **Regla no negociable:** cada API route verifica permisos explícitamente al inicio,
> antes de tocar la BD. El middleware **no** protege las llamadas directas a `/api`.

### 13.4 Lógica de negocio (`src/lib/`)

`permissions.ts` (claves `INV` y helpers), `roles.ts` (catálogo, roles base y resolución
efectiva), `permission-registry.ts` (sync con Nómina), `bottle.ts` (control por botella),
`audit.ts` (registro y purga), `dates.ts` (jornada en la zona horaria del negocio:
`businessToday`, `toBusinessDate`, `businessDayRange`), `alert-data.ts` (datos de
alertas/lista de compras), `blob.ts`, `slug.ts`, `category-order.ts`, `numeric.ts`,
`utils.ts`.

## 14. Funcionalidades, una por una

### 14.1 Dashboard (`/`)
Tarjetas de resumen (productos activos, alertas de stock, entradas y salidas del día),
lista de productos bajo mínimo y movimientos recientes.

![Dashboard: tarjetas de resumen, stock bajo mínimo y movimientos recientes](docs/img/dashboard.png)

### 14.2 Productos (`/productos`)
Listado con **búsqueda por nombre**, **filtro por categoría** y **filtro por estado**
(Todos / Activos / Inactivos), contador de resultados y **paginación** en cliente. Los
filtros y la página activa **persisten** (se conservan al navegar a un producto y volver).
Estado de stock por fila (En stock / Bajo mínimo / Sin stock) y acciones rápidas
(editar / activar-desactivar / borrado permanente según permiso). Alta (`/productos/nuevo`) y
edición (`/productos/[id]/editar`) con imagen opcional (Vercel Blob). Un producto define su
`unit`, `minStock` y categoría.

### 14.3 Movimientos (`/movimientos`)
Registro de **entradas, salidas y ajustes** por producto, con historial paginable y
filtrable (`/movimientos/historial`). `ENTRY` suma, `EXIT` resta (valida stock
suficiente), `ADJUSTMENT` aplica un delta con signo (requiere `canAdjustStock`).

**Corrección de movimientos** (`canEditMovements`, clave `inventory:movements:edit`): en el
historial, cada movimiento **manual** (`source = null`) muestra dos acciones —**editar**
(cantidad y/o observaciones) y **eliminar** (revierte su efecto en el stock)— tanto en la
tabla de escritorio como en las tarjetas móviles. Ambas van por
`PATCH`/`DELETE /api/movements/[id]`, aplican el **delta** en la misma transacción que
actualiza el movimiento y quedan en auditoría (`movement.edit` / `movement.delete`). Reglas
en §17.1; guardas y errores en §18.

![Historial de movimientos: acciones de corregir y eliminar en el movimiento manual](docs/img/historial-acciones.png)

![Modal de corrección de un movimiento](docs/img/movimiento-editar.png)

### 14.4 Inventario diario (`/inventario-diario`) — *flag `dailyInventory`*
Conteo por **categoría raíz**. Flujo: seleccionar categoría → **abrir** jornada (conteo
inicial) → registrar movimientos durante el día → **cerrar** (conteo final, con
entradas/salidas no registradas y su motivo/hora) → opcionalmente **reabrir** (deja motivo).
Los conteos admiten **fracciones** (`1/2`, `7 1/2`, `0.5`; ver `parseCount` en el cliente).

Sobre una **jornada abierta** hay dos acciones adicionales gobernadas por la clave `:edit` de
la categoría (`canDailyCategory(user, slug, "edit")`, misma que reabrir; con fallback por rol
admin): **Editar conteo inicial** (vuelve al formulario de apertura para corregir) y
**Descartar jornada** (elimina la jornada y revierte lo que ajustó en el stock: la apertura y, si
fue reabierta, también su cierre; los movimientos manuales se conservan). Los productos que una
jornada posterior ya contó conservan su stock, porque viene de ese conteo. Responde **409** si
revertir el cierre dejaría un producto en negativo. En los licores la reserva se recalcula y el nivel queda
en el último contado. La vista de cierre muestra por producto
`Inicial · Entradas reg. · Salidas reg. · Entrada/Salida NR · Esperado · Conteo real`, donde
la columna **Esperado = inicial + entradas registradas − salidas registradas**. Cuentan los
movimientos **manuales** del día (`source = null`) de los tres tipos: `ENTRY` y los
**`ADJUSTMENT` positivos** suman como entrada, `EXIT` y los **`ADJUSTMENT` negativos** restan
como salida; **no** incluye las NR. El mismo criterio se aplica en los cuatro puntos que
calculan el esperado (page, cliente, `GET` y cierre). Los campos NR vacíos se autocalculan a
partir de la diferencia entre el conteo real y ese esperado (el sobrante se imputa a Entrada
NR y el faltante a Salida NR), de modo que no quede residual sin explicar.

Con el módulo de botella activo, los productos de la subcategoría bajo seguimiento se
registran por **nivel + reserva** (con botón "Mantener igual"). El formulario de cierre se
pre-llena con el **estado vivo del producto** (el snapshot del ítem solo como *fallback*),
de modo que cerrar "sin tocar" no revierte las entradas registradas durante el día. Si el
estado enviado cambia el stock, el cierre deja un `ADJUSTMENT` con el delta y
`source: daily_close_bottle`; al **recerrar** se **edita** ese movimiento en vez de
duplicarlo. En las subcategorías **Licores** y **Vinos** cada ítem numérico expone un indicador
booleano **`shotsCopeo`** (venta por copa), que se activa/desactiva al abrir o cerrar la
jornada y se persiste como marca informativa (no altera el stock).

![Inventario diario de una categoría (vista de conteo/apertura)](docs/img/inv-conteo.png)

### 14.5 Alertas (`/alertas`)
Dos grupos: productos numéricos con `currentStock <= minStock`, y —si el módulo de botella
está activo— productos embotellados que requieren reposición (regla de §17.3). Permite
copiar una **lista de compras**.

### 14.6 Reportes (`/reportes`) — permiso `canViewReports`
Reporte por período (**semana**, **quincena**, **mes**, **histórico**). Por producto: stock
inicial del período, entradas, salidas y stock actual. `stock_inicial = currentStock −
netDelta_del_período`.

![Reportes por período con filtros de categoría y estado](docs/img/reportes.png)

### 14.7 Auditoría (`/auditoria`) — permiso `canViewAudit`
Tabla filtrable (por acción, usuario, resultado, texto y rango de fechas) de las acciones
sensibles del sistema, con paginación. Retención de 6 meses.

### 14.8 Perfil (`/perfil`) — solo standalone
El usuario cambia su nombre de usuario y su contraseña.

### 14.9 Administración — solo standalone
- **Categorías** (`/admin/categorias`, `canManageCategories`): crear/editar categorías
  raíz y subcategorías; al crear una raíz se generan sus 5 claves de permiso.
- **Usuarios** (`/admin/usuarios`, `canManageUsers`): crear/editar usuarios; asignar rol
  base, rol personalizado y overrides (conceder/revocar) por permiso.
- **Roles** (`/admin/roles`, `canManageUsers`): definir roles personalizados como
  conjuntos nombrados de permisos.

![Alta de usuario: rol base, rol personalizado y permisos individuales (conceder/revocar)](docs/img/usuario-modal.png)

## 15. Roles, permisos y restricciones

### 15.1 Claves de permiso globales (13) — objeto `INV` en `permissions.ts`

| Clave | Helper | Acción |
|---|---|---|
| `inventory:view` | `canAccessInventory` | Acceder al inventario (dashboard, ver productos y alertas). |
| `inventory:products:create` | `canCreateProducts` | Crear productos. |
| `inventory:products:edit` | `canEditProducts` | Editar productos. |
| `inventory:products:delete` | `canDeleteProducts` | Activar/desactivar productos. |
| `inventory:products:hard_delete` | `canHardDeleteProducts` | Borrado permanente (solo sin historial). |
| `inventory:categories:manage` | `canManageCategories` | Crear/editar categorías. |
| `inventory:stock:count` | `canDoStockCount` | Registrar movimientos e inventario diario. |
| `inventory:stock:adjust` | `canAdjustStock` | Ajustes manuales (tipo `ADJUSTMENT`). |
| `inventory:movements:edit` | `canEditMovements` | Corregir o eliminar movimientos manuales ya registrados. |
| `inventory:daily:reopen` | `canReopenDailyInventory` | Reabrir inventario diario cerrado. |
| `inventory:reports:view` | `canViewReports` | Ver reportes. |
| `inventory:audit:view` | `canViewAudit` | Ver auditoría. |
| `inventory:users:manage` | `canManageUsers` | Gestionar usuarios y roles (standalone). |

> **Excepción de `canEditMovements`:** es el único helper con *fallback* por rol acotado.
> Concede si la clave está en `inventoryPermissions` y, si no, **solo** a `PROPRIETARY` y
> `SUPERADMIN`. El `ADMIN` depende de la clave —deliberado, para que Nómina (o la UI local
> de roles en standalone) pueda revocársela—. Ver §25 y
> `docs/nomina-spec-permiso-movements-edit.md`.

![Catálogo de permisos por grupo, con "Corregir movimientos" en Operación](docs/img/roles-permisos.png)

### 15.2 Claves por categoría de inventario diario

Cada **categoría raíz** genera 5 claves derivadas de su `slug`:
`inventory:daily:<slug>:{view|open|close|edit|history}`. Las subcategorías **heredan** el
permiso de su raíz. `canDailyCategory` decide así:

- **Modo integrado** (Nómina emite `inventoryPermissions`): la clave por categoría es la
  única fuente de verdad. **No hay fallback a claves globales** — `inventory:stock:count`
  habilita la pantalla de Movimientos, nunca concede categorías del inventario diario.
- **Modo standalone** (sin Nómina, no existen claves por categoría en el catálogo local):
  se concede por rol/clave global — PROPRIETARY/SUPERADMIN/ADMIN operan todas las
  categorías; para los demás `open`/`close` → `stock:count`, `edit`/reabrir →
  `daily:reopen`, `view` → `view`, `history` solo por clave granular.

### 15.3 Roles base y presets (`roles.ts`)

| Rol | Alcance |
|---|---|
| **SUPERADMIN** | Todos los permisos (a prueba de bloqueo: siempre obtiene el catálogo completo). |
| **ADMIN** | Opera el inventario: `view`, `stock:count`, `stock:adjust`, `movements:edit`, `daily:reopen`, `reports:view`, `products:delete` (activar/desactivar), `audit:view` (8 claves). **No** crea/edita productos, ni gestiona categorías o usuarios. |
| **EMPLOYEE** | `view`, `stock:count`. |

### 15.4 Resolución de permisos efectivos (standalone)

`resolveUserPermissions(user)`: usuario inactivo → sin permisos; SUPERADMIN → todo; fuente =
rol personalizado activo (reemplaza) o rol base; efectivos = **(fuente + `permsGrant`) −
`permsRevoke`**. En integrated, los permisos llegan firmados en `inventoryPermissions` del
JWT de Nómina (con *fallback* de compatibilidad a `view` + `stock:count` si el JWT solo trae
`inventoryAccess`).

### 15.5 Rol PROPRIETARY

Definido en **Nómina Xpress** (no en los roles base locales). Con acceso vigente al inventario
**puede todo**: `can()` le concede cualquier clave por su rol, también las que el catálogo de
Nómina no incluye (`inventory:products:hard_delete`). Quitarle una clave suelta en Nómina no lo
limita: se limita cambiándole el rol o quitándole el acceso. Las reglas de negocio siguen
aplicando: un producto con historial no se borra.

### 15.6 Credenciales demo (standalone)

| Rol | Usuario | Contraseña |
|---|---|---|
| SUPERADMIN | `superadmin` | `superadmin123` |
| ADMIN | `admin` | `admin123` |
| EMPLOYEE | `empleado` | `empleado123` |

## 16. Flujos de trabajo principales

### 16.1 Inicio de sesión
- **Standalone:** `/login` → provider `Credentials` (bcrypt) → JWT con permisos resueltos.
  Tras 5 fallos seguidos con el mismo usuario e IP (20 por usuario desde cualquier IP) el acceso
  se bloquea 15, 30 y luego 60 minutos. Un administrador lo libera en **Usuarios → Desbloquear**.
- **Integrated:** sin login propio; el middleware valida el JWT de Nómina. Sin sesión →
  redirige a `NOMINA_APP_URL/login`. Los cambios de permisos requieren **re-login**.

### 16.2 Registro de un movimiento
1. El usuario elige producto, tipo (`ENTRY`/`EXIT`/`ADJUSTMENT`) y cantidad.
2. La API valida permisos, existencia y estado del producto, y las reglas de stock.
3. En una transacción: crea el `StockMovement` y actualiza `currentStock`.

### 16.2.b Corrección o eliminación de un movimiento manual
1. Desde `/movimientos/historial`, sobre una fila con `source = null`.
2. La API valida `canEditMovements`, que el movimiento sea manual y que la **jornada del día
   del movimiento** (categoría raíz del producto) **no esté cerrada** (si lo está → 409:
   reabrir primero desde Inventario Diario).
3. Calcula el **delta** (`nueva − anterior`; en eliminación, `−anterior`), verifica que ni el
   stock ni la reserva queden negativos y aplica todo en una transacción.
4. Registra `movement.edit` / `movement.delete` en auditoría con el antes → después.

### 16.3 Jornada de inventario diario
1. Seleccionar categoría raíz accesible.
2. **Abrir**: conteo inicial = existencias al **inicio del día** (lo que quedó ayer). Se
   concilia contra el stock de inicio del día —`currentStock` menos los movimientos manuales
   (`source: null`) registrados desde el inicio del día de negocio, ver
   `src/lib/daily-opening.ts`— y ajusta con `source: daily_open_adjust` si difiere. No se
   concilia contra `currentStock`: un ingreso registrado antes de abrir se contaría doble en
   el esperado (o el ajuste lo borraría).
3. Registrar movimientos durante el día (opcional). **Esperado = inicial + todos los
   movimientos manuales del día**, registrados antes o después de abrir la jornada.
4. **Cerrar**: conteo final + entradas/salidas no registradas (con motivo y hora); se
   generan los movimientos `daily_nr_entry/exit/close_adjust`.
5. **Reabrir** (opcional): requiere `canReopenDailyInventory`; deja `reopenReason`.

### 16.4 Alta de un cliente nuevo (multi-cliente)
`scripts/provision-client.mjs <slug>` crea la BD Turso, aplica schema + seed e imprime un
checklist (proyecto Vercel, env vars, DNS, entrada en `clients/registry.json`, secret de
backup). Ver `docs/runbooks/releases-y-multicliente.md`.

## 17. Reglas de negocio

### 17.1 Stock y movimientos
- `ENTRY`: `quantity` positiva; incrementa `currentStock`.
- `EXIT`: `quantity` negativa; decrementa. **No** se permite dejar el stock por debajo de 0.
- `ADJUSTMENT`: delta con signo (positivo aumenta, negativo disminuye); requiere
  `canAdjustStock`. Un ajuste negativo tampoco puede dejar el stock por debajo de 0 (**400**).
- El `currentStock` y el `StockMovement` se escriben siempre juntos en una transacción.

**Corrección de movimientos manuales** (§14.3):
- Solo aplica a movimientos con `source = null` y tipo `ENTRY`/`EXIT`/`ADJUSTMENT`. Los
  auto-generados (cierres de jornada, apertura, ajuste de nivel) responden **400**: se
  corrigen desde su propio flujo.
- Se conserva el **signo por tipo**: `ENTRY` queda positivo, `EXIT` negativo y `ADJUSTMENT`
  con el signo enviado. En productos de botella la cantidad se redondea a **entero**.
- El efecto se aplica por **delta**, nunca recalculando: `stock += (nueva − anterior)`; al
  eliminar, `stock −= anterior`. Ni el stock ni la reserva pueden quedar negativos.
- En productos de botella la corrección mueve **solo la reserva** (y `currentStock` se
  recalcula con `bottleStock`); el nivel de la botella abierta se corrige con "Ajuste Nivel".
  Un `ADJUSTMENT` manual sobre un producto de botella no es corregible (400).
- Si la **jornada del día del movimiento** está cerrada, la corrección se bloquea (**409**)
  hasta reabrirla: el cierre debe seguir siendo una foto consistente.

### 17.2 Control por nivel de botella (módulo opcional)
Aplica solo a productos cuya subcategoría tiene el slug bajo seguimiento
(`BOTTLE_TRACKING_SLUGS`, hoy `cocteles`) y solo con el flag `cocktails` activo
(`isBottleTrackedSlug`).

- **Stock disponible** = `reserveBottles` + 1 si hay botella abierta con contenido
  (`bottleLevel != null`). `bottleStock(level, reserve)`.
- Niveles ordenados: `full`(5) > `three_quarters`(4) > `half`(3) > `quarter`(2) >
  `almost_empty`(1).
- **Vaciar** la botella abierta: si hay reserva, destapa una nueva (`reserve−1`, nivel
  `full`); si no, queda sin botella abierta (`null`, stock 0). `emptyOpenBottle(reserve)`.
- `ENTRY`/`EXIT` mueven la **reserva** (enteros positivos); `EXIT` valida reserva suficiente.
- `Ajuste Nivel` (`BOTTLE_ADJUST`) recalcula `currentStock` y persiste como `StockMovement`
  de tipo `ADJUSTMENT` con `source: bottle_adjust`.

![Control por nivel de botella (semáforo) y botellas en reserva](docs/img/bottle.png)

**Indicador shots/copeo** (`SHOTS_COPEO_SLUGS = ["licores", "vinos"]`, `isShotsCopeoTrackedSlug`):
booleano por producto en esas subcategorías, marcado al abrir/cerrar la jornada. Es una marca
informativa (venta por copa/trago); **no** genera movimientos ni modifica `currentStock`.
Distinto y complementario del control por nivel de botella de la subcategoría `cocteles`.

### 17.3 Alerta de reposición de botella (`needsRestock`)
Un producto embotellado requiere compra cuando:

```
orden(bottleLevel) <= orden(alertBottleLevel ?? "almost_empty")   Y   (reserveBottles ?? 0) === 0
```

Con ≥1 botella en reserva **no** alerta. Un producto sin nivel registrado (`null`) nunca alerta.

### 17.4 Inventario diario
- Una jornada por `(fecha, categoría)`.
- **Esperado** = inicial + entradas registradas − salidas registradas, contando los
  movimientos manuales del día: `ENTRY` y `ADJUSTMENT` positivo suman; `EXIT` y `ADJUSTMENT`
  negativo restan. Las NR no entran en el esperado (se imputan al cerrar).
- En la **apertura**, los ítems de botella solo guardan snapshot de nivel/reserva (no generan
  `StockMovement`). En el **cierre**, si el estado enviado cambia el stock, se registra un
  `ADJUSTMENT` con el delta y `source: daily_close_bottle`; al recerrar ese movimiento se
  **edita** (idempotencia, igual que en los ítems numéricos). Ningún cambio de stock queda
  sin rastro.
- **Jornada pasada con otra posterior (RN-I09):** el conteo más reciente manda. Abrir, corregir el
  conteo inicial, cerrar, reabrir y volver a cerrar, o descartar una jornada de un día anterior
  arregla su historial, pero **no cambia el stock** de los productos que una jornada posterior ya
  contó. La diferencia se compensa en esa jornada: en su ajuste de apertura o, si es un licor por
  botella, en el de su cierre (`src/lib/later-dailies.ts`). Un licor solo se considera contado
  cuando la jornada posterior se cerró. Los productos sin conteo posterior sí quedan en el corregido.
- **Conteo inicial sin negativos (RN-I10):** abrir o corregir el conteo inicial responde **409** y
  no guarda nada si algún producto quedaría en negativo (`src/lib/negative-count.ts`). No aplica a
  lo que una jornada posterior ya contó, y subir un conteo se admite aunque el stock ya viniera en
  negativo. En una jornada **reabierta** el stock viene del conteo final: corregir el inicial no lo
  mueve, se compensa en `daily_close_adjust` y se recalcula al volver a cerrar.
- El formulario de cierre pre-llena las botellas con el **estado vivo del producto**, no con
  el snapshot de la apertura.

### 17.5 Auditoría
Retención de **180 días** (6 meses); ver §21.

## 18. Validaciones importantes

- **Movimientos** (`/api/movements`): `productId` y `type` requeridos; `type` en el conjunto
  válido; producto existente y activo; cantidad > 0 para entrada/salida de botella; stock
  suficiente en `EXIT` numérico; reserva suficiente en `EXIT` de botella; `BOTTLE_ADJUST`
  solo para productos bajo seguimiento y `ADJUSTMENT` numérico solo para productos normales.
- **Corrección de movimientos** (`PATCH /api/movements/[id]`): hay que enviar `quantity`
  y/o `notes` (si no, 400); `quantity` debe ser un número **finito y distinto de 0**;
  `notes` string o `null`. Guardas adicionales: movimiento manual (400 si es auto-generado),
  jornada del día no cerrada (409) y stock/reserva resultantes ≥ 0 (400).
- **Inventario diario**: `date` con formato `YYYY-MM-DD`; conteos numéricos ≥ 0 que **admiten
  fracciones** (`parseCount` acepta `1/2`, `7 1/2`, `0.5`; vacío/NaN → null, negativos → 0);
  `bottleLevel` (si viene) debe ser una clave válida; `reserveBottles` entero ≥ 0.
- **Permisos**: cada clave se valida contra `inventoryPermissions`; los helpers reciben el
  objeto `session.user`.
- **Roles/permisos** (`roles.ts`): `sanitizePermissionKeys` filtra claves inválidas y
  duplicados; `parsePermissionsJson` tolera JSON corrupto.
- **Entradas numéricas** (`numeric.ts`): `sanitizeNumericInput` limpia la entrada del usuario.

## 19. Manejo de errores

- Las API routes responden con códigos HTTP explícitos: `400` (datos inválidos), `401` (sin
  sesión), `403` (sin permiso o feature desactivada), `404` (no encontrado), `409`
  (conflicto de estado — p. ej. corregir un movimiento con la jornada cerrada), `201` (creado).
- El cliente muestra los errores con *toasts* (`sonner`), leyendo el campo `error`.
- **La auditoría nunca rompe la operación** (salvo en productos, categorías, perfil,
  usuarios, roles, jornadas y corrección de movimientos, que la escriben en la misma transacción con `auditInTx`: sin rastro
  no hay cambio): si falla el registro, hace `console.error` y la
  operación principal continúa (`audit.ts`).
- El **webhook de sincronización con Nómina** es *best-effort*: si Nómina no responde, no
  falla la creación de la categoría.
- Middleware: sin sesión → login; con sesión pero sin acceso → `/unauthorized`.

## 20. Seguridad

1. **`NEXTAUTH_SECRET`** idéntico al de Nómina Xpress en modo integrated, y único por cliente
   en standalone (reutilizarlo rompería el aislamiento de sesiones).
2. **Contraseñas** (standalone) hasheadas con bcrypt (coste 12) y de 10 caracteres como mínimo
   (`password.ts`); las anteriores más cortas siguen entrando hasta que se cambien. El login
   compara con bcrypt aunque el usuario no exista, para no revelarlo por el tiempo de respuesta,
   y el intento se cuenta **antes** de comparar, para que una ráfaga no evada el límite
   (`login-throttle.ts`). Cambiar la contraseña cierra las sesiones abiertas de ese usuario.
3. **Verificación de permisos en cada API route** (el middleware no cubre `/api`).
4. **Aislamiento por cliente:** base de datos, proyecto y secretos independientes; no hay
   datos compartidos entre clientes.
5. **Secretos fuera del código:** tokens de Turso y passphrase de backups en secrets
   (GitHub/Vercel), nunca en el repositorio, que es público: gitleaks lo revisa en cada PR
   (`docs/SECRETOS.md`). `clients/registry.json` no contiene secretos.
6. **Feature flags apagados cierran también la API** (no solo la UI): con `dailyInventory`
   OFF, `/api/daily-inventory*` responde 403.
7. Los cambios de permisos en integrated requieren **re-login** (el JWT se firma al iniciar
   sesión); en standalone aplican sin re-login.
8. **Content-Security-Policy con nonce** (`src/lib/csp.ts`): cada página recibe del proxy un
   nonce nuevo y solo corren los scripts que lo llevan. Sin `unsafe-inline` ni `unsafe-eval`
   en scripts. La API y los archivos reciben la política base desde `next.config.ts`; ninguna
   respuesta lleva dos políticas. Los estilos en línea siguen permitidos (Radix y sonner).

9. **Techo de delegación** (standalone, `src/lib/delegation.ts`): nadie otorga permisos ni roles
   que no tiene, nadie gestiona (editar, restablecer la clave, desactivar, desbloquear) a quien
   tiene más que él, y nadie se cambia a sí mismo el rol, el estado o los permisos. Siempre
   queda un SUPERADMIN activo, aunque dos se degraden a la vez.

10. **Subida de imágenes** (`src/lib/image-upload.ts`): el tipo sale de los primeros bytes del
    archivo (JPEG, PNG, WebP o GIF; SVG no), nunca del `Content-Type` declarado, y la lectura se
    corta al pasar de 5 MB.

11. **Matriz ruta × rol** (`src/test/route-matrix.ts`): cada método de cada ruta declara qué roles
    admite y la prueba lo comprueba en los dos modos, con un usuario sin sesión y uno desactivado.
    Una ruta sin declarar hace fallar el CI. Las páginas usan `requirePageSession()`.

### 20.1 Si Nómina no responde (modo integrated)

El inventario sigue abierto: el restaurante no debe parar porque Nómina se caiga. Cada consulta
espera como mucho 3 s y, tras un fallo, no se repite en 15 s. Vale lo último que Nómina respondió
sobre esa sesión y, si esa instancia no sabe nada de ella, lo que traía su JWT.

**Tope de 4 horas** (`OUTAGE_LIMIT_MS`), contadas desde que Nómina empezó a fallar para esa
sesión. Al cumplirse, la sesión queda sin acceso ni permisos y se muestra «Nómina no responde».
No se cierra: en cuanto Nómina contesta, el usuario sigue sin volver a entrar. El inicio de la
falla va en el JWT (`nominaFailingSince`) y en la memoria de cada instancia; cuenta el más antiguo.

**Riesgo aceptado:** durante esas 4 h puede seguir entrando alguien a quien se desactivó o se le
quitó un permiso, si la instancia que lo atiende no alcanzó a saberlo. A cambio, una caída de más
de 4 h también detiene el inventario. Quien entre por primera vez en la caída cuenta desde ahí.

## 21. Auditabilidad y trazabilidad

- Módulo `src/lib/audit.ts` + tabla `AuditLog` + panel `/auditoria`.
- Acciones registradas: `daily.open`, `daily.close`, `daily.reopen`, `daily.edit`,
  `movement.edit`, `movement.delete`, `category.create`, `user.create`, `user.edit`, `role.create`,
  `role.edit`, `role.delete`, `auth.login_failed`, `auth.unlock`,
  `category.permissions.autocreate`, `access.denied`.
- Cada registro guarda acción, tipo/ID de entidad, categoría, usuario, resumen legible y
  resultado (`success`/`denied`).
- **Retención 6 meses (180 días)**: la tarea `/api/cron/audit-purge` (`vercel.json`) borra lo
  vencido el día 1 de cada mes y deja un registro `audit.purge`. Exige `CRON_SECRET` y no acepta
  parámetros. Sin esa variable no se borra nada: la tabla crece y el arranque lo avisa.
- **Trazabilidad de stock:** cada `StockMovement` guarda `userId`/`userName` y, si proviene
  del inventario diario, `dailyInventoryItemId` + `source`.

### 21.0 Salud y monitor externo

`GET /api/health` responde `{"status":"ok"}` (200) si la base contesta en 5 s, o
`{"status":"error"}` (503) si no. Es pública y no dice nada más. No comprueba Nómina: si solo cae
Nómina, el inventario sigue funcionando para quien ya entró.

El monitor se configura una vez por cliente, en un servicio externo (UptimeRobot o Better Stack,
los dos con plan gratuito): tipo HTTP(s), dirección `https://<dominio>/api/health`, cada 5 minutos,
alerta si el estado no es 200, con aviso al correo o al teléfono de quien responde. Si el servicio
permite buscar una palabra, exigir `"ok"`.

### 21.1 Errores con código

Un error inesperado muestra a la persona un código. En la API lo genera `apiRoute` (8 caracteres,
en `error` y `errorId` de la respuesta 500); en las pantallas es el `digest` de Next. Para
investigarlo, buscar ese código en Vercel → proyecto → Logs: la línea trae la ruta, el tipo de
error y dónde ocurrió. De los errores de la base no se guarda el mensaje, porque incluye los datos
enviados; en los demás se ocultan credenciales, correos y textos entre comillas.
En las pantallas Next escribe además su propia línea con el error original; Prisma usa
`errorFormat: "minimal"` para que esa línea no incluya los valores de la consulta.

## 22. Despliegue y producción

Ver `docs/runbooks/releases-y-multicliente.md` (fuente de verdad). Resumen:

- **Un solo código base (`main`) y una rama puntero por cliente.** `main` despliega solo al demo
  (`inventory-xpress-demo`). Cada cliente despliega desde su rama `client/<slug>`, sin código
  propio, que solo avanza por fast-forward desde `main`
  (`node scripts/promote-client.mjs <slug> --si`). Ningún cambio llega a un cliente sin pasar por
  demo y sin una promoción explícita. `scripts/check-client-branches.mjs` comprueba en el CI que
  ninguna rama de cliente haya divergido.
- **Migraciones:** workflow manual `migrate-db.yml`, un cliente a la vez, con respaldo previo y
  aprobación. Va antes que el código. Pasos en el runbook.
- **Incidentes:** `docs/INCIDENTES.md`.
- **Feature flags por cliente:** `NEXT_PUBLIC_FEATURE_COCKTAILS` y
  `NEXT_PUBLIC_FEATURE_DAILY_INV` OFF por defecto; cada proyecto Vercel los enciende si
  aplica. Cambiarlos requiere rebuild.
- **Alta de cliente:** `scripts/provision-client.mjs` + checklist (proyecto Vercel, env
  vars, CNAME/DNS, `clients/registry.json`, secret `TURSO_TOKEN_<SLUG>`).
- **Backups** (ver `docs/BACKUP.md`): workflow `backup-db.yml` diario (08:00 UTC, 3:00 a. m. en
  Colombia), dump SQL cifrado con GPG/AES-256 por cliente y prueba de integridad automática. Las
  copias se guardan en el repositorio privado `Inventory-Xpress-Backups`: 90 días de diarias y la
  primera de cada mes por 12 meses. Avisa ante un fallo y también si dejan de llegar. Secrets:
  `DB_TARGETS`, `BACKUP_GPG_PASSPHRASE` y `BACKUP_REPO_KEY`.

## 23. Mantenimiento

- Tras cambiar `schema.prisma`: `npx prisma db push` (local) + `npx prisma generate`. No
  editar `src/generated/prisma/` a mano.
- Al crear una categoría raíz nueva se generan sus 5 claves de permiso; en integrated hay que
  registrarlas/asignarlas en Nómina (ver `docs/NOMINA-SYNC-PERMISOS-CATEGORIAS.md`) y los
  usuarios deben re-loguear.
- La **passphrase de backups** es irrecuperable si se pierde: guárdela en un gestor de
  contraseñas. Dos veces al año, y antes de un cambio grande, haga el
  simulacro de restauración (`docs/BACKUP.md`).
- **Lint/tipos:** `pnpm lint` y `pnpm build` (que corre `scripts/verify-client-flags.mjs` +
  `prisma generate` + `next build`; el primer paso falla el build si es una rama de cliente
  y sus feature flags no coinciden con `clients/registry.json`).
- **CI:** `.github/workflows/ci.yml` corre en cada PR y push a `main` `tsc`, ESLint (0 errores),
  `pnpm test` (Vitest), `pnpm build` y `pnpm audit --prod --audit-level critical`, sin secretos.
- **Antes de promover a un cliente:** correr las baterías E2E de §11.2 contra el dev server
  en standalone (`e2e-full-suite` como regresión y la batería de la función tocada).
- **Documentación:** al añadir una funcionalidad, actualizar este documento, el
  [MANUAL_DE_USUARIO.md](MANUAL_DE_USUARIO.md) y, si cambia la arquitectura, `CLAUDE.md`.

## 24. Recomendaciones para futuros desarrolladores

- **Respeta las reglas no negociables** de `CLAUDE.md`: transacción stock+movimiento;
  TypeScript strict sin `any`; verificar permisos en cada API route; secreto idéntico en
  integrated; middleware en `src/proxy.ts`; URL de BD en `prisma.config.ts`.
- La diferencia entre clientes debe ser **configuración**, no código. Si dos clientes
  necesitaran fuentes distintas, el diseño está mal.
- **No hagas `fetch` desde Server Components** a API routes propias; usa Prisma directo.
- **Autoriza por permiso efectivo**, no por rol literal.
- Los **feature flags nuevos** deben cortar en las 3 capas (navegación, ruta, API).
- El `slug` de categoría es la clave del contrato de permisos: **no** cambiarlo al renombrar.
- Verificar con `pnpm test` (§11.1), `pnpm build` y `pnpm lint`; el CI exige los tres. Al añadir
  una función con reglas de stock, deje su caso en las pruebas de integración `*.db.test.ts`
  como regresión permanente.

## 25. Limitaciones actuales

- **Baterías de `prisma/` (§11.2) manuales:** exigen dev server en standalone y BD local
  sembrada. El CI corre Vitest (§11.1) y las pruebas de navegador (§11.1.b).
- **Los cambios de permisos en integrado exigen re-login:** la clave
  `inventory:movements:edit` ya la emite Nómina Xpress (desde el 2026-07-26), pero un `ADMIN`
  que no haya vuelto a iniciar sesión seguirá sin ver "Corregir movimientos" hasta que su JWT
  se renueve.
- **La corrección de movimientos no reabre jornadas:** con la jornada del día cerrada hay que
  reabrirla manualmente antes de corregir (respuesta 409).
- El control por botella aplica **solo** a la subcategoría con slug `cocteles`
  (`BOTTLE_TRACKING_SLUGS`); depende de que ese slug sea estable y no es configurable por
  cliente todavía.
- El backup **no** respalda imágenes de producto (Vercel Blob), solo bases de datos.
- El stock de un producto numérico solo puede quedar **negativo al descartar** una jornada que
  nunca se cerró, si la apertura lo había subido y ya hubo salidas. No se bloquea porque sirve para
  deshacer una apertura equivocada; volver a abrirla exige un conteo que alcance (RN-I10).
- Cambiar feature flags requiere **rebuild** (no es runtime puro).

## 26. Posibles mejoras futuras

- Hacer configurable por cliente el conjunto de subcategorías con control por botella
  (hoy fijo en `cocteles`).
- Incluir en el respaldo las imágenes de producto.
- Panel de administración del registro de clientes.

## 27. Inconsistencias detectadas

Detectadas durante la revisión de la documentación y del código (estado a 2026-07):

| # | Inconsistencia | Estado |
|---|---|---|
| 1 | `README.md` era el boilerplate de `create-next-app` (puerto 3000, `app/page.tsx`, npm/yarn/bun): no describía el proyecto. | **Corregido**: README reescrito. |
| 2 | `CLAUDE.md` §Permisos describía una API inexistente (`canManageProducts(role)`, `canDoStockCount(role, access)`). | **Corregido**: actualizado a la API real de 12 claves. |
| 3 | `docs/GUIA_PERMISOS_GRANULARES.md` y `docs/NOMINA-SYNC-PERMISOS-CATEGORIAS.md` decían "10 claves"; el código tiene **12** (`products:hard_delete`, `audit:view`). | **Corregido**: ambos documentos actualizados; la guía quedó marcada como histórica. |
| 4 | El módulo de control por botella evolucionó más allá de su spec de diseño (movimientos `ENTRY`/`EXIT`/`BOTTLE_ADJUST`, "Vaciar", `bottleStock`). | **Documentado**: los specs quedan como registro histórico; este documento refleja el código real. |
| 5 | `clients/registry.json` marcaba `cucina-dei-fiori` como `active: false` (aprovisionamiento de su BD pendiente), mientras la doc de backups lo usaba como ejemplo activo. | **Resuelto**: el cliente ya está `active: true` en el registro. |
| 6 | Los diccionarios `ACTION_LABEL`/`ACTION_BADGE` de `/auditoria` no incluían `movement.edit` ni `movement.delete` (registradas en `PATCH`/`DELETE` de `/api/movements/[id]`): se mostraban con la clave cruda y no aparecían en el filtro por acción. | **Corregido**: ambas claves añadidas a los dos diccionarios. |
| 7 | El encabezado de `prisma/e2e-full-suite.ts` indicaba ejecutarlo como `prisma/_e2e-full-suite.ts` (nombre con guion bajo que ya no existe). | **Corregido**: comentario actualizado al nombre real. |

Si detecta nuevas discrepancias entre este documento y el código, prevalece el **código en
`main`**; actualice este documento en el mismo cambio.
