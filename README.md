# EMA AppHub

Plataforma interna de **EMA Servicios** para registrar, almacenar, versionar, configurar y desplegar aplicaciones de cualquier tecnología sobre **Docker**. Funciona como repositorio centralizado de aplicaciones y como gestor de despliegues (similar a una combinación simplificada de GitLab + Portainer + Registry + PaaS + administrador PostgreSQL).

| Documento | Contenido |
|---|---|
| [docs/01-ARQUITECTURA.md](docs/01-ARQUITECTURA.md) | Arquitectura, componentes, modelo de datos, flujo de deploy, API y seguridad |
| [docs/INSTRUCTIVO-SUBIR-APLICACIONES.md](docs/INSTRUCTIVO-SUBIR-APLICACIONES.md) | **Instructivo paso a paso para subir y desplegar aplicaciones** |
| [docs/INSTALACION-SERVIDOR.md](docs/INSTALACION-SERVIDOR.md) | **Guía de instalación en el servidor de producción**, con verificación paso a paso |
| `/api/docs` | Documentación interactiva de la API (Swagger / OpenAPI 3) |

---

## Funcionalidades

* Alta de aplicaciones por **ZIP**, **repositorio Git** (público, token, usuario/clave o clave SSH; branch, tag o commit), **carga de carpeta** desde el navegador o **proyecto vacío**.
* **Detección automática de tecnología** (HTML/CSS/JS, React, Vue, Angular, Svelte, Next.js, Nuxt, NestJS, Node.js, Python Django/FastAPI/Flask, PHP/Laravel, Java Maven/Gradle, .NET, Go o Dockerfile propio) con corrección manual.
* **Generación automática de Dockerfile** por tecnología (multi-stage, imágenes de producción) y edición desde la interfaz.
* **docker-compose por ambiente** generado automáticamente (app + PostgreSQL opcional + labels Traefik).
* **Ambientes** Desarrollo / Test / Staging / Producción con código, variables, base, puerto y dominio independientes.
* **Variables de entorno** con secretos cifrados (AES-256-GCM), importación/exportación `.env`.
* **Puertos** con detección de conflictos, **volúmenes** persistentes, límites de CPU/RAM.
* **Ciclo de vida real de contenedores**: deploy, iniciar, detener, reiniciar, recrear, eliminar.
* **Versionado** completo (código + Dockerfile + compose + variables + commit + comentario) y **rollback** a cualquier versión; **rollback automático** si el deploy falla.
* **Pase entre ambientes** ("Pasar a…"): despliega en otro ambiente (ej. Test → Producción) exactamente la misma imagen que funciona en el de origen, sin recompilar. Si la versión se modificó o la imagen cambió desde que se probó, el pase se rechaza.
* **Pipeline CI/CD**: código → validación → build → tests → imagen (push opcional a registry) → deploy → health check.
* **Health checks** periódicos por HTTP.
* **Avisos** (campanita) para los superadministradores: deploy fallido, app caída (2 health checks seguidos) y recuperada, backup programado fallido y vulnerabilidades críticas en una imagen. Se borran a los 90 días.
* **Escaneo de vulnerabilidades** de cada imagen con Trivy durante el deploy: el resultado queda en el log. En Producción, el deploy se bloquea si hay vulnerabilidades críticas con arreglo disponible (los rollbacks nunca se bloquean). Si Trivy no puede correr (por ejemplo, sin acceso a internet para bajar su base de vulnerabilidades), el deploy sigue con una advertencia.
* **PostgreSQL por ambiente**: crear, eliminar, reiniciar, estado, conexión, logs, usuarios (lectura / lectura-escritura), rotación de credenciales.
* **Backups** de aplicación (tar.gz) y base (`pg_dump -Fc`): manuales, programados (cron + retención), descarga, restauración, historial.
* **Logs en tiempo real** (WebSocket) con pausa, búsqueda, filtro por fecha y descarga; logs de app y de PostgreSQL.
* **Terminal web** (`docker exec` con TTY) sólo para el permiso `terminal.access`, con auditoría de comandos.
* **Clonación** de aplicaciones (ej. CRM Producción → CRM Desarrollo).
* **Dominios + HTTPS** con Traefik y Let's Encrypt, redirección HTTP→HTTPS.
* **Docker registries** (local, Docker Hub, GHCR, privado).
* **Webhooks Git** (GitHub, GitLab, Bitbucket) para actualizar/desplegar en cada push.
* **Usuarios y RBAC** (Super Administrador, Administrador, Desarrollador, Consulta, Usuario: sólo ve sus propias apps) y **auditoría** completa.
* **Credenciales**: apartado *Credenciales* y pestaña del mismo nombre en cada aplicación, con las contraseñas de los usuarios de la base (y su URL de conexión) y las variables que son credenciales, en claro y editables. Requiere el permiso `secrets.view` (Superadmin, Admin y Usuario en sus apps) y cada apertura queda en la auditoría.
* **Importador de bases**: carga en la base de un ambiente los datos de otra aplicación (copia en el momento), de un archivo (`.dump`, `.sql`, `.tar`, también `.gz`) o de un backup; reemplazando o agregando. Antes hace un backup automático y todo corre en una transacción: si algo falla, la base queda como estaba. También descarga una copia (`.dump` o `.sql`). Permiso `db.import`.
* **Tablas con búsqueda, filtros y orden** en todos los listados, y en el panel de datos filtros por columna (contiene, `=`, `>`, `<`, vacío…) que se resuelven en la base.
* **Salud de Docker en el tablero**: estado del motor, contenedores por estado (incluidos los que no son de AppHub), los que fallan el health check, se reinician en bucle o terminaron con error, y el espacio de imágenes, volúmenes y caché de build.
* **Cuotas por usuario**: cantidad de aplicaciones, disco (versiones + backups) y memoria RAM (suma de los límites de sus ambientes en ejecución), contadas sobre las aplicaciones que creó cada uno. Valores por defecto en *Configuración* y cuota propia por usuario en *Usuarios*; cada usuario ve lo que lleva usado en el Dashboard ("Mi cuota").
* **Conector MCP por usuario**: al crear un usuario se crea su conector, una dirección `…/mcp/<token>` que se agrega en una IA (Claude u otra) para que suba, despliegue y revise aplicaciones con los permisos, las aplicaciones y las cuotas de ese usuario. Ver [Conector MCP](#conector-mcp-ia).
* **Dashboard** con estado de aplicaciones, CPU/RAM/disco del servidor, contenedores y consumo por app.

## Arquitectura (resumen)

```
Traefik (80/443) ──► frontend (Nginx + React/Vite) ──► backend (Node 24 + TypeScript + Express)
        │                                                   │  ├─ PostgreSQL de la plataforma
        └──► aplicaciones desplegadas (red ema_apps)  ◄─────┘  └─ /var/run/docker.sock (único acceso)
```

```
ema-apphub/
├── backend/            API REST + WebSockets (src/routes, src/services, src/ws)
├── frontend/           SPA React + TypeScript + Vite (estética EMA Servicios)
├── database/           migraciones SQL + seeds (roles y permisos)
├── docker/traefik/     configuración dinámica de Traefik
├── docs/               diseño e instructivo
├── scripts/            install, backup, restore, update, fetch-logo
├── storage/            directorio de datos para desarrollo local
├── docker-compose.yml
└── .env.example
```

> Cada servicio tiene su propio Dockerfile (`backend/Dockerfile`, `frontend/Dockerfile`); el `docker-compose.yml` de la raíz los orquesta.

---

## Requisitos

| Recurso | Mínimo | Recomendado |
|---|---|---|
| SO | Linux x86_64 (Ubuntu 22.04/24.04, Debian 12, RHEL 9) | Ubuntu 24.04 LTS |
| Docker Engine | 24+ con Compose v2 y Buildx | 27+ |
| CPU / RAM | 2 vCPU / 4 GB | 4+ vCPU / 8+ GB (cada app suma su consumo) |
| Disco | 40 GB | 100+ GB (imágenes, versiones y backups) |
| Red | Puertos 80, 443 y 8080 (o los configurados) | DNS de los dominios apuntando al servidor |

## Instalación

```bash
git clone <url-del-repositorio> ema-apphub
cd ema-apphub
cp .env.example .env          # editar secretos y dominios
docker compose up -d
```

O con el instalador (recomendado; guía completa en [docs/INSTALACION-SERVIDOR.md](docs/INSTALACION-SERVIDOR.md)). Se ejecuta dos veces: la primera crea el `.env` con secretos aleatorios y se detiene para revisarlo y guardar la `MASTER_KEY`; la segunda crea `DATA_DIR`, descarga el logo y levanta todo:

```bash
sudo ./scripts/install.sh   # 1ra vez: crea .env → revisarlo y guardar la MASTER_KEY
sudo ./scripts/install.sh   # 2da vez: instala y levanta la plataforma
```

> **Importante: guarde la `MASTER_KEY` antes de cargar datos.** Apenas instalado, copie la `MASTER_KEY` del `.env` del servidor
> (la generada por `install.sh`, o con `openssl rand -hex 32` si instaló a mano) y guárdela en el gestor de contraseñas de la empresa,
> con acceso para al menos dos personas. Recién después cargue aplicaciones, variables y bases. Sin esa clave los secretos no se
> pueden recuperar, y no debe cambiarse después de instalar (ver [MASTER_KEY](#master_key)).

Acceso:

* Sin dominio: `http://IP-DEL-SERVIDOR:8080`
* Con dominio: `https://apphub.emaservicios.com.ar` (variable `PLATFORM_DOMAIN`)

Usuario inicial: `ADMIN_USERNAME` / `ADMIN_PASSWORD` del `.env`. En el primer ingreso se exige cambiar la contraseña.

Detener: `docker compose down` (los datos persisten en `DATA_DIR` y en los volúmenes Docker). Las aplicaciones desplegadas son proyectos Compose independientes (`ema-<app>-<ambiente>`) y siguen funcionando aunque la plataforma esté detenida; por eso Compose puede avisar que la red `ema_apps` "tiene endpoints activos" al bajar la plataforma: es esperado.

### Logo

El frontend usa `frontend/public/logo-ema.png` (logo principal de www.emaservicios.com.ar). `scripts/fetch-logo.sh` y el build del frontend lo descargan automáticamente; si el servidor no tiene salida a Internet, copie el archivo manualmente en esa ruta. Si falta, se muestra un isologo tipográfico con los colores institucionales.

## Configuración (`.env`)

| Variable | Descripción | Por defecto |
|---|---|---|
| `PLATFORM_DOMAIN` | Dominio de la interfaz (Traefik + HTTPS) | `apphub.localhost` |
| `PLATFORM_HTTP_PORT` | Puerto de acceso directo a la interfaz | `8080` |
| `HTTP_PORT` / `HTTPS_PORT` | Puertos públicos de Traefik | `80` / `443` |
| `ACME_EMAIL` | Email para Let's Encrypt | — |
| `COOKIE_SECURE` | `true` sólo si se accede siempre por HTTPS | `false` |
| `CORS_ORIGINS` | Orígenes adicionales permitidos (coma) | vacío |
| `POSTGRES_DB/USER/PASSWORD` | Base de la plataforma | `apphub` |
| `JWT_SECRET` | Firma de sesiones (`openssl rand -hex 32`) | **obligatorio** |
| `MASTER_KEY` | Clave de cifrado de secretos. **Respaldar**: sin ella no se descifran credenciales | **obligatorio** |
| `ADMIN_USERNAME/EMAIL/PASSWORD` | Super administrador inicial | `admin` |
| `DATA_DIR` | Carpeta del host para código, versiones, compose y backups | `/opt/ema-apphub/data` |
| `APPS_NETWORK` | Red Docker compartida con Traefik | `ema_apps` |
| `PUBLIC_HOST` | IP/host para armar URLs `http://host:puerto` | `localhost` |
| `APPS_BASE_DOMAIN` | Dominio base sugerido | — |
| `APPS_PATH_BASE_URL` | Dirección base de las apps publicadas por **ruta** (ej. `https://apphub.emaservicios.com.ar` → `…/holaema/`) | `http://PUBLIC_HOST:PLATFORM_HTTP_PORT` |
| `TRAEFIK_TRUSTED_IPS` | Redes cuyos encabezados `X-Forwarded-*` acepta Traefik (proxies internos) | redes privadas |
| `PORT_RANGE_START/END` | Rango de puertos externos auto-asignados | `8100–8999` |
| `MAX_UPLOAD_MB` | Tamaño máximo de ZIP | `500` |
| `BUILD_TIMEOUT_MIN` | Tiempo máximo de build | `30` |
| `DEPLOY_HEALTH_WAIT_SEC` | Espera del health check en un deploy | `90` |
| `HEALTH_INTERVAL_SEC` | Frecuencia de health checks | `60` |
| `TERMINAL_ENABLED` | Habilita la terminal web | `true` |
| `SCAN_ENABLED` | Escaneo de vulnerabilidades con Trivy en cada deploy (`false` lo desactiva, por ejemplo para destrabar un deploy urgente) | `true` |
| `IMAGE_KEEP_VERSIONS` | Imágenes Docker que se conservan por app: las de las últimas N versiones, más las desplegadas y la del rollback. Las demás se borran cada noche (04:30) y después de cada deploy; la versión queda y, si se vuelve a desplegar, se recompila | `5` |
| `DISK_ALERT_PERCENT` | Aviso en la campanita cuando el disco de `DATA_DIR` supera este % (y se lanza la limpieza de imágenes) | `85` |
| `DEFAULT_MEMORY_LIMIT_MB` | Límite de memoria con el que se crea cada ambiente nuevo (se cambia por ambiente en *Puertos y dominio*); `0` = sin límite | `512` |
| `MCP_INTERNAL_KEY` | Clave interna entre el backend y el servicio `mcp` (`openssl rand -hex 32`). Vacía = conector MCP deshabilitado | vacío |
| `MCP_PUBLIC_URL` | Dirección pública con la que se arman los conectores MCP (`…/mcp/<token>`) | la de `APPS_PATH_BASE_URL` |

## Puertos

| Puerto | Servicio |
|---|---|
| 80 / 443 | Traefik (dominios de la plataforma y de las apps, HTTPS) |
| 8080 | Interfaz EMA AppHub (acceso directo) |
| 8100–8999 | Puertos externos de las aplicaciones (configurable) |
| interno 4000 | API (no expuesta; accesible vía `/api`) |
| interno 5432 | PostgreSQL de la plataforma y de cada app (sólo redes internas) |

## Volúmenes y datos

| Ubicación | Contenido |
|---|---|
| `DATA_DIR/applications/<app>/versions/<v>/source` | Código de cada versión |
| `DATA_DIR/applications/<app>/environments/<amb>` | `docker-compose.yml`, `.env`, `db.env` generados (0600) |
| `DATA_DIR/applications/<app>/data/` | Carpetas montadas como "Carpeta del servidor" |
| `DATA_DIR/backups/<app>/` | Backups `.tar.gz` y `.dump` |
| volumen `ema-apphub_platform_db` | Base de la plataforma |
| volumen `ema-<app>-<amb>-dbdata` | Base PostgreSQL de cada ambiente |
| volumen `ema-apphub_traefik_certs` | Certificados Let's Encrypt |

## Backups de la plataforma

Los backups de cada aplicación se gestionan desde la interfaz. Para respaldar **la plataforma completa** (base de AppHub + `DATA_DIR` + `.env`):

```bash
./scripts/backup-platform.sh /ruta/destino
# cron diario recomendado:
0 2 * * * /opt/ema-apphub/scripts/backup-platform.sh /mnt/backups/apphub
```

Copie los respaldos fuera del servidor. La copia del `.env` va **sin `MASTER_KEY`** (la clave se guarda aparte, ver abajo); igual contiene otras contraseñas (base de AppHub, `JWT_SECRET`), así que guarde los respaldos en un lugar seguro.

### MASTER_KEY

`MASTER_KEY` cifra todos los secretos que guarda AppHub: variables secretas, contraseñas de las bases, credenciales de Git y de registries. Por eso:

* **Guarde una copia fuera del servidor y separada de los backups** (por ejemplo, en el gestor de contraseñas de la empresa). Un backup sin su clave no permite recuperar los secretos.
* **No la cambie.** No hay rotación de clave: con otra clave, los secretos guardados no se pueden leer.
* **AppHub verifica la clave al arrancar.** Si la del `.env` no es la que cifró los datos (por ejemplo, al reinstalar con un `.env` nuevo), el backend **no arranca** y lo explica en su log (`docker compose logs backend`). Así se evita mezclar secretos cifrados con dos claves distintas.

## Conector MCP (IA)

Una IA (Claude u otra) se conecta a AppHub como conector personalizado (en Claude: *Configuración → Conectores → Agregar conector personalizado*) y puede subir código, desplegar, ver el estado, los logs y las variables, **siempre como un usuario de AppHub**: ve sólo las aplicaciones que ese usuario ve, puede lo que su rol permite, respeta sus cuotas y todo queda en la auditoría a su nombre. Hay dos direcciones:

* **Con inicio de sesión (recomendada)**: `<AppHub>/mcp`, la misma para todos. Al agregarla, la IA abre una página de AppHub que pide **usuario y contraseña**; queda conectada con esa cuenta (OAuth 2.1 con PKCE y registro dinámico de clientes, ver [`mcp/oauth.mjs`](mcp/oauth.mjs)). Quien todavía tiene la contraseña inicial tiene que cambiarla antes en la web. Los intentos fallidos tienen el mismo límite que el login.
* **Personal**: `<AppHub>/mcp/<token>`, ya autenticada, para clientes que no pueden iniciar sesión.

* **Alta**: al crear un usuario en *Usuarios* se genera su conector y se muestra la dirección para copiarla. El botón **Conector** de cada fila la vuelve a mostrar (queda auditado quién la vio). Los usuarios que ya existían reciben el suyo la primera vez que arranca esta versión.
* **Cada usuario ve la suya** en *Configuración → Mi conector MCP*.
* **La dirección personal es una llave**: quien la tenga actúa como ese usuario. **Cortar el acceso y generar una dirección nueva** corta al instante la dirección personal anterior y las IA conectadas con inicio de sesión (tienen que volver a ingresar). Desactivar al usuario también corta su conector.
* **Habilitación**: requiere `MCP_INTERNAL_KEY` en el `.env` (la generan `install.sh` y `update.sh`). Es una clave entre el backend y el servicio `mcp`; no forma parte de ninguna dirección. El token de un usuario, solo, no sirve para entrar a la API.
* **Dirección pública**: los conectores se arman con `MCP_PUBLIC_URL` (o `APPS_PATH_BASE_URL`). Para usarlos desde claude.ai tiene que ser una dirección **https alcanzable desde Internet**; dentro de la red de la empresa sirven con clientes locales (Claude Desktop, Claude Code).
* **Si hay un proxy delante de AppHub**, `/mcp`, `/mcp/…` y `/.well-known/oauth-…` tienen que llegar al mismo destino que la interfaz (el nginx de `frontend` los pasa al servicio `mcp`), sin acumular las respuestas (`proxy_buffering off`) y **sin guardar las direcciones `/mcp/…` en los logs de acceso**, porque la personal incluye el token.

Herramientas, formato de los errores y modo local: [`mcp/README.md`](mcp/README.md). Reglas que debe cumplir una app (las mismas que entrega la herramienta `guia`): [`docs/GUIA-IA-PREPARAR-APP.md`](docs/GUIA-IA-PREPARAR-APP.md).

## Actualización

```bash
./scripts/update.sh      # backup → git pull → build → up -d (las migraciones se aplican solas)
```

## Recuperación ante fallos

| Situación | Acción |
|---|---|
| Deploy fallido | Automático: rollback a la última versión exitosa. Revise el log en *Deployments*. |
| App caída | *Reiniciar* o *Recrear* desde la app; ver *Logs*. Docker la reinicia sola (`restart: unless-stopped`). |
| Base de una app dañada | *Backups → Restaurar* el `.dump` deseado. |
| Reinicio del servidor | Todos los contenedores vuelven solos. Deploys interrumpidos quedan marcados como fallidos. |
| Servidor perdido | Nuevo servidor → instalar → `./scripts/restore-platform.sh <dump> <data.tar.gz>` con el `.env` del backup (`apphub-env-*.env`) completando `MASTER_KEY` desde el gestor de contraseñas → *Deploy* de cada app (las imágenes se reconstruyen desde las versiones guardadas). |
| Se perdió `MASTER_KEY` | Los secretos no pueden recuperarse. Si el backend no arranca por la verificación de clave, agregue `MASTER_KEY_ACCEPT_NEW=true` al `.env` y `docker compose up -d`: arranca con la clave nueva. Luego recargue las variables secretas y las credenciales de Git/registries, rote las contraseñas de las bases y quite `MASTER_KEY_ACCEPT_NEW`. |

## Seguridad

* Sesión JWT en cookie `httpOnly` + `SameSite=Strict`, token CSRF de doble envío, contraseñas bcrypt, rate limiting (login: 10 intentos / 15 min).
* Cerrar sesión, cambiar o resetear la contraseña y desactivar un usuario invalidan **todas** sus sesiones abiertas (en cualquier navegador), aunque el token no haya vencido.
* RBAC granular por permiso; producción requiere `apps.deploy.prod`.
* Conector MCP: el token de cada usuario se guarda cifrado y con hash; sólo el servicio `mcp` (que conoce `MCP_INTERNAL_KEY`) puede cambiarlo por una sesión de ese usuario, y esa sesión deja de valer al regenerar la dirección, cerrar sesión o desactivar al usuario. nginx no registra las direcciones `/mcp/…` en su log.
* Secretos cifrados (AES-256-GCM) y nunca devueltos por la API.
* El socket Docker sólo lo ve el backend; los comandos se ejecutan sin shell y sólo sobre contenedores con label `ema.managed=true`.
* Validación de ZIP (zip-slip, zip-bomb, enlaces simbólicos), límites de tamaño, URLs/refs Git validadas.
* Auditoría de todas las acciones (usuario, fecha, IP, app, acción, resultado), incluidos los comandos de la terminal.
* Endurecimiento opcional: `docker-socket-proxy`, firewall que sólo exponga 80/443, `TERMINAL_ENABLED=false` en producción, `COOKIE_SECURE=true` con HTTPS.

## Desarrollo local

```bash
# PostgreSQL local y Docker en ejecución
cd backend && npm install && DATABASE_URL=postgres://apphub:apphub@localhost:5432/apphub npm run dev
cd frontend && npm install && npm run dev      # http://localhost:5173 (proxy a :4000)
```

### Tests

```bash
cd backend
npx tsx --test --test-concurrency=2 test/*.test.ts     # unitarios (no necesitan base ni Docker)

# tests de API: usan una base PostgreSQL propia que BORRAN en cada corrida (su nombre debe terminar en _test)
docker run -d --name apphub-test-db -p 127.0.0.1:15432:5432 -e POSTGRES_PASSWORD=test -e POSTGRES_DB=apphub_test postgres:16-alpine
TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:15432/apphub_test npm run test:api
```

La base de tests se crea una sola vez; después alcanza con `docker start apphub-test-db` y `docker stop apphub-test-db`.
En Windows conviene un puerto menor a 49152 (como 15432): los puertos más altos los puede reservar Hyper-V/WSL al reiniciar y el contenedor no arranca.

## Escalabilidad futura

El acceso al runtime está concentrado en `backend/src/services/docker.ts`, lo que permite agregar múltiples hosts Docker (`DOCKER_HOST` por servidor), un driver Kubernetes, réplicas balanceadas por Traefik, exportación de métricas a Prometheus/Grafana y alertas (email, Slack, Teams, webhooks) a partir de los eventos ya persistidos (deployments, health checks, auditoría).
