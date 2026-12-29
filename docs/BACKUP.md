# Backups de base de datos — Inventory Xpress (per-cliente)

Todos los despliegues salen de un solo código base (`main`); cada cliente tiene
su **propia base Turso**. Los backups son **por cliente**: un workflow de GitHub
Actions vuelca, **prueba**, cifra y archiva cada base de la lista `DB_TARGETS`.

Replica el sistema probado de Nómina Xpress y añade una **prueba de integridad
automática por corrida** y un **chequeo cruzado** con `clients/registry.json`.

## Cómo funciona

El workflow [`backup-db.yml`](../.github/workflows/backup-db.yml) corre cada
**día a las 08:00 UTC**, las 3:00 a. m. en Colombia (o manualmente desde **Actions → Backup
diario de las bases → Run workflow**).

1. **Preflight** ([`backup-preflight.mjs`](../scripts/backup-preflight.mjs)):
   verifica que todo cliente `active` de `clients/registry.json` esté en
   `DB_TARGETS`. Si falta alguno, falla temprano.
2. Por cada cliente en `DB_TARGETS`:
   1. Vuelca la base con [`db-dump.mjs`](../scripts/db-dump.mjs) (solo lectura,
      vía `@libsql/client`) a `backup-<cliente>-<fecha>.sql`.
   2. **Prueba de integridad** con [`db-verify.mjs`](../scripts/db-verify.mjs):
      restaura el dump en una base local temporal y compara los conteos reales
      contra los esperados (embebidos en el dump). Si no cuadra, falla.
   3. Lo cifra con GPG / AES-256 usando `BACKUP_GPG_PASSPHRASE`.
   4. Borra el `.sql` en claro.
3. Guarda los `.gpg` en el repositorio **privado**
   [`Inventory-Xpress-Backups`](https://github.com/Camilo1408/Inventory-Xpress-Backups) con
   [`store-backup.sh`](../scripts/store-backup.sh), cada copia en su propia rama
   (`diario/AAAA-MM-DD`), y borra las vencidas.
4. Guarda las **fotos nuevas de los productos** ([`backup-photos.mjs`](../scripts/backup-photos.mjs)).
   Viven en Vercel Blob, no en la base. Cada foto se descarga una sola vez, se cifra con la misma
   passphrase y se acumula en la rama `fotos/<cliente>`. Esa rama no se depura: una copia vieja de la
   base puede necesitar una foto que hoy ya no se usa.
5. Si **cualquier** paso falla (dump, prueba, cifrado o fotos), el job `notify-failure`
   abre un **issue de GitHub** con el detalle.

## Secrets requeridos (GitHub → Settings → Secrets and variables → Actions)

| Secret | Valor |
|--------|-------|
| `DB_TARGETS` | **JSON array** con una entrada por cliente: `[{ "name": "<slug>", "url": "libsql://...", "token": "..." }]` |
| `BACKUP_GPG_PASSPHRASE` | Passphrase para cifrar/descifrar los backups |
| `BACKUP_REPO_KEY` | Llave de despliegue con escritura **solo** en `Inventory-Xpress-Backups` |

Para cambiar `BACKUP_REPO_KEY`: generar otra con `ssh-keygen -t ed25519`, registrar la pública en
el repositorio privado (Settings → Deploy keys, con *Allow write access*), guardar la privada en
el secret y borrar la llave anterior.

Ejemplo de `DB_TARGETS` (una línea; incluye demo y cada cliente). El `name` debe
coincidir con el `slug` de `clients/registry.json`:

```json
[
  { "name": "demo",             "url": "libsql://inventory-xpress-demo-...turso.io", "token": "eyJ..." },
  { "name": "cucina-dei-fiori", "url": "libsql://inventory-fiori-...turso.io",       "token": "eyJ..." }
]
```

> Los tokens quedan enmascarados en los logs (`::add-mask::`). Nunca se
> hardcodean: los scripts los leen solo de variables de entorno.

## Cuánto duran y cuánto se puede perder

- **90 días** de copias diarias, más **la primera de cada mes por 12 meses**
  ([`backup-retention.mjs`](../scripts/backup-retention.mjs)). Las de `antes-de-migrar/` no se
  borran solas. Si no hay ninguna copia de los últimos 7 días, no se borra nada.
- **Hasta 1 día de datos.** Al restaurar se pierde lo registrado desde la última madrugada. Turso guarda además su propio historial (Point-in-Time Recovery), cuyo alcance depende
  del plan contratado; en un incidente, revisar primero ahí.

## Genera la passphrase GPG

```bash
openssl rand -base64 32
```

Guárdala en un gestor de contraseñas; **sin ella el backup cifrado es
irrecuperable**.

## Agregar un cliente nuevo al backup

1. Añade su entrada `{ "name", "url", "token" }` al secret `DB_TARGETS` (el
   `name` = `slug` del registro).
2. Asegúrate de que el cliente esté en `clients/registry.json` con `active: true`.

El preflight verifica que ambos estén sincronizados; el próximo run lo respalda.

---

## Restaurar un backup

### 1. Descargar la copia

En el repositorio privado, elegir la rama `diario/AAAA-MM-DD` y descargar el archivo del cliente: `backup-<cliente>-YYYY-MM-DD.sql.gpg`.

### 2. Descifrar

```bash
gpg --batch --passphrase "TU_PASSPHRASE" \
    --decrypt backup-cucina-dei-fiori-YYYY-MM-DD.sql.gpg \
    --output backup-cucina-dei-fiori-YYYY-MM-DD.sql
```

### 3. Restaurar

> ⚠️ El dump ejecuta `DROP TABLE IF EXISTS` + `CREATE`: **sobrescribe** la base
> destino. Restaura primero en una base **nueva/temporal**, verifica, y solo
> entonces apunta el cliente a ella (cambiando su `TURSO_*` en Vercel).

```bash
RESTORE_URL="libsql://<base-destino>...turso.io" \
RESTORE_TOKEN="<token-destino>" \
RESTORE_CONFIRM=si \
  node scripts/db-restore.mjs backup-cucina-dei-fiori-YYYY-MM-DD.sql
```

Alternativa con Turso CLI: `turso db shell "<url-destino>" < backup-....sql`.

### 4. Verificar sin tocar producción

Restaura en una base **local** para inspeccionar sin riesgo:

```bash
RESTORE_URL="file:./verify.db" RESTORE_CONFIRM=si \
  node scripts/db-restore.mjs backup-cucina-dei-fiori-YYYY-MM-DD.sql
```

El header del dump (`-- Tabla: X (N filas)`) indica los conteos esperados por tabla.

---

## Restaurar las fotos

Solo hace falta si se perdió el almacén de Vercel Blob; restaurar la base no toca las fotos.

1. En el repositorio privado, elegir la rama `fotos/<cliente>` y descargarla completa (**Code →
   Download ZIP**). Descomprimirla.
2. Restaurar el backup de la base en un archivo local (sección anterior): de ahí sale qué foto es de
   cada producto.
3. Descifrarlas. Quedan con la ruta que tenían en el almacén (`products/...`):

   ```bash
   BACKUP_GPG_PASSPHRASE="TU_PASSPHRASE" \
     node scripts/restore-photos.mjs verify.db carpeta-con-los-gpg fotos-restauradas
   ```

4. Subirlas al almacén con esas mismas rutas y sin sufijo aleatorio. Si el almacén es el mismo, las
   direcciones guardadas en los productos vuelven a servir; si es uno nuevo, hay que cambiar el
   dominio en `Product.imageUrl`.
5. Borrar `verify.db` y las carpetas descifradas.

---

## Simulacro de restauración

Comprueba que un backup sirve sin tocar ninguna base remota. Hacerlo dos veces al año y antes de un
cambio grande. En PowerShell, desde la raíz del repositorio:

1. Descargar el `.gpg` del cliente desde la última rama `diario/` y dejarlo en la carpeta.
2. Descifrarlo. GPG viene con Git, pero PowerShell no lo encuentra por su nombre. Pide la clave en
   la terminal y no queda en el historial:

   ```powershell
   & "C:\Program Files\Git\usr\bin\gpg.exe" --pinentry-mode loopback --output backup.sql --decrypt backup-cucina-dei-fiori-YYYY-MM-DD.sql.gpg
   ```

3. Correr el simulacro:

   ```powershell
   node scripts/restore-drill.mjs backup.sql
   ```

   Restaura en un archivo temporal, compara las filas de cada tabla, muestra la hora del último
   movimiento y concilia el stock. Debe terminar en "El backup sirve". Con `--conservar` deja la
   copia en `restaurada.db` para abrirla con la aplicación.

4. Borrar los datos sin cifrar:

   ```powershell
   Remove-Item backup.sql
   ```

---

## Aviso si dejan de llegar copias

GitHub apaga los workflows programados de un repositorio público con 60 días sin actividad, y un
workflow apagado no falla: simplemente no corre. Por eso el repositorio privado tiene su propio
workflow diario, que falla (y GitHub envía un correo) si no hay copia de hoy ni de ayer.

---

## Prueba de integridad automática

En cada corrida, [`db-verify.mjs`](../scripts/db-verify.mjs) restaura cada dump en
una base local temporal y compara **conteo real vs. esperado por tabla** (los
esperados vienen embebidos en los comentarios `-- Tabla: X (N filas)` del dump).
Si el SQL no es restaurable o algún conteo no cuadra, el run falla y se abre el
issue de alerta. Esto prueba, sin tocar producción, que cada backup es realmente
restaurable y completo — no solo que el archivo se generó.

Para correr la prueba manualmente sobre un dump en claro:

```bash
node scripts/db-verify.mjs backup-<cliente>-YYYY-MM-DD.sql
```
