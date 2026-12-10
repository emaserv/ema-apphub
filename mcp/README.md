# Servidor MCP de EMA AppHub

Permite que una IA (Claude u otro cliente MCP) **suba y despliegue aplicaciones en EMA AppHub**.

* Usa únicamente la API REST de AppHub (`/api`): no toca la base ni Docker.
* **Devuelve siempre el error completo** para que la IA pueda corregir y reintentar: etapa en la que falló, código HTTP, mensaje, detalles de validación, log completo del build/deploy y últimas líneas del contenedor.

## Siempre con la cuenta de un usuario

Es el servicio `mcp` del `docker-compose.yml` y se levanta junto con la plataforma. Hay dos formas de agregarlo en la IA:

```
<dirección de AppHub>/mcp                       con inicio de sesión: la IA pide usuario y contraseña de AppHub (recomendada)
<dirección de AppHub>/mcp/<token del usuario>   dirección personal, ya autenticada
```

En los dos casos la IA trabaja **como ese usuario**: ve sólo las aplicaciones que él ve, puede lo que su rol permite, respeta sus cuotas y todo queda en la auditoría a su nombre.

### Inicio de sesión (OAuth)

Con la dirección general, el servicio responde `401` con `WWW-Authenticate: Bearer resource_metadata=…`; la IA lee los metadatos (`/.well-known/oauth-protected-resource/mcp` y `/.well-known/oauth-authorization-server`), se registra sola (registro dinámico de clientes), abre la página `/mcp/oauth/authorize` y la persona escribe su usuario y contraseña. El servicio los verifica con el backend (`POST /api/auth/mcp-login`, con `MCP_INTERNAL_KEY`) y le entrega a la IA el token MCP de ese usuario, con PKCE (S256) y refresh token. Detalles en [`oauth.mjs`](oauth.mjs).

* No guarda nada en disco: los clientes registrados, los códigos (un solo uso, 5 minutos) y los refresh tokens van cifrados con una clave derivada de `MCP_INTERNAL_KEY`, así sobreviven a un reinicio.
* **Cortar el acceso** (generar una dirección nueva en AppHub) o desactivar al usuario hace que la IA reciba un `401` en el siguiente pedido y tenga que volver a iniciar sesión.
* Quien todavía tiene la contraseña inicial tiene que cambiarla antes en la web.

* Al crear un usuario en *Usuarios* se genera su conector y se muestra la dirección. El botón **Conector** de cada fila la vuelve a mostrar.
* Cada usuario ve la suya en *Configuración → Mi conector MCP*.
* **Cortar el acceso y generar una dirección nueva** corta al instante la dirección personal anterior y las conexiones hechas con inicio de sesión. Desactivar al usuario también corta su conector.
* Conexión: en claude.ai / Claude Desktop, *Configuración → Conectores → Agregar conector personalizado* y pegar la dirección. En Claude Code: `claude mcp add --transport http apphub <dirección>`.
* La IA envía el proyecto en `archivos` (ruta + contenido) o indica un repositorio `git`. La respuesta trae un `cargaId` para reenviar sólo los archivos modificados al corregir. Para proyectos grandes: `agregar_archivos` por tandas, o `git`.

### Cómo funciona

```
IA ──https──▶ nginx de AppHub (/mcp/…) ──▶ servicio mcp ──▶ backend (/api)
```

1. El servicio `mcp` recibe el token en la dirección y le pide al backend una sesión de ese usuario (`POST /api/auth/mcp-session`), presentando además `MCP_INTERNAL_KEY`.
2. Con esa sesión llama a la API igual que lo haría el usuario desde la interfaz.

`MCP_INTERNAL_KEY` es una clave entre el backend y el servicio `mcp` (está en el `.env` de la raíz; la generan `install.sh` y `update.sh`). No forma parte de ninguna dirección, y sin ella el token de un usuario no sirve para entrar a la API. Si falta, el conector queda deshabilitado y la interfaz lo avisa.

Estado del servicio: `<dirección de AppHub>/mcp/health` · logs: `docker compose logs mcp`.

## Herramientas

| Herramienta | Qué hace |
|---|---|
| `probar_conexion` | Con qué usuario trabaja el conector, su rol, los permisos que le faltan y su cuota |
| `guia` | Reglas que debe cumplir una app (`docs/GUIA-IA-PREPARAR-APP.md`), instructivo y arquitectura |
| `analizar_proyecto` | Tecnología detectada, puerto, advertencias y Dockerfile, sin crear nada |
| `subir_app` | Crea la app o sube una versión nueva (archivos, carga previa o Git), despliega y espera el resultado |
| `agregar_archivos` | Acumula archivos por tandas en una carga (`cargaId`) para proyectos grandes |
| `estado_deploy` | Resultado y log de un deploy (espera si sigue en curso) |
| `estado_app` | Contenedor, salud, dirección, últimos deploys |
| `logs_app` | Logs del contenedor de la app o de su base |
| `ver_variables` / `configurar_variables` | Variables de entorno (agrega o cambia sin borrar las demás; las secretas se devuelven enmascaradas) |
| `operar_app` | start, stop, restart, recreate, redeploy, rollback |
| `listar_apps` | Aplicaciones visibles para el usuario |

No incluye eliminar aplicaciones, bases ni backups, ni administrar usuarios: eso se hace desde la interfaz.

## Formato de los errores

Toda respuesta es JSON con `ok: true|false`. Un error tiene esta forma, seguida de los logs como bloques de texto:

```json
{
  "ok": false,
  "etapa": "deploy:health",
  "error": "Health check falló tras 90s: ECONNREFUSED",
  "sugerencia": "La app arrancó pero no respondió al health check: debe escuchar en 0.0.0.0 ...",
  "siguientePaso": "Corrija el proyecto según el error y el log, y vuelva a llamar a subir_app ...",
  "deploy": { "id": "…", "estado": "failed", "paso": "health", "version": "1.0.3" }
}
===== LOG COMPLETO DEL DEPLOY =====
…
===== ÚLTIMAS LÍNEAS DEL CONTENEDOR =====
…
```

Etapas posibles: `configuracion`, `conexion`, `login`, `empaquetado`, `analisis`, `creacion`, `subida`, `variables`, `deploy:<paso>`, además de `buscar_app`, `logs`, `estado`.

Si el build tarda más que `esperarSegundos` (90 s por defecto), `subir_app` responde que el deploy sigue en curso y la IA continúa con `estado_deploy`.

## Modo local (stdio), opcional

Para un cliente MCP que corre en la misma máquina que las carpetas de los proyectos (Claude Desktop, Claude Code): entra con usuario y contraseña de AppHub y, además de `archivos` y `git`, acepta `ruta` (una carpeta local, de la que excluye `node_modules`, `.git`, cachés y archivos `.env`).

```bash
cd mcp
npm install
cp .env.example .env      # completar APPHUB_URL, APPHUB_USER y APPHUB_PASSWORD
node server.mjs --probar  # prueba la conexión y termina
```

Claude Code: `claude mcp add apphub -- node /ruta/a/ema-apphub/mcp/server.mjs`. Claude Desktop: agregar en `claude_desktop_config.json` un servidor con `"command": "node"` y `"args": ["/ruta/a/ema-apphub/mcp/server.mjs"]`.
