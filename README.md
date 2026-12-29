# Inventory Xpress

[![CI](https://github.com/Camilo1408/Inventory-Xpress/actions/workflows/ci.yml/badge.svg)](https://github.com/Camilo1408/Inventory-Xpress/actions/workflows/ci.yml)
[![Licencia: PolyForm Noncommercial 1.0.0](https://img.shields.io/badge/licencia-PolyForm%20Noncommercial%201.0.0-blue)](LICENSE.md)

Sistema web para saber qué hay en stock, cuánto queda y quién lo movió. Sirve para tiendas,
bodegas, farmacias, bares, restaurantes y cualquier negocio que maneje insumos o productos.

**[Abrir la demo](https://inventory-xpress-demo.vercel.app)** ·
[Manual de usuario](MANUAL_DE_USUARIO.md) ·
[Documentación técnica](DOCUMENTACION_COMPLETA_DEL_PROYECTO.md) ·
[Licencia](#licencia)

![Dashboard con productos activos, alertas de stock y movimientos recientes](docs/img/dashboard.png)

## Demostración

La [demo en línea](https://inventory-xpress-demo.vercel.app) pide usuario y contraseña. Para probar
el sistema completo por tu cuenta, [instálalo en local](#instalación-local): los datos iniciales
crean un usuario de prueba por cada rol.

| Conteo del día | Lista de compras |
|---|---|
| ![Jornada abierta con conteo inicial, entradas, salidas y stock esperado](docs/img/inv-jornada-abierta.png) | ![Productos bajo mínimo con la cantidad que se debe pedir](docs/img/alertas.png) |
| **Productos** | **Nivel de botella (opcional)** |
| ![Listado de productos con su stock, mínimo y estado](docs/img/productos.png) | ![Licores registrados por nivel de botella y unidades en reserva](docs/img/bottle.png) |

También funciona en el celular:

<p>
  <img src="docs/img/movil-dashboard.png" alt="Dashboard en el celular" width="220">
  <img src="docs/img/movil-inv-conteo.png" alt="Conteo diario en el celular" width="220">
  <img src="docs/img/movil-productos.png" alt="Productos en el celular" width="220">
</p>

## Qué hace

- **Productos y categorías:** catálogo con categorías y subcategorías propias, foto, unidad de medida y stock mínimo.
- **Movimientos:** entradas, salidas y ajustes con autor y fecha. Los manuales se pueden corregir o eliminar, y el stock se recalcula.
- **Inventario diario:** conteo al abrir y al cerrar cada área. Compara lo contado con lo esperado y deja registradas las diferencias.
- **Alertas:** productos en su mínimo o por debajo, con una lista de compras para copiar.
- **Reportes:** stock inicial, entradas, salidas y stock actual por semana, quincena, mes o histórico.
- **Usuarios y permisos:** roles base, roles personalizados y permisos por persona, también por categoría del inventario diario.
- **Auditoría:** registro de las acciones sensibles, con seis meses de retención.
- **Nivel de botella (opcional):** para licores que no se cuentan por unidad exacta. Se marca el nivel de la botella abierta y las que hay en reserva.

No incluye punto de venta, facturación, contabilidad ni recetas.

## Modos de uso

| Modo | Inicio de sesión | Cuándo usarlo |
|---|---|---|
| `standalone` | Propio, con usuarios y roles administrados en la aplicación | El negocio solo necesita el inventario |
| `integrated` | El de [Nómina Xpress](https://github.com/Camilo1408/Nomina-Xpress), que también define los permisos | El negocio ya usa Nómina Xpress y quiere una sola cuenta por persona |

El modo se elige con la variable `AUTH_MODE`. Cada negocio tiene su propio despliegue y su propia
base de datos; el código es el mismo para todos.

Hay dos funciones que se activan por instalación y vienen apagadas:

| Variable | Qué activa |
|---|---|
| `NEXT_PUBLIC_FEATURE_DAILY_INV=true` | Inventario diario |
| `NEXT_PUBLIC_FEATURE_COCKTAILS=true` | Control por nivel de botella |

## Tecnologías

| Área | Herramientas |
|---|---|
| Aplicación | Next.js 16 (App Router), React 19, TypeScript estricto |
| Interfaz | Tailwind CSS v4, shadcn/ui, Radix |
| Datos | Prisma 7, SQLite en local y Turso (libSQL) en producción |
| Sesión y validación | NextAuth v5, bcrypt, Zod |
| Imágenes | Vercel Blob |
| Pruebas | Vitest, fast-check, Playwright, Stryker |
| Despliegue | Vercel y GitHub Actions |

## Instalación local

Necesitas Node.js 20 o superior y [pnpm](https://pnpm.io).

```bash
git clone https://github.com/Camilo1408/Inventory-Xpress.git
cd Inventory-Xpress
pnpm install                      # instalar dependencias
cp .env.example .env              # configurar variables
npx prisma generate               # generar el cliente Prisma
npx prisma db push                # crear la base de datos local (SQLite)
pnpm seed                         # categorías y usuarios de prueba
pnpm dev --port 3001              # http://localhost:3001
```

Antes de arrancar, cambia `NEXTAUTH_SECRET` en `.env` y activa ahí las funciones opcionales que
quieras probar.

### Usuarios de prueba

Solo para la instalación local. Cámbialos antes de usar el sistema con datos reales.

| Rol | Usuario | Contraseña | Acceso |
|-----|---------|-----------|--------|
| SUPERADMIN | `superadmin` | `superadmin123` | Completo |
| ADMIN | `admin` | `admin123` | Todo excepto crear o editar productos y categorías, y gestionar usuarios |
| EMPLOYEE | `empleado` | `empleado123` | Inventario diario, movimientos, consulta de productos y alertas |

## Comandos

| Comando | Descripción |
|---------|-------------|
| `pnpm dev --port 3001` | Servidor de desarrollo; el puerto debe coincidir con `NEXTAUTH_URL` |
| `pnpm build` | Build de producción |
| `pnpm start` | Servir el build de producción |
| `pnpm lint` | ESLint |
| `pnpm test` | Pruebas unitarias y de integración contra una SQLite real |
| `pnpm test:e2e` | Pruebas de navegador (requiere `pnpm build` antes) |
| `pnpm test:coverage` | Pruebas con cobertura |
| `pnpm test:mutation` | Pruebas de mutación sobre stock, jornada, fechas y permisos |

El CI corre tipos, lint, pruebas, build, navegador, la integración con Nómina Xpress y una
búsqueda de secretos en cada pull request.

## Documentación

| Documento | Contenido |
|-----------|-----------|
| [Manual de usuario](MANUAL_DE_USUARIO.md) | Cada pantalla, paso a paso |
| [Documentación técnica](DOCUMENTACION_COMPLETA_DEL_PROYECTO.md) | Arquitectura, base de datos, permisos, reglas de negocio y despliegue |
| [Índice de `docs/`](docs/README.md) | Copias de seguridad, incidentes, versiones e integración con Nómina |

## Licencia

[PolyForm Noncommercial 1.0.0](LICENSE.md). Copyright 2026 Camilo1408.

El código está a la vista, pero no es *open source* en el sentido de la OSI, porque la licencia
limita el uso comercial.

- **Puedes** usarlo, estudiarlo, modificarlo y compartirlo sin fines comerciales: para aprender, en proyectos personales, o en instituciones educativas, entidades públicas y organizaciones benéficas.
- **Al compartirlo**, incluye la licencia y su línea `Required Notice`.
- **No puedes** venderlo, ofrecerlo como servicio de pago ni usarlo para operar un negocio con ánimo de lucro sin un permiso aparte.

Para pedir un permiso comercial, [abre un issue](https://github.com/Camilo1408/Inventory-Xpress/issues).
Este resumen es orientativo; el texto que vale es el de [LICENSE.md](LICENSE.md). Las dependencias
conservan sus propias licencias.
