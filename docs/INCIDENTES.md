# Guía de incidentes

Primero que el restaurante pueda trabajar; después la causa. Anota la hora y lo que hagas.

## 1. El sitio no abre o falla

1. Abrir `https://<dominio>/api/health`.
   - **`{"status":"ok"}`**: el servidor y la base responden. Si nadie puede entrar y el cliente usa
     Nómina, revisar que Nómina abra: sin ella no se inicia sesión, y quien ya entró
     sigue 4 horas como mucho. Después ve «Nómina no responde» y se recupera solo cuando vuelva.
   - **`{"status":"error"}` (503)**: falla la base. Ver la página de estado de Turso y que
     `TURSO_DATABASE_URL` y `TURSO_AUTH_TOKEN` sigan vigentes en Vercel.
   - **No responde o 500**: falla el despliegue. Vercel → proyecto → Logs. "Configuración de entorno
     inválida" dice qué variable falta.
2. Si empezó tras una actualización, ir al punto 4.
3. Si una persona reporta un código de error, buscarlo en Vercel → Logs.
4. Mientras tanto, anotar en papel entradas, salidas y conteos con su hora. Al volver, registrarlos
   como movimientos. Una jornada de ayer se puede cerrar hoy: no borra lo registrado después.

## 2. El stock no cuadra

1. No corregir todavía. Correr la conciliación, que solo lee (las instrucciones para producción
   están al inicio de `scripts/reconcile-stock.mjs`):

   ```powershell
   node scripts/reconcile-stock.mjs
   ```

2. **El producto no aparece en la lista:** el stock es la suma de sus movimientos; falta o sobra un
   registro. Revisar Movimientos → Historial filtrando por el producto, y Auditoría.
3. **Aparece descuadrado:** alguien cambió el stock sin movimiento, o es la partida inicial con la
   que se cargó. Compararlo con una corrida anterior guardada con `--json`. Si la diferencia cambió,
   guardar la salida y avisar a desarrollo antes de tocar el producto.
4. Contar físicamente y corregir con un **Ajuste** desde la aplicación, con una nota. Nunca editar la
   base a mano.

## 3. Un usuario está comprometido

1. **Cortar el acceso.**
   - Con Nómina: desactivar al usuario o cambiarle la clave en Nómina. El inventario cierra su
     sesión en un minuto como mucho, si Nómina responde.
   - Standalone: Usuarios → desactivar, o cambiarle la clave, que cierra sus sesiones.
2. **Ver qué hizo.** Auditoría, filtrando por el usuario, y Movimientos → Historial.
3. **Corregir** lo que haga falta con ajustes. No borrar sus movimientos: son la evidencia.
4. **Si pudo ver claves del sistema** (Vercel, GitHub, Turso), cambiarlas: `NEXTAUTH_SECRET` (en el
   inventario y en Nómina a la vez; cierra todas las sesiones), el token de Turso (en Vercel y en
   `DB_TARGETS`), `CRON_SECRET`, `BLOB_READ_WRITE_TOKEN` y `NOMINA_SYNC_SECRET`. Volver a desplegar.

## 4. Revertir un despliegue

1. Vercel → proyecto del cliente → Deployments → el anterior → **Instant Rollback**. Tarda segundos.
2. Comprobar `/api/health` y entrar con una sesión real.
3. No revertir la migración: el código anterior funciona con ella.
4. Corregir en `main` con un PR, probar en el demo y promover. Nunca un commit en `client/<slug>` ni
   un `push --force`. Vercel deja de publicar solo tras un rollback: promover el nuevo a mano.

## 5. Se perdieron datos

1. Detener el uso del sistema: lo que se registre ahora se perdería al restaurar.
2. Revisar primero el Point-in-Time Recovery de Turso, que llega más cerca del momento. Si no
   alcanza, usar el backup de la última madrugada.
3. Restaurar siempre en una base **nueva**, nunca sobre la actual: `docs/BACKUP.md`. Comprobarla con
   el simulacro y solo entonces apuntar a ella las variables del cliente en Vercel.
