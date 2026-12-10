/**
 * Inicio de sesión del conector MCP (OAuth 2.1 con PKCE y registro dinámico de clientes).
 *
 * Al agregar en la IA la dirección general  <AppHub>/mcp  (sin token), la IA recibe un 401 que le indica dónde iniciar
 * sesión; abre la página de este módulo, la persona escribe su usuario y contraseña de AppHub, y la IA queda conectada
 * con la cuenta de esa persona: sus permisos, sus aplicaciones y sus cuotas.
 *
 * El token que recibe la IA es el token MCP del usuario (el mismo de su dirección personal …/mcp/<token>): generar una
 * dirección nueva en AppHub, o desactivar al usuario, corta también las conexiones hechas con inicio de sesión.
 *
 * No guarda estado en disco: los clientes registrados, los códigos y los refresh tokens van cifrados (AES-256-GCM con una
 * clave derivada de MCP_INTERNAL_KEY), así sobreviven a un reinicio del servicio. Los códigos son de un solo uso (5 min).
 */
import crypto from 'node:crypto';

const CODE_TTL_MS = 5 * 60_000;
const ACCESS_TTL_S = 7 * 24 * 3600;
const MAX_FORM = 64 * 1024;

// ───────── cifrado ─────────

export function makeBox(secret) {
  const key = crypto.createHash('sha256').update(`apphub-mcp-oauth:${secret}`).digest();
  return {
    seal(obj) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64url');
    },
    open(text) {
      try {
        const buf = Buffer.from(String(text), 'base64url');
        if (buf.length < 29) return null;
        const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
        d.setAuthTag(buf.subarray(12, 28));
        return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8'));
      } catch {
        return null;
      }
    },
  };
}

export const pkceChallenge = (verifier) => crypto.createHash('sha256').update(verifier).digest('base64url');

/** Direcciones de retorno aceptadas al registrar un cliente: https, o http sólo a la propia máquina (Claude Code, Inspector). */
export function validRedirect(uri) {
  let u;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash) return false;
  if (u.protocol === 'https:') return true;
  return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ───────── página de inicio de sesión ─────────

function loginPage({ client, redirectHost, tx, error, username }) {
  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Conectar con EMA AppHub</title>
<style>
  *{box-sizing:border-box} body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f6fb;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#1d1f33}
  .card{width:min(420px,calc(100% - 32px));background:#fff;border-radius:18px;box-shadow:0 20px 60px rgba(22,23,58,.14);overflow:hidden}
  .top{background:linear-gradient(135deg,#282964,#16173a);color:#fff;padding:22px 26px}
  .top small{display:block;letter-spacing:.14em;font-size:11px;opacity:.75;font-weight:600} .top h1{margin:6px 0 0;font-size:20px;font-weight:600}
  form{padding:22px 26px 26px;display:flex;flex-direction:column;gap:14px}
  p{margin:0;font-size:14px;line-height:1.5;color:#4a4e68} b{color:#1d1f33}
  label{display:flex;flex-direction:column;gap:6px;font-size:13px;font-weight:600;color:#282964}
  input{border:1px solid #e3e6ef;border-radius:10px;padding:10px 12px;font:inherit;font-size:15px;outline:none} input:focus{border-color:#76c6e2;box-shadow:0 0 0 3px #e6f5fb}
  .err{background:#fdecec;color:#b42323;border-radius:10px;padding:10px 12px;font-size:13px}
  .row{display:flex;gap:10px} button{flex:1;border:0;border-radius:10px;padding:11px;font:inherit;font-weight:600;cursor:pointer}
  .ok{background:#282964;color:#fff} .no{background:#eef0f7;color:#282964} .muted{font-size:12px;color:#7b8095}
</style></head>
<body><div class="card">
  <div class="top"><small>EMA APPHUB</small><h1>Conectar una IA</h1></div>
  <form method="post" autocomplete="on">
    <p><b>${esc(client)}</b> quiere conectarse a EMA AppHub con su usuario para subir, desplegar y revisar aplicaciones con sus mismos permisos.</p>
    ${error ? `<div class="err">${esc(error)}</div>` : ''}
    <input type="hidden" name="tx" value="${esc(tx)}">
    <label>Usuario o email<input name="username" value="${esc(username)}" autocomplete="username" required autofocus></label>
    <label>Contraseña<input name="password" type="password" autocomplete="current-password" required></label>
    <div class="row"><button class="no" name="action" value="deny" formnovalidate>Cancelar</button><button class="ok" name="action" value="approve">Conectar</button></div>
    <span class="muted">Después de conectar vuelve a ${esc(redirectHost)}. Puede cortar el acceso cuando quiera desde AppHub → Configuración → Mi conector MCP → Generar una dirección nueva.</span>
  </form>
</div></body></html>`;
}

function errorPage(message) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>EMA AppHub</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f4f6fb;font-family:system-ui,sans-serif}
.c{background:#fff;border-radius:16px;padding:26px;max-width:440px;box-shadow:0 20px 60px rgba(22,23,58,.14)} h1{color:#282964;font-size:19px;margin:0 0 10px} p{color:#4a4e68;margin:0;line-height:1.5}</style>
</head><body><div class="c"><h1>No se pudo conectar</h1><p>${esc(message)}</p></div></body></html>`;
}

// ───────── utilidades HTTP ─────────

async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const ch of req) {
    size += ch.length;
    if (size > MAX_FORM) throw Object.assign(new Error('Solicitud demasiado grande'), { status: 413 });
    chunks.push(ch);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if ((req.headers['content-type'] || '').includes('application/json')) {
    try { return JSON.parse(text || '{}'); } catch { return {}; }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, mcp-protocol-version', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const json = (res, status, obj, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS, ...headers }); res.end(JSON.stringify(obj)); };
const html = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http:; frame-ancestors 'none'" });
  res.end(body);
};
const oauthError = (res, status, error, description) => json(res, status, { error, error_description: description });
const redirect = (res, url) => { res.writeHead(302, { Location: url, 'Cache-Control': 'no-store' }); res.end(); };

export function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || String(req.headers['x-real-ip'] || '') || req.socket?.remoteAddress || '';
}

/**
 * @param {object} o
 * @param {string} o.secret              MCP_INTERNAL_KEY
 * @param {string} [o.publicUrl]         dirección pública de AppHub (sin / final); si falta, se arma con el Host del pedido
 * @param {(u: {username: string, password: string, client: string, ip: string}) => Promise<{token: string, username: string}>} o.login
 *        verifica usuario y contraseña (lanza un Error con .status 401/403/429 y mensaje para mostrar)
 * @param {(token: string) => Promise<boolean>} o.tokenValid   el token MCP sigue vigente (usuario activo, dirección no regenerada)
 */
export function createOAuth({ secret, publicUrl, login, tokenValid, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const box = makeBox(secret);
  const usedCodes = new Map(); // nonce → vence (códigos de un solo uso)

  const baseFor = (req) => {
    if (publicUrl) return publicUrl;
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
    return `${proto}://${host}`;
  };
  const resourceMetadataUrl = (req) => `${baseFor(req)}/.well-known/oauth-protected-resource/mcp`;

  const asMetadata = (base) => ({
    issuer: base,
    authorization_endpoint: `${base}/mcp/oauth/authorize`,
    token_endpoint: `${base}/mcp/oauth/token`,
    registration_endpoint: `${base}/mcp/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['apphub'],
    service_documentation: `${base}/configuracion`,
  });

  const openClient = (clientId) => {
    const c = typeof clientId === 'string' && clientId.startsWith('c_') ? box.open(clientId.slice(2)) : null;
    return c && c.k === 'client' && Array.isArray(c.r) ? c : null;
  };

  /** Encabezado WWW-Authenticate del 401 de /mcp: le dice a la IA dónde iniciar sesión. */
  function challenge(req, error) {
    return `Bearer resource_metadata="${resourceMetadataUrl(req)}"${error ? `, error="${error}"` : ''}`;
  }

  async function register(req, res) {
    const b = await readBody(req);
    const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
    if (!uris.length || uris.length > 10 || !uris.every(validRedirect)) {
      return oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris debe tener entre 1 y 10 direcciones https (o http://localhost)');
    }
    const name = String(b.client_name || 'Una aplicación').slice(0, 80);
    const client_id = `c_${box.seal({ k: 'client', n: name, r: uris, iat: Date.now() })}`;
    return json(res, 201, {
      client_id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
    });
  }

  /** Parámetros del pedido de autorización, validados. Error con .page = se muestra (no se puede volver a la IA). */
  function readAuthorize(p) {
    const client = openClient(p.client_id);
    if (!client) throw Object.assign(new Error('La IA no está registrada correctamente (client_id inválido). Quite el conector y vuelva a agregarlo.'), { page: true });
    const redirectUri = p.redirect_uri || (client.r.length === 1 ? client.r[0] : '');
    if (!redirectUri || !client.r.includes(redirectUri)) throw Object.assign(new Error('La dirección de retorno no coincide con la registrada por la IA.'), { page: true });
    const back = (error, description) => {
      const u = new URL(redirectUri);
      u.searchParams.set('error', error);
      if (description) u.searchParams.set('error_description', description);
      if (p.state) u.searchParams.set('state', p.state);
      return u.toString();
    };
    if (p.response_type !== 'code') throw Object.assign(new Error('response_type debe ser code'), { back: back('unsupported_response_type') });
    if (!p.code_challenge || (p.code_challenge_method || 'plain') !== 'S256') throw Object.assign(new Error('Falta PKCE S256'), { back: back('invalid_request', 'Se requiere PKCE con S256') });
    return { client, redirectUri, state: p.state || '', challenge: p.code_challenge, back };
  }

  async function authorize(req, res, url) {
    if (req.method === 'GET') {
      const p = Object.fromEntries(url.searchParams);
      let a;
      try { a = readAuthorize(p); } catch (e) { return e.back ? redirect(res, e.back) : html(res, 400, errorPage(e.message)); }
      const tx = box.seal({ k: 'tx', p: { client_id: p.client_id, redirect_uri: a.redirectUri, state: a.state, code_challenge: a.challenge, code_challenge_method: 'S256', response_type: 'code' }, exp: Date.now() + 30 * 60_000 });
      return html(res, 200, loginPage({ client: a.client.n, redirectHost: new URL(a.redirectUri).host, tx }));
    }
    if (req.method !== 'POST') return html(res, 405, errorPage('Método no permitido'));
    const b = await readBody(req);
    const tx = box.open(b.tx);
    if (!tx || tx.k !== 'tx' || tx.exp < Date.now()) return html(res, 400, errorPage('El formulario venció. Vuelva a la IA y conecte otra vez.'));
    let a;
    try { a = readAuthorize(tx.p); } catch (e) { return e.back ? redirect(res, e.back) : html(res, 400, errorPage(e.message)); }
    if (b.action === 'deny') return redirect(res, a.back('access_denied', 'La persona canceló la conexión'));
    const username = String(b.username || '').trim();
    let user;
    try {
      user = await login({ username, password: String(b.password || ''), client: a.client.n, ip: clientIp(req) });
    } catch (e) {
      await sleep(e.status === 401 ? 600 : 0);
      return html(res, e.status && e.status < 500 ? 200 : 502, loginPage({ client: a.client.n, redirectHost: new URL(a.redirectUri).host, tx: b.tx, username, error: e.message || 'No se pudo iniciar sesión' }));
    }
    const code = box.seal({ k: 'code', t: user.token, u: user.username, cid: tx.p.client_id, ru: a.redirectUri, cc: a.challenge, exp: Date.now() + CODE_TTL_MS, n: crypto.randomBytes(9).toString('base64url') });
    const back = new URL(a.redirectUri);
    back.searchParams.set('code', code);
    if (a.state) back.searchParams.set('state', a.state);
    back.searchParams.set('iss', baseFor(req));
    return redirect(res, back.toString());
  }

  const tokens = (token, clientId) => ({
    access_token: token, token_type: 'Bearer', expires_in: ACCESS_TTL_S, scope: 'apphub',
    refresh_token: `r_${box.seal({ k: 'refresh', t: token, cid: clientId })}`,
  });

  async function token(req, res) {
    if (req.method !== 'POST') return oauthError(res, 405, 'invalid_request', 'Use POST');
    const b = await readBody(req);
    if (b.grant_type === 'authorization_code') {
      const c = typeof b.code === 'string' ? box.open(b.code) : null;
      if (!c || c.k !== 'code' || c.exp < Date.now()) return oauthError(res, 400, 'invalid_grant', 'Código inválido o vencido');
      for (const [n, exp] of usedCodes) if (exp < Date.now()) usedCodes.delete(n);
      if (usedCodes.has(c.n)) return oauthError(res, 400, 'invalid_grant', 'El código ya se usó');
      if (b.client_id && b.client_id !== c.cid) return oauthError(res, 400, 'invalid_grant', 'El código es de otro cliente');
      if (b.redirect_uri && b.redirect_uri !== c.ru) return oauthError(res, 400, 'invalid_grant', 'redirect_uri no coincide');
      if (typeof b.code_verifier !== 'string' || pkceChallenge(b.code_verifier) !== c.cc) return oauthError(res, 400, 'invalid_grant', 'code_verifier inválido (PKCE)');
      usedCodes.set(c.n, c.exp);
      return json(res, 200, tokens(c.t, c.cid));
    }
    if (b.grant_type === 'refresh_token') {
      const r = typeof b.refresh_token === 'string' && b.refresh_token.startsWith('r_') ? box.open(b.refresh_token.slice(2)) : null;
      if (!r || r.k !== 'refresh') return oauthError(res, 400, 'invalid_grant', 'refresh_token inválido');
      if (b.client_id && b.client_id !== r.cid) return oauthError(res, 400, 'invalid_grant', 'El refresh_token es de otro cliente');
      // Si se generó una dirección nueva o se desactivó al usuario, hay que volver a iniciar sesión
      if (!(await tokenValid(r.t))) return oauthError(res, 400, 'invalid_grant', 'El acceso fue revocado: vuelva a conectar');
      return json(res, 200, tokens(r.t, r.cid));
    }
    return oauthError(res, 400, 'unsupported_grant_type', 'grant_type debe ser authorization_code o refresh_token');
  }

  /** Atiende las rutas de OAuth. Devuelve true si el pedido era de este módulo. */
  async function handle(req, res, url) {
    const p = url.pathname.replace(/\/+$/, '');
    if (req.method === 'OPTIONS' && (p.startsWith('/.well-known/') || p.startsWith('/mcp/oauth/'))) {
      res.writeHead(204, CORS); res.end(); return true;
    }
    if (p.startsWith('/.well-known/oauth-protected-resource')) {
      const base = baseFor(req);
      json(res, 200, { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'], scopes_supported: ['apphub'], resource_name: 'EMA AppHub' });
      return true;
    }
    if (p.startsWith('/.well-known/oauth-authorization-server') || p === '/.well-known/openid-configuration') {
      json(res, 200, asMetadata(baseFor(req)));
      return true;
    }
    try {
      if (p === '/mcp/oauth/register' && req.method === 'POST') { await register(req, res); return true; }
      if (p === '/mcp/oauth/authorize') { await authorize(req, res, url); return true; }
      if (p === '/mcp/oauth/token') { await token(req, res); return true; }
    } catch (e) {
      if (!res.headersSent) oauthError(res, e.status || 500, e.status === 413 ? 'invalid_request' : 'server_error', e.message);
      return true;
    }
    return false;
  }

  return { handle, challenge, baseFor };
}
