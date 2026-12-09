import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { createOAuth, makeBox, pkceChallenge, validRedirect } from '../oauth.mjs';

/** Inicio de sesión del conector (OAuth 2.1 + PKCE + registro dinámico) contra un "backend" falso. */
const USERS = { ana: { password: 'Clave12345x', token: `u_${'a'.repeat(48)}` }, nueva: { password: 'Clave12345x', mustChange: true } };
const revoked = new Set();
let base = '';
let server;

before(async () => {
  const oauth = createOAuth({
    secret: 'clave-interna-de-prueba-0123456789', sleep: async () => undefined,
    login: async ({ username, password }) => {
      const u = USERS[username];
      if (!u || u.password !== password) throw Object.assign(new Error('Usuario o contraseña incorrectos'), { status: 401 });
      if (u.mustChange) throw Object.assign(new Error('Antes de conectar una IA tiene que cambiar su contraseña inicial'), { status: 403 });
      return { token: u.token, username };
    },
    tokenValid: async (t) => !revoked.has(t),
  });
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (await oauth.handle(req, res, url)) return;
    res.writeHead(401, { 'WWW-Authenticate': oauth.challenge(req) }); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const form = (o) => new URLSearchParams(o).toString();
const post = (path, body, type = 'application/x-www-form-urlencoded') =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': type }, body: type.includes('json') ? JSON.stringify(body) : form(body), redirect: 'manual' });

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const verifier = crypto.randomBytes(32).toString('base64url');
let clientId = '';

async function startLogin(extra = {}) {
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, state: 'xyz', code_challenge: pkceChallenge(verifier), code_challenge_method: 'S256', ...extra });
  const r = await fetch(`${base}/mcp/oauth/authorize?${q}`, { redirect: 'manual' });
  const page = await r.text();
  return { r, page, tx: /name="tx" value="([^"]+)"/.exec(page)?.[1] };
}
async function getCode() {
  const { tx } = await startLogin();
  const r = await post('/mcp/oauth/authorize', { tx, username: 'ana', password: 'Clave12345x', action: 'approve' });
  return new URL(r.headers.get('location')).searchParams.get('code');
}

describe('utilidades', () => {
  test('cifrado: lo sellado se abre, lo alterado no', () => {
    const box = makeBox('x'.repeat(30));
    const s = box.seal({ a: 1 });
    assert.deepEqual(box.open(s), { a: 1 });
    assert.equal(box.open(s.slice(0, -2) + 'AA'), null);
    assert.equal(makeBox('y'.repeat(30)).open(s), null, 'con otra clave no se abre');
  });
  test('direcciones de retorno', () => {
    assert.ok(validRedirect(REDIRECT));
    assert.ok(validRedirect('http://localhost:6274/oauth/callback'));
    assert.ok(validRedirect('http://127.0.0.1:33418/callback'));
    for (const bad of ['http://evil.com/cb', 'javascript:alert(1)', 'https://x.com/cb#f', 'nada']) assert.ok(!validRedirect(bad), bad);
  });
});

describe('descubrimiento', () => {
  test('metadatos del recurso y del servidor de autorización', async () => {
    const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.equal(pr.resource, `${base}/mcp`);
    assert.deepEqual(pr.authorization_servers, [base]);
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.equal(as.issuer, base);
    assert.equal(as.authorization_endpoint, `${base}/mcp/oauth/authorize`);
    assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
    assert.equal((await fetch(`${base}/.well-known/openid-configuration`)).status, 200);
  });
  test('el 401 indica dónde están los metadatos', async () => {
    const r = await fetch(`${base}/mcp`, { method: 'POST' });
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
  });
});

describe('registro e inicio de sesión', () => {
  test('registro dinámico', async () => {
    const bad = await post('/mcp/oauth/register', { redirect_uris: ['http://evil.com/cb'] }, 'application/json');
    assert.equal(bad.status, 400);
    const r = await post('/mcp/oauth/register', { client_name: 'Claude', redirect_uris: [REDIRECT] }, 'application/json');
    assert.equal(r.status, 201);
    const c = await r.json();
    assert.match(c.client_id, /^c_/);
    assert.equal(c.token_endpoint_auth_method, 'none');
    clientId = c.client_id;
  });

  test('la página pide usuario y contraseña y muestra quién se conecta', async () => {
    const { r, page, tx } = await startLogin();
    assert.equal(r.status, 200);
    assert.match(page, /<b>Claude<\/b> quiere conectarse/);
    assert.match(page, /name="password"/);
    assert.ok(tx);
  });

  test('cliente o retorno inválidos: no redirige a ningún lado', async () => {
    assert.equal((await startLogin({ client_id: 'c_basura' })).r.status, 400);
    assert.equal((await startLogin({ redirect_uri: 'https://otro.com/cb' })).r.status, 400);
  });

  test('sin PKCE vuelve a la IA con error', async () => {
    const { r } = await startLogin({ code_challenge: '' });
    assert.equal(r.status, 302);
    assert.equal(new URL(r.headers.get('location')).searchParams.get('error'), 'invalid_request');
  });

  test('contraseña incorrecta: muestra el error y deja reintentar', async () => {
    const { tx } = await startLogin();
    const r = await post('/mcp/oauth/authorize', { tx, username: 'ana', password: 'mal', action: 'approve' });
    assert.equal(r.status, 200);
    const page = await r.text();
    assert.match(page, /Usuario o contraseña incorrectos/);
    assert.match(page, /value="ana"/);
  });

  test('usuario que debe cambiar la contraseña: no se conecta', async () => {
    const { tx } = await startLogin();
    const page = await (await post('/mcp/oauth/authorize', { tx, username: 'nueva', password: 'Clave12345x', action: 'approve' })).text();
    assert.match(page, /cambiar su contraseña inicial/);
  });

  test('cancelar vuelve a la IA con access_denied', async () => {
    const { tx } = await startLogin();
    const r = await post('/mcp/oauth/authorize', { tx, action: 'deny' });
    const loc = new URL(r.headers.get('location'));
    assert.equal(loc.searchParams.get('error'), 'access_denied');
    assert.equal(loc.searchParams.get('state'), 'xyz');
  });

  test('formulario alterado: no sirve', async () => {
    const r = await post('/mcp/oauth/authorize', { tx: 'basura', username: 'ana', password: 'Clave12345x', action: 'approve' });
    assert.equal(r.status, 400);
  });
});

describe('tokens', () => {
  test('código → token de acceso (el token MCP del usuario)', async () => {
    const { tx } = await startLogin();
    const r = await post('/mcp/oauth/authorize', { tx, username: 'ana', password: 'Clave12345x', action: 'approve' });
    assert.equal(r.status, 302);
    const loc = new URL(r.headers.get('location'));
    assert.equal(loc.origin + loc.pathname, REDIRECT);
    assert.equal(loc.searchParams.get('state'), 'xyz');
    const code = loc.searchParams.get('code');
    const t = await post('/mcp/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT });
    assert.equal(t.status, 200);
    const tok = await t.json();
    assert.equal(tok.access_token, USERS.ana.token);
    assert.equal(tok.token_type, 'Bearer');
    assert.match(tok.refresh_token, /^r_/);
    // el código es de un solo uso
    const again = await post('/mcp/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT });
    assert.equal((await again.json()).error, 'invalid_grant');
  });

  test('PKCE: con otro verifier no entrega el token', async () => {
    const code = await getCode();
    const r = await post('/mcp/oauth/token', { grant_type: 'authorization_code', code, code_verifier: 'otro-verifier-que-no-es-el-mismo-1234567890', client_id: clientId });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error_description, /PKCE/);
  });

  test('el código no sirve para otro cliente ni otro retorno', async () => {
    let code = await getCode();
    assert.equal((await post('/mcp/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: 'c_otro' })).status, 400);
    code = await getCode();
    assert.equal((await post('/mcp/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: 'https://otro.com' })).status, 400);
  });

  test('refresh: renueva mientras el acceso siga vigente; si se cortó, hay que volver a iniciar sesión', async () => {
    const code = await getCode();
    const tok = await (await post('/mcp/oauth/token', { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId })).json();
    const r = await post('/mcp/oauth/token', { grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: clientId });
    assert.equal((await r.json()).access_token, USERS.ana.token);
    revoked.add(USERS.ana.token);
    const r2 = await post('/mcp/oauth/token', { grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: clientId });
    assert.equal((await r2.json()).error, 'invalid_grant');
    revoked.delete(USERS.ana.token);
  });

  test('grant_type desconocido', async () => {
    assert.equal((await (await post('/mcp/oauth/token', { grant_type: 'password' })).json()).error, 'unsupported_grant_type');
  });
});
