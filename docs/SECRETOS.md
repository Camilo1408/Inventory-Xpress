# Secretos en el repositorio

El repositorio es **público**: lo que entra en un commit se da por divulgado, aunque se borre
después.

## Controles

- **CI:** el job *Secretos (gitleaks)* revisa todo el historial de la rama en cada PR. Las reglas
  están en `.gitleaks.toml`.
- **GitHub:** *secret scanning* y *push protection* están activos y frenan los formatos conocidos
  antes de que lleguen al repositorio.
- **Configuración:** los secretos viven en Vercel y en los secrets de GitHub Actions. El servidor
  los valida al arrancar sin mostrarlos (`src/lib/env.ts`).

## Si se filtra uno

1. **Cámbielo primero.** Borrar el commit no sirve de nada si la clave sigue viva.
2. Revise si se usó: auditoría de Inventory y de Nómina, registros de Turso y de Vercel.
3. Quítelo del código en un PR y agregue la regla que lo habría detectado.

| Secreto | Dónde se cambia | Efecto |
|---|---|---|
| `NEXTAUTH_SECRET` | Vercel, en Inventory **y** Nómina a la vez | Cierra todas las sesiones |
| `TURSO_AUTH_TOKEN` | Turso → Vercel y secret `DB_TARGETS` del backup | Ninguno si se cambia antes de revocar el anterior |
| `BLOB_READ_WRITE_TOKEN` | Vercel Blob | Ninguno |
| Clave de un usuario | Nómina (integrado) o *Usuarios* (standalone) | Cierra las sesiones de esa persona |

## Lo que contiene el historial

Revisión del 2026-12-27 sobre todas las ramas y PRs. El commit `7796326` (2026-06-25) agregó a
`docs/GUIA_PERMISOS_GRANULARES.md` cinco pares de usuario y contraseña de Nómina. Se retiraron el
2026-11-05 y esas claves ya se habían cambiado. No se encontraron tokens de Turso, Vercel ni GitHub, llaves
privadas ni secretos de sesión.

**Opciones**

| Opción | A favor | En contra |
|---|---|---|
| **A. Dejar el historial como está** (recomendada) | Las claves ya no abren nada; no se rompe nada | Siguen visibles los usuarios y la forma de las claves antiguas |
| B. Reescribir con `git filter-repo` y forzar el push | Limpia las ramas | Cambia todos los commits: rompe `client/*`, los PRs abiertos y los clones. GitHub conserva los commits de PRs antiguos hasta que su soporte los purgue |
| C. Hacer privado el repositorio | Corta el acceso a futuro | No borra copias existentes; el CI de Nómina necesitaría un token para leerlo y los minutos de Actions dejan de ser ilimitados |

Se recomienda **A**, con una condición: comprobar que ninguna clave actual, de esas personas o de
otras, siga el mismo patrón (nombre seguido de números), porque el historial lo enseña.
