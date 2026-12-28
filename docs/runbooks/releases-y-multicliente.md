# Runbook: Releases y modelo multi-cliente

Inventory Xpress se despliega **una instancia por cliente**, todas desde el mismo código
(`main`). La diferencia entre clientes es **configuración** (env vars + feature flags),
nunca código.

> **Cutover ejecutado el 05/11/2026.** `client/cucina-dei-fiori` existe en el remoto (se
> promovió hasta `c9d786f`, el merge del PR #17) y el proyecto Vercel `inventory-xpress-fiori`
> tiene esa rama como Production Branch. Desde entonces, **un merge a `main` ya no llega a
> producción de Fiori**: solo la promoción de la rama puntero la actualiza. La configuración
> de Vercel no está versionada; si dudas del estado, compáralo con la tabla de
> [Configuración de Vercel por proyecto](#configuración-de-vercel-por-proyecto) y corre
> `node scripts/check-client-branches.mjs`.

## Modelo: ramas puntero

| Rama | Qué es | Quién despliega desde ella |
|---|---|---|
| `main` | Única rama de desarrollo. Todo PR mergea aquí. | `inventory-xpress-demo` (auto-deploy) |
| `client/<slug>` | **Puntero de release.** No lleva código propio: solo avanza por fast-forward desde `main`. | El proyecto Vercel de ese cliente |

Un cliente nunca recibe un cambio por mergear a `main`: lo recibe cuando alguien **promueve**
su rama puntero. Eso es lo que aísla a los clientes de un deploy roto.

**Las ramas de cliente no aceptan commits propios.** Si un cliente necesita algo distinto,
va detrás de un feature flag en `main`, no en su rama. `scripts/check-client-branches.mjs`
corre en CI y falla si alguna divergió.

## Flujo de release

```
feature branch → PR → merge a main → auto-deploy SOLO a demo → verificar → promover a cada cliente
```

1. **Trabajo normal:** rama desde `main`, PR, `pnpm lint` y `pnpm build` en verde, merge.
2. **El demo se despliega solo** en https://inventory-xpress-demo.vercel.app.
3. **Verificar en demo.** Ojo: el demo corre en `standalone` y Fiori en `integrated`; lo que
   dependa de permisos del JWT de Nómina no queda probado ahí.
4. **Promover a un cliente:**

   ```bash
   node scripts/promote-client.mjs cucina-dei-fiori        # simulación: muestra qué entra
   node scripts/promote-client.mjs cucina-dei-fiori --si   # ejecuta el fast-forward
   ```

   El script empuja el sha de `origin/main` al ref del cliente. Si la rama divergió, GitHub
   rechaza el push por no ser fast-forward: es la red de seguridad, no la saltes con `--force`.
5. **Verificar la producción del cliente** en su dominio.

### Rollback

En Vercel → proyecto del cliente → Deployments → **Instant Rollback** al deployment anterior.
El rollback es de Vercel, no de git: la rama puntero se queda donde está y se corrige en el
siguiente release.

Si el despliegue venía con una migración, no hace falta revertirla: el código anterior funciona
con los índices y tablas nuevos.

## Migraciones

La base se migra **antes** de promover el código que la necesita, con el workflow
`Migrar base de un cliente` (`migrate-db.yml`).

**Una sola vez, por cliente:** en GitHub → Settings → Environments, crear `migracion-<slug>`
(`migracion-demo`, `migracion-cucina-dei-fiori`) con **Required reviewers** y al menos una persona,
y en *Deployment branches* permitir solo `main`. Si falta, el workflow se niega a correr.

**Cada migración:**

1. Con el restaurante cerrado: Actions → *Migrar base de un cliente* → Run workflow, sobre `main`.
   Elegir cliente, migración y `aplicar`. Primero `demo`.
2. Aprobar cuando se detenga. Hace un respaldo cifrado, lo comprueba y solo entonces migra.
3. Verificar en verde y seguir con el otro cliente. Repetirla no hace nada.
4. Promover el código.

`revertir` deshace la migración si el script lo admite (`indices`). La de `login-throttle` se
revierte a mano, como dice su cabecera, y solo hace falta en `standalone`.

Una migración nueva se agrega como `prisma/turso-migrate-<nombre>.mjs` y a la lista del workflow;
`scripts/test-migration-request.mjs` exige las dos cosas.

## Feature flags

Declarados por cliente en `clients/registry.json` (campo `features`) y encendidos con env
vars en su proyecto Vercel:

| Feature en el registro | Env var en Vercel | Qué activa |
|---|---|---|
| `cocktails` | `NEXT_PUBLIC_FEATURE_COCKTAILS=true` | Control de licores por nivel de botella |
| `dailyInventory` | `NEXT_PUBLIC_FEATURE_DAILY_INV=true` | Apertura/cierre de jornada de inventario diario |

Ambos están **OFF por defecto** en el código. `scripts/verify-client-flags.mjs` corre al
inicio de `pnpm build` y **falla el build** si los flags del entorno no coinciden con lo
declarado en el registro — en las dos direcciones (falta una declarada, o hay una encendida
sin declarar). Así no se puede repetir el incidente de desplegar un cliente y apagarle
funciones en producción sin darse cuenta.

Cambiar un flag requiere **redeploy** (las `NEXT_PUBLIC_*` se hornean en el bundle).

**Orden obligatorio al activar una feature para un cliente:** primero se setea la env var
correspondiente en el proyecto Vercel del cliente, **y solo después** se declara la feature
en `clients/registry.json` y se promueve. Al revés (declarar primero y promover sin la env
var puesta), la promoción rompe el build del cliente: `verify-client-flags.mjs` lo detecta
y hace fallar el build (falla segura), pero deja la producción del cliente congelada en el
commit anterior hasta que se corrija el orden. Nota: mientras la env var ya está encendida
y la feature todavía no está declarada en el registro, el cliente queda en una ventana
abierta — cualquier otra promoción de ese mismo cliente durante ese interín también falla
el build, ahora por el chequeo en la dirección contraria (`verify-client-flags.mjs` ve un
flag "en true" que el registro no declara). Cierra esa ventana en el mismo release: declara
la feature y promueve tan pronto como sea posible después de setear la env var, no la dejes
a medias entre un release y el siguiente.

Para añadir una feature nueva: agregarla a `FEATURE_ENV` en `scripts/lib/features.mjs` y
leerla en `src/lib/config.ts`. El test `scripts/test-client-registry.mjs` falla si un lado
se desincroniza del otro.

Un cliente con `active: false` en `clients/registry.json` queda **fuera** de las
verificaciones de drift (`check-client-branches.mjs`) y del preflight de backup
(`backup-preflight.mjs`). Dar de baja a un cliente ahí no apaga nada por sí solo: hay que
desconectar también su proyecto Vercel (o al menos quitarle el dominio y las env vars) para
que de verdad deje de servir tráfico.

## Estado actual

| Cliente | Slug | Rama | Proyecto Vercel | Modo | Features |
|---|---|---|---|---|---|
| Cucina dei Fiori | `cucina-dei-fiori` | `client/cucina-dei-fiori` | `inventory-xpress-fiori` | integrated | cocktails, dailyInventory |
| Demo | `demo` | `main` | `inventory-xpress-demo` | standalone | cocktails, dailyInventory |

## Configuración de Vercel por proyecto

Esto es configuración **manual del proyecto en Vercel, no versionada** — no vive en este
repo, así que conviene auditarla de vez en cuando contra esta tabla:

| Proyecto Vercel | Production Branch | Ignored Build Step |
|---|---|---|
| `inventory-xpress-demo` | `main` | `if [ "$VERCEL_GIT_COMMIT_REF" = "main" ]; then exit 1; else exit 0; fi` |
| `inventory-xpress-fiori` | `client/cucina-dei-fiori` | `if [ "$VERCEL_GIT_COMMIT_REF" = "client/cucina-dei-fiori" ]; then exit 1; else exit 0; fi` |

El Ignored Build Step se pega en Vercel → proyecto → **Settings → Build and Deployment →
Ignored Build Step**, con la opción *Custom* (o *Run my Bash script*). Es un script de bash
que corre Vercel antes de cada build; **no se ejecuta en una terminal local** (en PowerShell
da error de sintaxis). Salir con `1` construye; salir con `0` omite el build.

Sin el Ignored Build Step del demo, el proyecto `inventory-xpress-demo` construye también
las ramas `client/*` como preview. En ese preview, `verify-client-flags.mjs` compararía los
flags del entorno del demo contra lo declarado para *otro* cliente — el día que exista un
cliente con menos features encendidas, eso da un build rojo por un motivo que no tiene nada
que ver con el código. Configurar el Ignored Build Step del demo evita ese falso positivo.

## Alta de un cliente nuevo

```bash
TURSO_API_TOKEN=<token> TURSO_ORG=<org> node scripts/provision-client.mjs <slug>
```

El script crea la BD Turso, aplica el schema, corre el seed e imprime el checklist completo
(entrada del registro mergeada a main, rama puntero, proyecto Vercel, env vars, Ignored
Build Step, DNS, secret de backup — en ese orden: la entrada debe estar en main antes de
crear la rama puntero desde ese main, o el primer build del cliente sale rojo). Al terminar,
verificar con:

```bash
node scripts/check-client-branches.mjs
```

## Verificaciones

| Comando | Qué comprueba |
|---|---|
| `node scripts/check-client-branches.mjs` | Que ninguna rama de cliente divergió de `main`. Corre también en CI. |
| `node scripts/verify-client-flags.mjs` | Que los flags del build coinciden con el registro. Corre en cada `pnpm build`. |
| `node scripts/promote-client.mjs <slug>` | Simula la promoción y lista los commits que entrarían. |
