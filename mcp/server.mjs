#!/usr/bin/env node
/**
 * EMA AppHub MCP — permite que una IA suba y despliegue aplicaciones en EMA AppHub.
 *
 * - Habla únicamente con la API REST de la plataforma (/api): no toca su base ni Docker.
 * - Toda herramienta devuelve el error completo (etapa, HTTP, mensaje, detalles de validación,
 *   log del deploy y últimas líneas del contenedor) para que la IA pueda corregir y reintentar.
 *
 * Dos modos:
 *   http  (MCP_TRANSPORT=http, servicio "mcp" del docker-compose): MCP remoto, siempre con la cuenta de un usuario:
 *         - https://<apphub>/mcp  → al agregarlo, la IA pide usuario y contraseña de AppHub (OAuth, ver oauth.mjs);
 *         - https://<apphub>/mcp/<token del usuario> → dirección personal, ya autenticada.
 *         En los dos casos trabaja con los permisos, las aplicaciones y las cuotas de ese usuario.
 *         El código llega como "archivos" o desde un repositorio "git".
 *   stdio (por defecto)  cliente local (Claude Desktop / Claude Code): entra con usuario y contraseña
 *         y puede subir carpetas de esa máquina ("ruta").
 *
 * Configuración (variables de entorno o archivo mcp/.env):
 *   APPHUB_URL         dirección de AppHub, p. ej. http://localhost:8080 (en Docker: http://backend:4000)
 *   MCP_INTERNAL_KEY   (modo http) clave compartida con el backend: le permite cambiar el token de un usuario por su sesión
 *   APPHUB_PUBLIC_URL  (opcional) dirección pública de AppHub, para los ejemplos de la guía
 *   APPHUB_USER / APPHUB_PASSWORD   (sólo modo stdio) usuario de AppHub con el que trabaja la IA
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import AdmZip from 'adm-zip';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createOAuth } from './oauth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ───────── configuración ─────────

function loadDotenv(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = raw.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    process.env[m[1]] = v;
  }
}
loadDotenv(path.join(HERE, '.env'));

const BASE = (process.env.APPHUB_URL || 'http://localhost:8080').trim().replace(/\/+$/, '').replace(/\/api$/, '');
const USER = (process.env.APPHUB_USER || '').trim();
const PASS = process.env.APPHUB_PASSWORD || '';
const HTTP_MODE = process.env.MCP_TRANSPORT === 'http' || process.argv.includes('--http');
// Conector por usuario: /mcp/<token del usuario>; la clave interna la comparte con el backend
const INTERNAL_KEY = (process.env.MCP_INTERNAL_KEY || '').trim();
const USER_TOKEN_RE = /^u_[0-9a-f]{48}$/;
const DEFAULT_WAIT = HTTP_MODE ? 90 : 170;
const DOCS_DIR = process.env.APPHUB_DOCS_DIR || path.join(HERE, '..', 'docs');
// Dirección con la que los usuarios entran a AppHub (para los ejemplos de la guía)
const PUBLIC_URL = (process.env.APPHUB_PUBLIC_URL || '').trim().replace(/\/+$/, '') || (HTTP_MODE ? 'https://<dominio de AppHub>' : BASE);

// ───────── errores ─────────

/** Error con contexto suficiente para que la IA sepa qué falló y cómo corregirlo. */
class ToolError extends Error {
  constructor(etapa, message, extra = {}) {
    super(message);
    this.etapa = etapa;
    this.extra = extra;
  }
}

const HINTS = [
  [/Usuario o contraseña incorrectos/i, 'Revise APPHUB_USER y APPHUB_PASSWORD. Tras 10 intentos fallidos el login se bloquea 15 minutos.'],
  [/Demasiados intentos/i, 'Login bloqueado por intentos fallidos: espere 15 minutos y corrija las credenciales.'],
  [/Requiere permiso/i, 'El rol del usuario de este conector no permite esa operación (p. ej. Desarrollador no despliega en production; Consulta sólo lee). Use otro ambiente o pida a un administrador que cambie el rol.'],
  [/Ya existe una aplicación con identificador/i, 'Ya existe una app con ese identificador: use modo "actualizar" (o "auto") para subir una versión nueva, o elija otro slug.'],
  [/cuota|quota/i, 'Se alcanzó una cuota del usuario (aplicaciones, disco o memoria). Indique memoriaMb más bajo, libere recursos o pida más cuota a un administrador.'],
  [/La ruta .* ya está asignada|la usa AppHub/i, 'Esa ruta de publicación no está disponible: indique otra en "rutaPublica" (un solo tramo en minúsculas, p. ej. "crm-ventas").'],
  [/vulnerabilidades|Trivy/i, 'El escaneo de seguridad bloqueó el deploy en production: actualice la imagen base y las dependencias con vulnerabilidades críticas, o despliegue primero en otro ambiente.'],
  [/Health check falló|Health check pendiente/i, 'La app arrancó pero no respondió al health check: debe escuchar en 0.0.0.0 (no 127.0.0.1) en el puerto interno declarado y responder con HTTP < 400 en la ruta de health check.'],
  [/reinicia en bucle|se detuvo \(exit/i, 'La app se cae al arrancar: lea las últimas líneas del contenedor, corrija el comando de inicio / variables faltantes / Dockerfile y vuelva a subir.'],
  [/no es un ZIP válido|ZIP corrupto/i, 'El archivo enviado no es un ZIP válido.'],
  [/Archivo demasiado grande|\b413\b/i, 'El paquete supera MAX_UPLOAD_MB. Excluya carpetas pesadas (parámetro "excluir") como datos, builds o binarios.'],
  [/fetch failed/i, 'No se pudo conectar con AppHub. Verifique APPHUB_URL y que la plataforma esté levantada (docker compose up -d).'],
];
function hintFor(text) {
  for (const [re, hint] of HINTS) if (re.test(text)) return hint;
  return undefined;
}

// ───────── cliente de la API ─────────

// Cada pedido HTTP corre en el contexto de su conector (als): un token de usuario → la sesión de ese usuario.
const als = new AsyncLocalStorage();
const SERVICE = '__servicio__';
const sessions = new Map(); // clave de conector → { jwt, username }
const sessionKey = () => als.getStore()?.userToken || SERVICE;
const currentUser = () => sessions.get(sessionKey())?.username || USER || '(sin sesión)';

async function rawFetch(method, apiPath, { json, form, query, timeoutMs = 60_000, auth = true, headers: extraHeaders } = {}) {
  const url = new URL(`${BASE}/api${apiPath}`);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  const headers = { Accept: 'application/json', ...extraHeaders };
  // Bearer en vez de cookie: la API no exige token CSRF cuando la sesión viaja en el header Authorization
  const jwt = auth ? sessions.get(sessionKey())?.jwt : null;
  if (jwt) headers.Authorization = `Bearer ${jwt}`;
  let body;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form();
  let res; let text;
  try {
    res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    text = await res.text();
  } catch (e) {
    const code = e?.cause?.code || e?.name || '';
    const detail = [e?.message, e?.cause?.message].filter(Boolean).join(' — ');
    throw new ToolError('conexion', `No se pudo conectar con ${url.origin}: ${code} ${detail}`.trim(), {
      endpoint: `${method} /api${apiPath}`, url: BASE,
      sugerencia: e?.name === 'TimeoutError' ? `La plataforma no respondió en ${Math.round(timeoutMs / 1000)} s.` : hintFor('fetch failed'),
    });
  }
  let data = text;
  try { data = text ? JSON.parse(text) : null; } catch { /* respuesta no JSON (texto o HTML del proxy) */ }
  return { res, data, text };
}

async function login() {
  const userToken = als.getStore()?.userToken;
  if (userToken) {
    // Conector de un usuario: el backend cambia su token MCP por una sesión de ese usuario
    const { res, data, text } = await rawFetch('POST', '/auth/mcp-session', { json: { token: userToken }, auth: false, headers: { 'X-MCP-Internal-Key': INTERNAL_KEY } });
    if (!res.ok) {
      sessions.delete(userToken);
      const msg = (data && typeof data === 'object' && data.error) || String(text).slice(0, 300) || `HTTP ${res.status}`;
      throw new ToolError('login', `Conector MCP rechazado: ${msg}`, {
        httpStatus: res.status, endpoint: 'POST /api/auth/mcp-session',
        sugerencia: res.status === 401 ? 'La dirección de este conector fue reemplazada por una nueva o el usuario está desactivado: copie la dirección actual (AppHub → Configuración → Mi conector MCP) y vuelva a agregar el conector.'
          : 'Verifique que backend y servicio mcp tengan la misma MCP_INTERNAL_KEY y que la plataforma esté actualizada.',
      });
    }
    if (sessions.size >= 2000) sessions.delete(sessions.keys().next().value); // no crecer sin límite
    sessions.set(userToken, { jwt: data.token, username: data.username });
    return data;
  }
  if (!USER || !PASS) {
    throw new ToolError('configuracion', 'Faltan las credenciales de AppHub en el servidor MCP.', {
      sugerencia: 'Defina APPHUB_URL, APPHUB_USER y APPHUB_PASSWORD en la configuración del cliente MCP (bloque "env") o en el archivo mcp/.env.',
    });
  }
  const { res, data, text } = await rawFetch('POST', '/auth/login', { json: { username: USER, password: PASS }, auth: false });
  if (!res.ok) {
    const msg = (data && typeof data === 'object' && data.error) || String(text).slice(0, 500) || `HTTP ${res.status}`;
    throw new ToolError('login', `Login rechazado: ${msg}`, { httpStatus: res.status, endpoint: 'POST /api/auth/login', usuario: USER, url: BASE, sugerencia: hintFor(msg) });
  }
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') || ''];
  const session = cookies.map((c) => /(?:^|[,\s])ema_session=([^;]+)/.exec(c)?.[1]).find(Boolean);
  if (!session) {
    throw new ToolError('login', 'El login respondió OK pero no devolvió la cookie de sesión (ema_session).', {
      url: BASE, sugerencia: 'Verifique que APPHUB_URL apunte a la interfaz de AppHub.',
    });
  }
  sessions.set(SERVICE, { jwt: decodeURIComponent(session), username: USER });
  return data;
}

/** Llama a la API autenticado. Lanza ToolError con todo el detalle si la respuesta no es 2xx. */
async function api(method, apiPath, opts = {}) {
  if (!sessions.has(sessionKey())) await login();
  let r = await rawFetch(method, apiPath, opts);
  if (r.res.status === 401) { await login(); r = await rawFetch(method, apiPath, opts); } // sesión vencida
  if (!r.res.ok) {
    const isObj = r.data && typeof r.data === 'object';
    const msg = (isObj && r.data.error) || String(r.text).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 1500) || `HTTP ${r.res.status}`;
    throw new ToolError(opts.etapa || 'api', msg, {
      httpStatus: r.res.status, endpoint: `${method} /api${apiPath}`,
      detalles: isObj ? r.data.details : undefined,
      sugerencia: hintFor(`${msg} ${r.res.status}`),
    });
  }
  return r.data;
}

// ───────── utilidades ─────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const slugify = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'app';
const SECRET_KEY_RE = /(PASS|PASSWORD|SECRET|TOKEN|KEY|PRIVATE|CREDENTIAL|DATABASE_URL)/i;
const MASK = '********';
const tail = (text, lines) => {
  const a = String(text || '').split('\n');
  while (a.length && !a[a.length - 1]) a.pop();
  return a.slice(-lines).join('\n');
};

function ok(summary, sections = {}) {
  for (const k of Object.keys(summary)) if (summary[k] === undefined) delete summary[k];
  const content = [{ type: 'text', text: JSON.stringify(summary, null, 2) }];
  for (const [title, text] of Object.entries(sections)) if (text) content.push({ type: 'text', text: `===== ${title} =====\n${text}` });
  return { content, isError: summary.ok === false };
}

function fail(e) {
  const out = e instanceof ToolError
    ? { ok: false, etapa: e.etapa, error: e.message, ...e.extra }
    : { ok: false, etapa: 'interno', error: String(e?.message || e), stack: String(e?.stack || '').split('\n').slice(0, 6).join('\n') };
  const sections = out.secciones || {};
  delete out.secciones;
  console.error('[apphub-mcp] error', JSON.stringify(out));
  return ok(out, sections);
}

const wrap = (fn) => async (args, extra) => {
  try { return await fn(args ?? {}, extra); } catch (e) { return fail(e); }
};

async function progress(extra, n, message) {
  const progressToken = extra?._meta?.progressToken;
  if (progressToken === undefined || !extra?.sendNotification) return;
  await extra.sendNotification({ method: 'notifications/progress', params: { progressToken, progress: n, message } }).catch(() => undefined);
}

/** Busca una app por id, identificador (slug) o nombre exacto. Devuelve null si no existe. */
async function findApp(ref) {
  const key = String(ref).trim();
  if (isUuid(key)) return api('GET', `/applications/${key}`, { etapa: 'buscar_app' });
  const list = await api('GET', '/applications', { etapa: 'buscar_app' });
  const slug = slugify(key);
  return list.find((a) => a.slug === key || a.slug === slug) ?? list.find((a) => a.name.toLowerCase() === key.toLowerCase()) ?? null;
}

async function requireApp(ref) {
  const app = await findApp(ref);
  if (app) return app;
  const list = await api('GET', '/applications', { etapa: 'buscar_app' });
  throw new ToolError('buscar_app', `No existe una aplicación "${ref}" visible para el usuario ${currentUser()}.`, {
    httpStatus: 404,
    aplicacionesDisponibles: list.map((a) => ({ slug: a.slug, nombre: a.name })),
    sugerencia: 'Use el slug de una aplicación existente, o subir_app para crearla.',
  });
}

// ───────── empaquetado del proyecto ─────────

const EXCLUDED_NAMES = new Set(['node_modules', '.git', '.svn', '.hg', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.next', '.nuxt',
  '.cache', '.parcel-cache', '.turbo', 'coverage', '.idea', '.vscode', '.claude', '.DS_Store', 'Thumbs.db', '__MACOSX']);
const ENV_FILE_RE = /^\.env(\.local|\..*\.local)?$/;
const EXEC_RE = /(\.sh$|^gradlew$|^mvnw$|^entrypoint[^.]*$|^docker-entrypoint[^.]*$)/i;
const PROJECT_MARKER_RE = /^(Dockerfile|package\.json|requirements\.txt|pyproject\.toml|index\.html|composer\.json|pom\.xml|build\.gradle(\.kts)?|go\.mod|manage\.py|.*\.csproj|.*\.sln)$/i;

/** Empaqueta una carpeta en un ZIP en memoria (sin dependencias instaladas ni secretos locales). */
function zipDirectory(root, extraExclude = [], includeEnv = false) {
  const zip = new AdmZip();
  const extra = new Set(extraExclude.map((s) => s.replace(/\\/g, '/').replace(/^\.?\//, '').replace(/\/+$/, '')));
  const excluded = [];
  let files = 0; let bytes = 0;
  const walk = (dir, rel) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) { excluded.push(`${r} (enlace simbólico)`); continue; }
      if (EXCLUDED_NAMES.has(ent.name) || extra.has(ent.name) || extra.has(r)) { excluded.push(r); continue; }
      if (!includeEnv && ent.isFile() && ENV_FILE_RE.test(ent.name)) { excluded.push(`${r} (secretos locales: páselos en "variables")`); continue; }
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, r);
      else if (ent.isFile()) {
        const st = fs.statSync(full);
        const mode = process.platform === 'win32' ? (EXEC_RE.test(ent.name) ? 0o755 : 0o644) : (st.mode & 0o111 ? 0o755 : 0o644);
        zip.addFile(r, fs.readFileSync(full), '', mode);
        files++; bytes += st.size;
      }
    }
  };
  walk(root, '');
  return { zip, files, bytes, excluded };
}

async function packageProject(ruta, { excluir = [], incluirEnv = false } = {}) {
  const abs = path.resolve(String(ruta));
  if (!fs.existsSync(abs)) {
    throw new ToolError('empaquetado', `La ruta no existe: ${abs}`, {
      sugerencia: 'Indique la ruta absoluta de la carpeta del proyecto (o de un .zip) en la máquina donde corre el servidor MCP.',
    });
  }
  let buffer; let info;
  try {
    if (fs.statSync(abs).isFile()) {
      if (!/\.zip$/i.test(abs)) throw new ToolError('empaquetado', `"${abs}" no es una carpeta ni un .zip.`, {});
      buffer = fs.readFileSync(abs);
      info = { origen: abs, tipo: 'zip', mb: +(buffer.length / 1048576).toFixed(2) };
    } else {
      const { zip, files, bytes, excluded } = zipDirectory(abs, excluir, incluirEnv);
      if (!files) throw new ToolError('empaquetado', `La carpeta ${abs} no contiene archivos para subir.`, { excluidos: excluded });
      buffer = zip.toBuffer();
      info = { origen: abs, tipo: 'carpeta', archivos: files, mbOriginal: +(bytes / 1048576).toFixed(2), mb: +(buffer.length / 1048576).toFixed(2), excluidos: excluded.slice(0, 60) };
      if (!fs.readdirSync(abs).some((n) => PROJECT_MARKER_RE.test(n))) {
        info.aviso = 'No se encontró Dockerfile, package.json, requirements.txt, index.html ni otro archivo de proyecto en la raíz: ¿es la carpeta correcta?';
      }
    }
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw new ToolError('empaquetado', `No se pudo leer ${abs}: ${e.message}`, { codigo: e.code });
  }
  return finalizePackage(buffer, info);
}

async function finalizePackage(buffer, info) {
  const sysInfo = await api('GET', '/system/info', { etapa: 'empaquetado' });
  const max = sysInfo?.maxUploadMb ?? 500;
  if (buffer.length > max * 1048576) {
    throw new ToolError('empaquetado', `El paquete pesa ${info.mb} MB y supera el máximo de la plataforma (${max} MB).`, {
      paquete: info, sugerencia: 'Use "excluir" para dejar afuera carpetas pesadas (datos, builds, binarios).',
    });
  }
  const form = (fields) => () => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== '') fd.append(k, String(v));
    fd.append('file', new Blob([buffer], { type: 'application/zip' }), 'proyecto.zip');
    return fd;
  };
  return { info, form };
}

// ── cargas: archivos enviados por la IA (modo remoto). Se conservan en memoria para poder reenviar sólo lo que cambió ──

const cargas = new Map(); // id → { id, files: Map<ruta, Buffer>, bytes, touched }
const CARGA_TTL_MS = 6 * 3600_000;
const CARGA_MAX_BYTES = 150 * 1048576;

const ARCHIVOS = z.array(z.object({
  ruta: z.string().min(1).max(400).describe('Ruta relativa dentro del proyecto, p. ej. "src/index.js" o "Dockerfile"'),
  contenido: z.string().describe('Contenido del archivo (texto; o base64 si base64=true)'),
  base64: z.boolean().optional().describe('true si "contenido" está en base64 (archivos binarios: imágenes, fuentes…)'),
})).max(2000).describe('Archivos del proyecto');

function cleanRel(p) {
  const r = String(p).replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+/g, '/').replace(/\/$/, '');
  if (!r || r.startsWith('/') || /^[A-Za-z]:/.test(r) || r.split('/').some((x) => x === '..' || x === '.' || x === '')) {
    throw new ToolError('empaquetado', `Ruta de archivo inválida: "${p}"`, { sugerencia: 'Use rutas relativas al proyecto, sin ".." ni barra inicial.' });
  }
  return r;
}

function upsertCarga(cargaId, archivos = [], eliminar = []) {
  const now = Date.now();
  for (const [id, c] of cargas) if (now - c.touched > CARGA_TTL_MS) cargas.delete(id);
  let c;
  if (cargaId) {
    c = cargas.get(cargaId);
    if (!c || c.owner !== sessionKey()) {
      throw new ToolError('empaquetado', `La carga "${cargaId}" ya no existe (venció o el servidor MCP se reinició).`, {
        sugerencia: 'Vuelva a enviar todos los archivos del proyecto en "archivos" (sin cargaId).',
      });
    }
  } else {
    if (cargas.size >= 30) cargas.delete([...cargas.values()].sort((x, y) => x.touched - y.touched)[0].id);
    c = { id: crypto.randomBytes(6).toString('hex'), owner: sessionKey(), files: new Map(), bytes: 0, touched: now };
    cargas.set(c.id, c);
  }
  for (const e of eliminar) { const r = cleanRel(e); for (const k of [...c.files.keys()]) if (k === r || k.startsWith(`${r}/`)) c.files.delete(k); }
  for (const f of archivos) c.files.set(cleanRel(f.ruta), Buffer.from(f.contenido, f.base64 ? 'base64' : 'utf8'));
  c.bytes = [...c.files.values()].reduce((n, b) => n + b.length, 0);
  c.touched = now;
  if (c.bytes > CARGA_MAX_BYTES) {
    throw new ToolError('empaquetado', `La carga supera ${CARGA_MAX_BYTES / 1048576} MB.`, { cargaId: c.id, sugerencia: 'Para proyectos grandes use el origen "git".' });
  }
  return c;
}

async function packageCarga(a) {
  const c = upsertCarga(a.cargaId, a.archivos, a.eliminarArchivos);
  if (!c.files.size) throw new ToolError('empaquetado', 'La carga no tiene archivos.', { cargaId: c.id });
  const zip = new AdmZip();
  for (const [r, buf] of c.files) zip.addFile(r, buf, '', EXEC_RE.test(path.posix.basename(r)) ? 0o755 : 0o644);
  const buffer = zip.toBuffer();
  const info = { tipo: 'archivos', archivos: c.files.size, kb: +(c.bytes / 1024).toFixed(1) };
  if (![...c.files.keys()].some((k) => !k.includes('/') && PROJECT_MARKER_RE.test(k))) {
    info.aviso = 'No hay Dockerfile, package.json, requirements.txt, index.html ni otro archivo de proyecto en la raíz de la carga.';
  }
  return { ...(await finalizePackage(buffer, info)), cargaId: c.id };
}

// ── origen del código: carpeta local (sólo stdio), archivos / carga, o repositorio Git ──

const GIT_SRC = z.object({
  url: z.string().min(4).max(500).describe('URL del repositorio (https://… o git@…)'),
  rama: z.string().max(200).optional(), tag: z.string().max(200).optional(), commit: z.string().max(64).optional(),
  usuario: z.string().max(120).optional().describe('Usuario, sólo para autenticación usuario/clave'),
  token: z.string().max(20000).optional().describe('Token de acceso (repos privados)'),
  subdirectorio: z.string().max(255).optional().describe('Carpeta dentro del repo donde está la app'),
}).describe('Repositorio Git como origen del código (recomendado para proyectos grandes)');

function sourceShape() {
  return {
    ...(HTTP_MODE ? {} : { ruta: z.string().optional().describe('Ruta absoluta de la carpeta del proyecto (o de un .zip) en esta máquina') }),
    archivos: ARCHIVOS.optional().describe('Archivos del proyecto (ruta relativa + contenido). Con cargaId, sólo los archivos nuevos o modificados'),
    cargaId: z.string().optional().describe('Id de una carga previa (devuelto por agregar_archivos o subir_app): reutiliza sus archivos y aplica encima los de "archivos"'),
    eliminarArchivos: z.array(z.string()).optional().describe('Con cargaId: rutas (archivos o carpetas) a quitar de la carga'),
    git: GIT_SRC.optional(),
    ...(HTTP_MODE ? {} : {
      excluir: z.array(z.string()).optional().describe('Con "ruta": carpetas/archivos extra a excluir del paquete'),
      incluirEnv: z.boolean().optional().describe('Con "ruta": true = incluye los archivos .env locales (no recomendado)'),
    }),
  };
}

function sourceKind(a) {
  if (a.git) return { tipo: 'git', nombreSugerido: a.git.url.replace(/\.git$/i, '').split(/[/:]/).filter(Boolean).pop() };
  if (a.ruta && !HTTP_MODE) return { tipo: 'ruta', nombreSugerido: path.basename(path.resolve(a.ruta)).replace(/\.zip$/i, '') };
  if (a.archivos?.length || a.cargaId) return { tipo: 'archivos' };
  throw new ToolError('parametros', 'Falta el origen del código.', {
    sugerencia: HTTP_MODE ? 'Envíe "archivos" (ruta + contenido de cada archivo), un "cargaId" previo, o "git" con la URL del repositorio.'
      : 'Indique "ruta" (carpeta local), "archivos", un "cargaId" previo, o "git".',
  });
}

const packageSource = (a) => (sourceKind(a).tipo === 'ruta' ? packageProject(a.ruta, { excluir: a.excluir, incluirEnv: a.incluirEnv }) : packageCarga(a));

const gitBody = (g) => ({
  url: g.url, authType: g.token ? (g.usuario ? 'basic' : 'token') : 'none', username: g.usuario, credential: g.token,
  branch: g.rama, tag: g.tag, commit: g.commit, subdirectory: g.subdirectorio,
});

// ───────── variables ─────────

const VARIABLES = z.array(z.object({
  clave: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Nombre de variable inválido').describe('Nombre, p. ej. API_URL'),
  valor: z.string().describe('Valor'),
  secreto: z.boolean().optional().describe('Se guarda cifrado. Por defecto se deduce del nombre (PASSWORD, SECRET, TOKEN, KEY…)'),
})).describe('Variables de entorno de la aplicación');

const toApiVar = (v) => ({ key: v.clave, value: v.valor, isSecret: v.secreto ?? SECRET_KEY_RE.test(v.clave) });

/** Agrega/actualiza variables sin borrar las existentes (los secretos actuales se conservan). */
async function mergeVariables(appRef, ambiente, variables = [], eliminar = []) {
  const current = await api('GET', `/applications/${appRef}/env`, { query: { environment: ambiente }, etapa: 'variables' });
  const drop = new Set(eliminar);
  const map = new Map();
  for (const c of current) if (!c.isSystem && !drop.has(c.key)) map.set(c.key, { key: c.key, value: c.isSecret ? MASK : c.value ?? '', isSecret: c.isSecret });
  for (const v of variables) map.set(v.clave, toApiVar(v));
  return api('PUT', `/applications/${appRef}/env`, { query: { environment: ambiente }, json: { variables: [...map.values()] }, etapa: 'variables' });
}

// ───────── deploy: espera y diagnóstico ─────────

const IN_PROGRESS = new Set(['pending', 'queued', 'running']);

async function waitDeployment(id, waitSec, extra) {
  const deadline = Date.now() + Math.max(0, waitSec) * 1000;
  let n = 0;
  for (;;) {
    const d = await api('GET', `/deployments/${id}`, { etapa: 'estado_deploy' });
    if (!IN_PROGRESS.has(d.status) || Date.now() >= deadline) return d;
    await progress(extra, ++n, `Deploy ${d.status}: ${d.current_step || 'en cola'}`);
    await sleep(3000);
  }
}

async function deployResult(d, { lineasLog = 150, base = {} } = {}) {
  const enCurso = IN_PROGRESS.has(d.status);
  const exito = d.status === 'success';
  const summary = {
    ok: exito || enCurso,
    ...base,
    deploy: {
      id: d.id, estado: d.status, paso: d.current_step, enCurso,
      aplicacion: d.application_name, slug: d.slug, ambiente: d.environment, version: d.version, versionAnterior: d.previous_version ?? undefined,
      inicio: d.started_at, fin: d.finished_at,
    },
  };
  const sections = {};
  if (enCurso) {
    summary.siguientePaso = `El deploy sigue en curso (paso "${d.current_step || 'en cola'}"). Llame a estado_deploy con deploymentId="${d.id}" para esperar el resultado.`;
    sections['LOG DEL DEPLOY (parcial)'] = tail(d.log, Math.min(lineasLog, 40));
    return ok(summary, sections);
  }
  const status = await api('GET', `/applications/${d.application_id}/status`, { query: { environment: d.environment } }).catch(() => null);
  if (status) {
    summary.url = status.environment?.url ?? undefined;
    summary.salud = status.environment?.health_status ?? undefined;
    const c = status.app?.container;
    summary.contenedor = c ? { estado: c.state, running: c.running, exitCode: c.exitCode, reinicios: c.restartCount } : null;
  }
  if (exito) {
    sections['LOG DEL DEPLOY (final)'] = tail(d.log, 15);
    return ok(summary, sections);
  }
  summary.ok = false;
  summary.etapa = `deploy:${d.current_step || 'desconocido'}`;
  summary.error = d.error || 'El deploy falló (ver log).';
  if (d.status === 'rolled_back') summary.rollback = `La plataforma volvió automáticamente a la versión ${d.previous_version}: la app sigue funcionando con la versión anterior.`;
  summary.sugerencia = hintFor(`${d.error} ${String(d.log || '').slice(-3000)}`);
  summary.siguientePaso = 'Corrija el proyecto según el error y el log, y vuelva a llamar a subir_app con la misma app (se crea una versión nueva y se redespliega).';
  sections['LOG COMPLETO DEL DEPLOY'] = tail(d.log, lineasLog);
  if (d.status !== 'rolled_back') {
    const logs = await api('GET', `/applications/${d.application_id}/logs`, { query: { environment: d.environment, tail: 80 } }).catch(() => null);
    if (logs?.lines?.length) sections['ÚLTIMAS LÍNEAS DEL CONTENEDOR'] = logs.lines.join('\n');
  }
  return ok(summary, sections);
}

// ───────── servidor MCP ─────────

function buildServer() {
const server = new McpServer({ name: 'ema-apphub', version: '1.0.0' }, {
  instructions: [
    'Herramientas para publicar aplicaciones en EMA AppHub (plataforma de despliegue Docker de EMA Servicios).',
    'Este conector trabaja con la cuenta de un usuario de AppHub: sólo ve y modifica las aplicaciones que ese usuario puede ver, con los permisos de su rol y dentro de sus cuotas.',
    `Flujo recomendado: 1) guia (reglas que debe cumplir la app: léala antes de la primera subida) → 2) subir_app con ${HTTP_MODE ? 'los archivos del proyecto ("archivos": ruta relativa + contenido) o un repositorio "git"' : 'la ruta de la carpeta del proyecto'} → 3) si devuelve ok:false, leer "etapa", "error", "detalles" y los logs adjuntos, corregir el código y volver a llamar a subir_app${HTTP_MODE ? ' enviando sólo los archivos modificados junto con el "cargaId" devuelto' : ''}.`,
    'Si subir_app responde que el deploy sigue en curso, llamar a estado_deploy hasta obtener el resultado final.',
    'Todas las respuestas son JSON con ok:true|false; los errores nunca se ocultan.',
  ].join('\n'),
});

const AMBIENTE = z.enum(['development', 'test', 'staging', 'production']);
const RO = { readOnlyHint: true, openWorldHint: true };

server.registerTool('probar_conexion', {
  title: 'Probar conexión con AppHub',
  description: 'Verifica la conexión y muestra con qué usuario trabaja este conector: rol, permisos que le faltan y cuota (aplicaciones, disco, memoria). Úsela primero si otra herramienta falla por conexión, login o permisos.',
  inputSchema: {}, annotations: RO,
}, wrap(async () => {
  const health = await rawFetch('GET', '/health', { auth: false, timeoutMs: 15_000 });
  sessions.delete(sessionKey());
  const lg = await login();
  const [me, info, quota] = await Promise.all([
    api('GET', '/auth/me'),
    api('GET', '/system/info').catch((e) => ({ error: e.message })),
    api('GET', '/auth/quota').catch(() => undefined),
  ]);
  const need = ['apps.view', 'apps.create', 'versions.create', 'apps.deploy.nonprod', 'apps.deploy.prod', 'apps.edit', 'apps.operate', 'apps.logs'];
  const faltan = need.filter((p) => !me.permissions.includes(p));
  return ok({
    ok: true, url: BASE, salud: health.data,
    usuario: { username: me.username, rol: me.roleName, debeCambiarPassword: !!lg?.mustChangePassword },
    permisosFaltantes: faltan.length ? faltan : undefined,
    aviso: faltan.length ? 'Faltan permisos: algunas herramientas devolverán 403.' : undefined,
    plataforma: info, cuota: quota,
  });
}));

server.registerTool('guia', {
  title: 'Guía para preparar apps para AppHub',
  description: 'Devuelve las reglas que debe cumplir una aplicación para desplegar bien en AppHub (puerto y PORT, health check, publicación en una ruta con X-Forwarded-Prefix, variables, PostgreSQL, volúmenes, escaneo de seguridad). Léala antes de subir una app nueva o al corregir un error de deploy.',
  inputSchema: { tema: z.enum(['preparar', 'subir', 'arquitectura']).default('preparar').describe('preparar = reglas para crear o adaptar una app · subir = instructivo de carga y operación · arquitectura = diseño de la plataforma') },
  annotations: { readOnlyHint: true },
}, wrap(async ({ tema }) => {
  const file = { preparar: 'GUIA-IA-PREPARAR-APP.md', subir: 'INSTRUCTIVO-SUBIR-APLICACIONES.md', arquitectura: '01-ARQUITECTURA.md' }[tema];
  const full = path.join(DOCS_DIR, file);
  if (!fs.existsSync(full)) throw new ToolError('guia', `No se encontró ${full}`, { sugerencia: 'Defina APPHUB_DOCS_DIR con la carpeta docs/ del repositorio de EMA AppHub.' });
  return { content: [{ type: 'text', text: fs.readFileSync(full, 'utf8').replaceAll('{{APPHUB_URL}}', PUBLIC_URL) }] };
}));

server.registerTool('listar_apps', {
  title: 'Listar aplicaciones',
  description: 'Lista las aplicaciones visibles para el usuario con su estado, versión, tecnología y URL.',
  inputSchema: { buscar: z.string().optional().describe('Filtro por nombre, slug o tecnología') },
  annotations: RO,
}, wrap(async ({ buscar }) => {
  const list = await api('GET', '/applications', { query: { search: buscar }, etapa: 'listar' });
  return ok({ ok: true, total: list.length, aplicaciones: list.map((a) => ({
    id: a.id, slug: a.slug, nombre: a.name, tecnologia: a.technology_label, estado: a.state, version: a.current_version ?? null,
    ambientes: (a.environments || []).map((e) => ({ nombre: e.name, estado: e.status, salud: e.health_status, version: e.deployed_version, url: e.url })),
  })) });
}));

server.registerTool('analizar_proyecto', {
  title: 'Analizar proyecto (sin crear nada)',
  description: 'Empaqueta el proyecto (carpeta, archivos o repositorio Git) y le pide a AppHub que lo analice: tecnología detectada, puerto, health check, advertencias y el Dockerfile que usaría. No crea ni despliega nada: sirve para validar antes de subir.',
  inputSchema: sourceShape(),
  annotations: RO,
}, wrap(async (src) => {
  const pkg = src.git ? null : await packageSource(src);
  const a = pkg
    ? await api('POST', '/applications/analyze', { form: pkg.form({ method: 'zip' }), timeoutMs: 30 * 60_000, etapa: 'analisis' })
    : await api('POST', '/applications/analyze', { json: { method: 'git', git: gitBody(src.git) }, timeoutMs: 30 * 60_000, etapa: 'analisis' });
  return ok({ ok: true, paquete: pkg?.info, cargaId: pkg?.cargaId, commit: a.commitSha, deteccion: a.detection, archivos: a.tree?.length, mbDescomprimido: +(a.sizeBytes / 1048576).toFixed(2) },
    { 'DOCKERFILE QUE SE USARÍA': a.dockerfile });
}));

server.registerTool('agregar_archivos', {
  title: 'Agregar archivos a una carga',
  description: 'Para proyectos que no entran en una sola llamada: acumula archivos en una carga (por tandas) y devuelve su cargaId, que luego se pasa a subir_app o analizar_proyecto. Sin cargaId crea una carga nueva. Las cargas se conservan unas horas en memoria.',
  inputSchema: {
    cargaId: z.string().optional().describe('Carga existente a la que agregar (omitir para crear una nueva)'),
    archivos: ARCHIVOS.default([]),
    eliminarArchivos: z.array(z.string()).optional().describe('Rutas (archivos o carpetas) a quitar de la carga'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
}, wrap(async ({ cargaId, archivos, eliminarArchivos }) => {
  const c = upsertCarga(cargaId, archivos, eliminarArchivos);
  return ok({ ok: true, cargaId: c.id, archivos: c.files.size, kb: +(c.bytes / 1024).toFixed(1), rutas: [...c.files.keys()].sort().slice(0, 500) });
}));

server.registerTool('subir_app', {
  title: 'Subir y desplegar una aplicación',
  description: [
    'Sube el proyecto a AppHub y lo despliega. El código se indica con ' + (HTTP_MODE ? '' : '"ruta" (carpeta local), ') + '"archivos" (ruta relativa + contenido), un "cargaId" previo o un repositorio "git".' +
    '  Si la app no existe la crea (detecta la tecnología y genera el Dockerfile si el proyecto no trae uno); si ya existe sube una versión nueva.',
    'Espera el resultado del deploy y devuelve la URL pública, o —si falla— la etapa (empaquetado, analisis, creacion, subida, deploy:build, deploy:health…), el error, el log completo del build/deploy y las últimas líneas del contenedor para poder corregir.',
    'No envíe node_modules ni archivos .env: las variables de entorno van en "variables" (se guardan cifradas). La respuesta incluye un cargaId para reenviar sólo los archivos modificados al corregir.',
  ].join(' '),
  inputSchema: {
    ...sourceShape(),
    nombre: z.string().min(2).max(120).optional().describe('Nombre visible de la app (obligatorio al crear si no hay slug). Para actualizar: nombre o slug de la app existente'),
    slug: z.string().max(50).optional().describe('Identificador (minúsculas y guiones; mínimo 3 caracteres). Por defecto se deriva del nombre y también define la ruta de publicación /<slug>/. Para actualizar, el slug de la app existente'),
    modo: z.enum(['auto', 'crear', 'actualizar']).default('auto').describe('auto = crea si no existe; si existe sube una versión nueva'),
    ambiente: AMBIENTE.optional().describe('Ambiente. Al crear: production por defecto (el rol Desarrollador no despliega en production: use development, test o staging). Al actualizar: el ambiente principal de la app'),
    descripcion: z.string().max(2000).optional(),
    version: z.string().regex(/^v?[0-9A-Za-z][0-9A-Za-z._-]{0,38}$/).optional().describe('Versión, p. ej. 1.2.0. Por defecto 1.0.0 al crear y se incrementa sola al actualizar'),
    comentario: z.string().max(1000).optional().describe('Comentario de la versión (qué cambió)'),
    variables: VARIABLES.optional(),
    desplegar: z.boolean().default(true).describe('false = sólo sube el código, sin desplegar'),
    esperarSegundos: z.number().int().min(0).max(1700).default(DEFAULT_WAIT).describe('Tiempo máximo a esperar el resultado del deploy antes de devolver "en curso"'),
    tecnologia: z.string().optional().describe('Sólo al crear: fuerza la tecnología en vez de la detectada (static, react, vue, angular, svelte, nextjs, nuxt, nestjs, node, python-django, python-fastapi, python-flask, python, php-laravel, php, java-maven, java-gradle, dotnet, go, docker)'),
    puertoInterno: z.number().int().min(1).max(65535).optional().describe('Sólo al crear: puerto en el que escucha la app dentro del contenedor (por defecto el detectado)'),
    healthcheck: z.string().max(200).optional().describe('Sólo al crear: ruta HTTP de health check (por defecto la detectada, normalmente /)'),
    rutaPublica: z.string().max(80).optional().describe('Sólo al crear: ruta de publicación bajo la dirección de AppHub, un solo tramo en minúsculas (por defecto el slug). AppHub le quita la ruta a cada pedido y la informa en X-Forwarded-Prefix'),
    memoriaMb: z.number().int().positive().optional().describe('Sólo al crear: límite de RAM del contenedor en MB (por defecto el de la plataforma, normalmente 512). Cuenta para la cuota de memoria del usuario'),
    volumenes: z.array(z.object({
      nombre: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,60}$/, 'Nombre de volumen inválido').describe('Nombre del volumen, p. ej. "uploads"'),
      destino: z.string().startsWith('/').max(255).describe('Carpeta dentro del contenedor, p. ej. "/app/uploads"'),
    })).max(20).optional().describe('Sólo al crear: carpetas que deben persistir entre deploys (el resto del contenedor se pierde en cada deploy)'),
    crearBaseDatos: z.boolean().optional().describe('Sólo al crear: true = crea una base PostgreSQL para la app y le pasa DATABASE_URL (y DATABASE_HOST, _PORT, _NAME, _USER, _PASSWORD)'),
    regenerarDockerfile: z.boolean().optional().describe('Sólo al actualizar: vuelve a generar el Dockerfile a partir del código nuevo'),
    lineasLog: z.number().int().min(20).max(5000).default(150).describe('Cantidad de líneas del log de deploy a devolver si falla'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
}, wrap(async (a, extra) => {
  const src = sourceKind(a);
  const nombre = a.nombre || (a.slug ? undefined : src.nombreSugerido);
  const ref = a.slug || nombre;
  if (!ref) throw new ToolError('parametros', 'Indique "nombre" o "slug" de la aplicación.', {});
  const existing = await findApp(ref);
  if (a.modo === 'crear' && existing) {
    throw new ToolError('creacion', `Ya existe la aplicación "${existing.name}" (slug ${existing.slug}).`, {
      httpStatus: 409, sugerencia: 'Use modo "actualizar" para subir una versión nueva, o indique otro nombre/slug.',
    });
  }
  if (a.modo === 'actualizar' && !existing) await requireApp(ref);

  const base = { accion: existing ? 'version_nueva' : 'app_creada' };
  const G = src.tipo === 'git' ? gitBody(a.git) : null;
  let pkg = null;
  if (!G) {
    await progress(extra, 1, 'Empaquetando proyecto');
    pkg = await packageSource(a);
    base.paquete = pkg.info;
    if (pkg.cargaId) {
      base.cargaId = pkg.cargaId;
      base.paraCorregir = `Si hay que corregir algo, llame de nuevo a subir_app con cargaId="${pkg.cargaId}" y en "archivos" sólo los archivos nuevos o modificados.`;
    }
  }
  const withCtx = (e, more = {}) => {
    if (e instanceof ToolError) e.extra = { ...e.extra, paquete: base.paquete, cargaId: base.cargaId, paraCorregir: base.paraCorregir, ...more };
    return e;
  };
  let deployment;

  try {
    if (!existing) {
      // ── app nueva: analizar → crear (→ deploy) ──
      await progress(extra, 2, 'Analizando proyecto');
      const an = G
        ? await api('POST', '/applications/analyze', { json: { method: 'git', git: G }, timeoutMs: 30 * 60_000, etapa: 'analisis' })
        : await api('POST', '/applications/analyze', { form: pkg.form({ method: 'zip' }), timeoutMs: 30 * 60_000, etapa: 'analisis' });
      const det = an.detection;
      const body = {
        name: nombre || a.slug, slug: a.slug, description: a.descripcion,
        technology: a.tecnologia || det.technology, detectedTechnology: det.technology, frameworkLabel: det.label,
        internalPort: a.puertoInterno ?? det.internalPort, healthcheckPath: a.healthcheck ?? det.healthcheckPath,
        buildConfig: det.buildConfig, stagingId: an.stagingId, version: a.version, comment: a.comentario,
        sourceType: G ? 'git' : 'zip', repository: G ?? undefined,
        dockerfile: an.dockerfile,
        environment: {
          // externalPort null: la app se publica por ruta, sin abrir un puerto del servidor (igual que el alta desde la interfaz)
          name: a.ambiente ?? 'production', externalPort: null, pathPrefix: a.rutaPublica, memoryLimitMb: a.memoriaMb, variables: (a.variables || []).map(toApiVar),
          volumes: a.volumenes?.map((v) => ({ source: v.nombre, target: v.destino, type: 'volume' })),
        },
        createDatabase: a.crearBaseDatos, deploy: a.desplegar,
      };
      // Si se fuerza otra tecnología/puerto y el proyecto no trae Dockerfile propio, se pide el Dockerfile para esa configuración
      if (!det.hasDockerfile && ((a.tecnologia && a.tecnologia !== det.technology) || (a.puertoInterno && a.puertoInterno !== det.internalPort))) {
        const p = await api('POST', '/applications/dockerfile/preview', { json: { technology: body.technology, internalPort: body.internalPort, stagingId: an.stagingId }, etapa: 'dockerfile' });
        body.dockerfile = p.dockerfile;
      }
      const deteccion = { tecnologia: body.technology, etiqueta: det.label, confianza: det.confidence, puertoInterno: body.internalPort, healthcheck: body.healthcheckPath, dockerfilePropio: det.hasDockerfile };
      await progress(extra, 3, 'Creando aplicación');
      let created;
      try {
        created = await api('POST', '/applications', { json: body, etapa: 'creacion' });
      } catch (e) {
        throw withCtx(e, { deteccion, advertencias: det.warnings });
      }
      deployment = created.deployment;
      Object.assign(base, {
        aplicacion: { id: created.application.id, slug: created.application.slug, nombre: created.application.name, ambiente: created.environment?.name },
        commit: an.commitSha, deteccion, advertencias: det.warnings?.length ? det.warnings : undefined,
      });
    } else {
      // ── app existente: (variables) → versión nueva (→ deploy) ──
      if (a.variables?.length) {
        await progress(extra, 2, 'Actualizando variables');
        await mergeVariables(existing.id, a.ambiente, a.variables);
      }
      await progress(extra, 3, 'Subiendo versión nueva');
      let up;
      if (G) {
        await api('PUT', `/applications/${existing.id}/repository`, { json: G, etapa: 'repositorio' });
        up = await api('POST', `/applications/${existing.id}/git/pull`, {
          json: { deploy: a.desplegar, version: a.version, comment: a.comentario, environment: a.ambiente }, timeoutMs: 30 * 60_000, etapa: 'git',
        });
      } else {
        up = await api('POST', `/applications/${existing.id}/upload`, {
          form: pkg.form({ environment: a.ambiente, version: a.version, comment: a.comentario, deploy: a.desplegar ? 'true' : 'false', regenerateDockerfile: a.regenerarDockerfile ? 'true' : undefined }),
          timeoutMs: 30 * 60_000, etapa: 'subida',
        });
      }
      deployment = up.deployment;
      const ignorados = ['descripcion', 'tecnologia', 'puertoInterno', 'healthcheck', 'rutaPublica', 'memoriaMb', 'volumenes', 'crearBaseDatos'].filter((k) => a[k] !== undefined);
      Object.assign(base, {
        aplicacion: { id: existing.id, slug: existing.slug, nombre: existing.name },
        version: up.version?.version, commit: up.version?.commit_sha ?? undefined,
        parametrosIgnorados: ignorados.length ? `La app ya existía: no se aplicaron ${ignorados.join(', ')} (sólo valen al crear).` : undefined,
      });
    }
  } catch (e) {
    throw withCtx(e);
  }

  if (!deployment) {
    return ok({ ok: true, ...base, deploy: null, siguientePaso: 'Código subido sin desplegar. Use operar_app con accion="redeploy" para desplegarlo.' });
  }
  const d = await waitDeployment(deployment.id, a.esperarSegundos, extra);
  return deployResult(d, { lineasLog: a.lineasLog, base });
}));

server.registerTool('estado_deploy', {
  title: 'Estado / resultado de un deploy',
  description: 'Consulta un deploy por id (o el último de una app). Si sigue en curso espera hasta esperarSegundos. Devuelve estado, paso, error, log completo y, si falló, las últimas líneas del contenedor.',
  inputSchema: {
    deploymentId: z.string().optional().describe('Id del deploy (devuelto por subir_app / operar_app)'),
    app: z.string().optional().describe('Alternativa: slug, nombre o id de la app → se usa su último deploy'),
    esperarSegundos: z.number().int().min(0).max(1700).default(Math.min(120, DEFAULT_WAIT)),
    lineasLog: z.number().int().min(20).max(5000).default(200),
  },
  annotations: RO,
}, wrap(async ({ deploymentId, app, esperarSegundos, lineasLog }, extra) => {
  let id = deploymentId;
  if (!id) {
    if (!app) throw new ToolError('parametros', 'Indique deploymentId o app.', {});
    const ap = await requireApp(app);
    const deps = await api('GET', `/applications/${ap.id}/deployments`, { etapa: 'estado_deploy' });
    if (!deps.length) throw new ToolError('estado_deploy', `La aplicación ${ap.slug} todavía no tiene deploys.`, {});
    id = deps[0].id;
  }
  const d = await waitDeployment(id, esperarSegundos, extra);
  return deployResult(d, { lineasLog });
}));

server.registerTool('estado_app', {
  title: 'Estado de una aplicación',
  description: 'Estado del ambiente (contenedor, salud, URL, versión desplegada), últimos health checks y últimos deploys. Opcionalmente ejecuta un health check ahora.',
  inputSchema: {
    app: z.string().describe('Slug, nombre o id de la aplicación'),
    ambiente: AMBIENTE.optional(),
    probarSalud: z.boolean().default(true).describe('Ejecuta un health check HTTP en este momento'),
  },
  annotations: RO,
}, wrap(async ({ app, ambiente, probarSalud }) => {
  const ap = await requireApp(app);
  const [st, deps] = await Promise.all([
    api('GET', `/applications/${ap.id}/status`, { query: { environment: ambiente }, etapa: 'estado' }),
    api('GET', `/applications/${ap.id}/deployments`, { etapa: 'estado' }),
  ]);
  const env = st.environment;
  const check = probarSalud && env.deployed_version_id
    ? await api('POST', `/applications/${ap.id}/healthcheck`, { query: { environment: env.name }, json: {} }).catch((e) => ({ error: e.message }))
    : undefined;
  return ok({
    ok: true,
    aplicacion: { id: ap.id, slug: ap.slug, nombre: ap.name, tecnologia: ap.technology_label ?? ap.technology },
    ambiente: { nombre: env.name, estado: env.status, salud: env.health_status, url: env.url, puertoInterno: env.internal_port, puertoExterno: env.external_port, ruta: env.path_prefix, dominio: env.domain, memoriaMb: env.memory_limit_mb },
    contenedor: st.app?.container ?? null, consumo: st.app?.stats ?? undefined,
    baseDeDatos: st.db ? { contenedor: st.db.container } : null,
    healthCheckAhora: check,
    ultimosHealthChecks: (st.health || []).slice(0, 5),
    ultimosDeploys: deps.slice(0, 5).map((d) => ({ id: d.id, estado: d.status, paso: d.current_step, ambiente: d.environment, version: d.version, error: d.error ?? undefined, fecha: d.created_at })),
  });
}));

server.registerTool('logs_app', {
  title: 'Logs del contenedor',
  description: 'Últimas líneas de log del contenedor de la app (o de su base PostgreSQL). Útil para diagnosticar errores en tiempo de ejecución.',
  inputSchema: {
    app: z.string().describe('Slug, nombre o id de la aplicación'),
    ambiente: AMBIENTE.optional(),
    servicio: z.enum(['app', 'db']).default('app'),
    lineas: z.number().int().min(1).max(5000).default(200),
    desde: z.string().optional().describe('Fecha/hora ISO desde la cual traer logs'),
  },
  annotations: RO,
}, wrap(async ({ app, ambiente, servicio, lineas, desde }) => {
  const ap = await requireApp(app);
  const r = await api('GET', `/applications/${ap.id}/logs`, { query: { environment: ambiente, service: servicio, tail: lineas, since: desde }, etapa: 'logs' });
  return ok({ ok: true, contenedor: r.container, lineas: r.lines.length }, { [`LOGS ${r.container}`]: r.lines.join('\n') || '(sin líneas)' });
}));

server.registerTool('ver_variables', {
  title: 'Ver variables de entorno',
  description: 'Lista las variables de entorno del ambiente. Los valores secretos se devuelven enmascarados.',
  inputSchema: { app: z.string().describe('Slug, nombre o id de la aplicación'), ambiente: AMBIENTE.optional() },
  annotations: RO,
}, wrap(async ({ app, ambiente }) => {
  const ap = await requireApp(app);
  const vars = await api('GET', `/applications/${ap.id}/env`, { query: { environment: ambiente }, etapa: 'variables' });
  return ok({ ok: true, aplicacion: ap.slug, variables: vars.map((v) => ({ clave: v.key, valor: v.value, secreto: v.isSecret, deSistema: v.isSystem })) });
}));

server.registerTool('configurar_variables', {
  title: 'Agregar / cambiar variables de entorno',
  description: 'Agrega o actualiza variables de entorno sin borrar las demás (las de sistema no se tocan). Opcionalmente elimina claves y recrea el contenedor para que tomen efecto.',
  inputSchema: {
    app: z.string().describe('Slug, nombre o id de la aplicación'),
    ambiente: AMBIENTE.optional(),
    variables: VARIABLES.default([]),
    eliminar: z.array(z.string()).optional().describe('Claves a eliminar'),
    aplicar: z.boolean().default(true).describe('Recrea el contenedor si la app está desplegada, para que lea los valores nuevos'),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
}, wrap(async ({ app, ambiente, variables, eliminar, aplicar }) => {
  const ap = await requireApp(app);
  const r = await mergeVariables(ap.id, ambiente, variables, eliminar);
  let aplicado = false;
  if (aplicar && r.restartRequired) {
    try {
      await api('POST', `/applications/${ap.id}/recreate`, { query: { environment: ambiente }, json: {}, timeoutMs: 180_000, etapa: 'recrear' });
      aplicado = true;
    } catch (e) {
      if (e instanceof ToolError) e.extra = { ...e.extra, variablesGuardadas: true, nota: 'Las variables se guardaron, pero falló recrear el contenedor.' };
      throw e;
    }
  }
  return ok({
    ok: true, aplicacion: ap.slug, actualizadas: variables.map((v) => v.clave), eliminadas: eliminar ?? [], contenedorRecreado: aplicado,
    siguientePaso: r.restartRequired && !aplicado ? 'Use operar_app accion="recreate" para que la app tome los valores nuevos.' : undefined,
  });
}));

server.registerTool('operar_app', {
  title: 'Operar una aplicación',
  description: 'start / stop / restart / recreate del contenedor, redeploy (vuelve a desplegar la versión actual; con reconstruir=true recompila la imagen) o rollback a la versión anterior exitosa. redeploy y rollback esperan el resultado y devuelven el log.',
  inputSchema: {
    app: z.string().describe('Slug, nombre o id de la aplicación'),
    accion: z.enum(['start', 'stop', 'restart', 'recreate', 'redeploy', 'rollback']),
    ambiente: AMBIENTE.optional(),
    reconstruir: z.boolean().optional().describe('Sólo redeploy: fuerza reconstruir la imagen Docker'),
    esperarSegundos: z.number().int().min(0).max(1700).default(DEFAULT_WAIT),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
}, wrap(async ({ app, accion, ambiente, reconstruir, esperarSegundos }, extra) => {
  const ap = await requireApp(app);
  if (accion === 'redeploy' || accion === 'rollback') {
    const dep = accion === 'redeploy'
      ? await api('POST', `/applications/${ap.id}/deploy`, { query: { environment: ambiente }, json: { forceRebuild: !!reconstruir }, etapa: 'deploy' })
      : await api('POST', `/applications/${ap.id}/rollback`, { query: { environment: ambiente }, json: {}, etapa: 'rollback' });
    const d = await waitDeployment(dep.id, esperarSegundos, extra);
    return deployResult(d, { base: { accion } });
  }
  try {
    const r = await api('POST', `/applications/${ap.id}/${accion}`, { query: { environment: ambiente }, json: {}, timeoutMs: 180_000, etapa: accion });
    return ok({ ok: true, aplicacion: ap.slug, accion, estado: r.status });
  } catch (e) {
    if (e instanceof ToolError) {
      const logs = await api('GET', `/applications/${ap.id}/logs`, { query: { environment: ambiente, tail: 60 } }).catch(() => null);
      if (logs?.lines?.length) e.extra = { ...e.extra, secciones: { 'ÚLTIMAS LÍNEAS DEL CONTENEDOR': logs.lines.join('\n') } };
    }
    throw e;
  }
}));

return server;
}

process.on('unhandledRejection', (e) => console.error('[apphub-mcp] unhandledRejection', e));
process.on('uncaughtException', (e) => console.error('[apphub-mcp] uncaughtException', e));

// node server.mjs --probar  → prueba URL y credenciales desde la consola (lo usa activar.bat) y termina
if (process.argv.includes('--probar')) {
  try {
    await login();
    const me = await api('GET', '/auth/me');
    console.log(`OK: conectado a ${BASE} como ${me.username} (${me.roleName})`);
    process.exit(0);
  } catch (e) {
    console.log(`ERROR [${e.etapa || 'interno'}]: ${e.message}`);
    if (e.extra?.sugerencia) console.log(e.extra.sugerencia);
    process.exit(1);
  }
}

if (!HTTP_MODE) {
  await buildServer().connect(new StdioServerTransport());
  console.error(`[apphub-mcp] listo (stdio) · ${BASE} · usuario ${USER || '(sin configurar)'}`);
} else {
  // ───────── modo remoto: Streamable HTTP sin estado en /mcp/<token del usuario> (o /mcp con Authorization: Bearer <token>) ─────────
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const PORT = Number(process.env.PORT || 3000);
  const MAX_BODY = 200 * 1048576;
  const ENABLED = INTERNAL_KEY.length >= 24;
  const sendJson = (res, status, obj, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(obj)); };
  const rpcError = (res, status, message, headers) => sendJson(res, status, { jsonrpc: '2.0', error: { code: -32000, message }, id: null }, headers);

  /** Llamada interna al backend (con la clave compartida). */
  const internal = async (apiPath, body, headers = {}) => {
    const r = await fetch(`${BASE}/api${apiPath}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MCP-Internal-Key': INTERNAL_KEY, ...headers }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    let data = null;
    try { data = await r.json(); } catch { /* sin cuerpo JSON */ }
    return { ok: r.ok, status: r.status, data };
  };
  // Inicio de sesión del conector (OAuth): la dirección general <AppHub>/mcp pide usuario y contraseña al agregarla
  const oauth = ENABLED ? createOAuth({
    secret: INTERNAL_KEY,
    publicUrl: (process.env.APPHUB_PUBLIC_URL || '').trim().replace(/\/+$/, '') || undefined,
    login: async ({ username, password, client, ip }) => {
      let r;
      try { r = await internal('/auth/mcp-login', { username, password, client }, { 'X-MCP-Client-IP': ip }); } catch {
        throw Object.assign(new Error('AppHub no respondió. Intente de nuevo en unos minutos.'), { status: 502 });
      }
      if (!r.ok) throw Object.assign(new Error(r.data?.error || `Error ${r.status}`), { status: r.status });
      return r.data;
    },
    tokenValid: async (token) => (await internal('/auth/mcp-session', { token }).catch(() => ({ ok: false }))).ok,
  }) : null;

  http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (oauth && (await oauth.handle(req, res, url))) return;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] !== 'mcp') return rpcError(res, 404, 'No encontrado');
      if (parts[1] === 'health' && parts.length === 2) return sendJson(res, 200, { ok: true, porUsuario: ENABLED });
      if (!ENABLED) return rpcError(res, 503, 'El conector MCP no está habilitado: falta MCP_INTERNAL_KEY en el .env de EMA AppHub.');
      const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')?.[1];
      const given = parts.length === 2 ? parts[1] : parts.length === 1 ? bearer : null;
      let store = null;
      if (given && USER_TOKEN_RE.test(given)) {
        store = { userToken: given };
        // Sesión guardada: se verifica en cada pedido (barato, sin auditoría). Si se cortó el acceso (dirección nueva,
        // usuario desactivado o cerró sesión), se intenta una nueva; si tampoco se puede, la IA recibe el 401 al instante.
        if (sessions.has(given)) {
          const alive = await als.run(store, () => rawFetch('GET', '/auth/me', { timeoutMs: 15_000 })).catch(() => null);
          if (alive?.res.status === 401) sessions.delete(given);
        }
        if (!sessions.has(given)) {
          try { await als.run(store, login); } catch (e) {
            await sleep(700);
            const revoked = e.extra?.httpStatus === 401;
            // Con la dirección general, un 401 con WWW-Authenticate hace que la IA vuelva a pedir usuario y contraseña
            return rpcError(res, revoked ? 401 : 502, e.message, revoked && parts.length === 1 && oauth ? { 'WWW-Authenticate': oauth.challenge(req, 'invalid_token') } : undefined);
          }
        }
      }
      if (!store) {
        // Dirección general sin token: 401 que indica dónde iniciar sesión (la IA abre la página de login de AppHub)
        if (parts.length === 1 && !given && oauth) {
          return rpcError(res, 401, 'Este conector pide iniciar sesión con su usuario de AppHub.', { 'WWW-Authenticate': oauth.challenge(req) });
        }
        await sleep(700); // frena intentos de adivinar el token
        return rpcError(res, 401, 'Dirección de conector inválida.', parts.length === 1 && oauth ? { 'WWW-Authenticate': oauth.challenge(req, 'invalid_token') } : undefined);
      }
      if (req.method !== 'POST') return rpcError(res, 405, 'Método no permitido: este servidor MCP sólo acepta POST (Streamable HTTP sin sesión).', { Allow: 'POST' });
      const chunks = []; let size = 0;
      for await (const ch of req) {
        size += ch.length;
        if (size > MAX_BODY) return rpcError(res, 413, 'Solicitud demasiado grande: envíe los archivos en tandas con agregar_archivos o use el origen "git".');
        chunks.push(ch);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'JSON inválido' }, id: null }); }
      await als.run(store, async () => {
        const server = buildServer();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => { transport.close().catch(() => undefined); server.close().catch(() => undefined); });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      });
    } catch (e) {
      console.error('[apphub-mcp] http', e);
      if (!res.headersSent) rpcError(res, 500, `Error interno del servidor MCP: ${e.message}`);
      else res.end();
    }
  }).listen(PORT, () => console.error(`[apphub-mcp] listo (http :${PORT}/mcp con inicio de sesión y /mcp/<token del usuario>) · plataforma ${BASE} · conector: ${ENABLED ? 'habilitado' : 'DESHABILITADO (falta MCP_INTERNAL_KEY)'}`));
}
