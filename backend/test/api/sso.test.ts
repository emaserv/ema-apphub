import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import http from 'http';
import { AddressInfo } from 'net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ADMIN, api, apiUrl, createUser, login, one, pool, start, stop } from './helpers';
import { resetSsoClient } from '../../src/services/sso';

// ───────── Logto de prueba: discovery, token y userinfo, como los responde el real ─────────
const CLIENT_ID = 'apphub-test';
const CLIENT_SECRET = 'secreto-test';
const REDIRECT_URI = 'https://apphub.test/api/sso/callback';
let logto: http.Server;
let issuer = '';
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
/** Lo que devuelve el userinfo en el próximo ingreso. */
let userinfo: Record<string, unknown> = {};
/** Último pedido al endpoint de token (para revisar PKCE, redirect_uri y credenciales). */
let tokenRequest: URLSearchParams | null = null;
let tokenAuth = '';

const microsoft = (oid: string, upn: string) => ({ sub: `logto-${oid}`, identities: { azuread: { userId: oid, details: { rawData: { userPrincipalName: upn } } } } });

async function startLogto() {
  keys = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  logto = http.createServer(async (req, res) => {
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const url = new URL(req.url!, issuer);
    if (url.pathname === '/oidc/.well-known/openid-configuration') {
      return json(200, {
        issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, userinfo_endpoint: `${issuer}/me`,
        jwks_uri: `${issuer}/jwks`, response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
      });
    }
    if (url.pathname === '/oidc/jwks') return json(200, { keys: [jwk] });
    if (url.pathname === '/oidc/token' && req.method === 'POST') {
      tokenRequest = new URLSearchParams(Buffer.concat(chunks).toString());
      tokenAuth = req.headers.authorization ?? '';
      if (tokenRequest.get('code') !== 'codigo-ok') return json(400, { error: 'invalid_grant' });
      const now = Math.floor(Date.now() / 1000);
      const idToken = await new SignJWT({ sub: String(userinfo.sub) }).setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(issuer).setAudience(CLIENT_ID).setIssuedAt(now).setExpirationTime(now + 300).sign(keys.privateKey);
      return json(200, { access_token: 'at-1', token_type: 'Bearer', expires_in: 300, id_token: idToken, scope: 'openid email profile identities' });
    }
    if (url.pathname === '/oidc/me') return json(200, userinfo);
    json(404, { error: 'not_found' });
  });
  await new Promise<void>((resolve) => logto.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(logto.address() as AddressInfo).port}/oidc`;
}

function configureSso() {
  process.env.OIDC_DISCOVERY_URL = `${issuer}/.well-known/openid-configuration`;
  process.env.OIDC_CLIENT_ID = CLIENT_ID;
  process.env.OIDC_CLIENT_SECRET = CLIENT_SECRET;
  process.env.OIDC_REDIRECT_URI = REDIRECT_URI;
  delete process.env.OIDC_CA_BUNDLE;
}

const setCookies = (res: Response) => res.headers.getSetCookie().map((c) => c.split(';')[0]).filter((c) => !c.endsWith('='));

/** Ida a /api/sso/login: devuelve la URL de Logto y la cookie con el state/PKCE. */
async function ssoStart() {
  const res = await fetch(apiUrl('/sso/login'), { redirect: 'manual' });
  assert.equal(res.status, 302);
  return { location: new URL(res.headers.get('location')!, 'http://apphub.test'), cookie: setCookies(res).join('; ') };
}

/** Ingreso completo: ida a Logto y vuelta al callback. Devuelve a dónde redirige AppHub y las cookies de sesión. */
async function ssoLogin(info: Record<string, unknown>, opts: { code?: string; state?: string; cookie?: string } = {}) {
  userinfo = info;
  const { location, cookie } = await ssoStart();
  const state = opts.state ?? location.searchParams.get('state')!;
  const res = await fetch(apiUrl(`/sso/callback?code=${opts.code ?? 'codigo-ok'}&state=${encodeURIComponent(state)}`),
    { redirect: 'manual', headers: { cookie: opts.cookie ?? cookie } });
  assert.equal(res.status, 302);
  const cookies = setCookies(res);
  return { location: res.headers.get('location'), cookie: cookies.join('; '), hasSession: cookies.some((c) => c.startsWith('ema_session=')) };
}

async function ssoUser(username: string, email: string, opts: { active?: boolean } = {}) {
  const u = await createUser('developer', username);
  await pool.query(`UPDATE users SET email=$2, active=$3 WHERE id=$1`, [u.id, email, opts.active ?? true]);
  return u;
}

before(async () => { await startLogto(); await start(); });
after(async () => { await stop(); await new Promise((r) => logto.close(r)); });
beforeEach(() => { resetSsoClient(); configureSso(); });

describe('ingreso con Microsoft (Logto)', () => {
  test('sin configurar: no se muestra el botón y /sso/login vuelve al login', async () => {
    delete process.env.OIDC_CLIENT_ID;
    assert.deepEqual((await api('GET', '/sso/status')).body, { enabled: false });
    const res = await fetch(apiUrl('/sso/login'), { redirect: 'manual' });
    assert.equal(res.headers.get('location'), '/login?sso_error=no_configurado');
  });

  test('configurado: /sso/login manda a Logto con PKCE, scope identities y directo a Microsoft', async () => {
    assert.deepEqual((await api('GET', '/sso/status')).body, { enabled: true });
    const { location, cookie } = await ssoStart();
    assert.equal(location.origin + location.pathname, `${issuer}/auth`);
    const p = location.searchParams;
    assert.equal(p.get('client_id'), CLIENT_ID);
    assert.equal(p.get('redirect_uri'), REDIRECT_URI);
    assert.equal(p.get('response_type'), 'code');
    assert.equal(p.get('scope'), 'openid email profile identities');
    assert.equal(p.get('code_challenge_method'), 'S256');
    assert.equal(p.get('direct_sign_in'), 'social:azuread');
    assert.ok(p.get('state') && p.get('code_challenge'));
    assert.match(cookie, /^ema_sso=/);
  });

  test('primer ingreso: vincula por email, abre la sesión de AppHub y queda en la auditoría', async () => {
    const u = await ssoUser('jperez', 'jperez@emaservicios.com.ar');
    const r = await ssoLogin(microsoft('oid-jperez', 'JPerez@emaservicios.com.ar'));
    assert.equal(r.location, '/');
    assert.ok(r.hasSession);

    // El token se pidió con el verificador PKCE correcto, el mismo redirect_uri y las credenciales de la app
    assert.equal(tokenRequest!.get('redirect_uri'), REDIRECT_URI);
    assert.ok(tokenRequest!.get('code_verifier'));
    // Credenciales de la app: en el header (client_secret_basic) o en el cuerpo (client_secret_post); Logto acepta las dos
    const basic = tokenAuth === `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`;
    const post = tokenRequest!.get('client_id') === CLIENT_ID && tokenRequest!.get('client_secret') === CLIENT_SECRET;
    assert.ok(basic || post, 'el pedido de token no llevó las credenciales de la app');

    const me = await fetch(apiUrl('/auth/me'), { headers: { cookie: r.cookie } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).username, 'jperez');
    assert.equal((await one(`SELECT sso_sub FROM users WHERE id=$1`, [u.id])).sso_sub, 'oid-jperez');
    assert.ok(await one(`SELECT 1 FROM audit_logs WHERE action='login' AND result='success' AND user_id=$1 AND details->>'method'='microsoft'`, [u.id]));
  });

  test('el verificador PKCE que llega a Logto corresponde al code_challenge de la ida', async () => {
    await ssoUser('pkce', 'pkce@emaservicios.com.ar');
    userinfo = microsoft('oid-pkce', 'pkce@emaservicios.com.ar');
    const { location, cookie } = await ssoStart();
    await fetch(apiUrl(`/sso/callback?code=codigo-ok&state=${location.searchParams.get('state')}`), { redirect: 'manual', headers: { cookie } });
    const expected = crypto.createHash('sha256').update(tokenRequest!.get('code_verifier')!).digest('base64url');
    assert.equal(location.searchParams.get('code_challenge'), expected);
  });

  test('ingresos siguientes lo buscan por la cuenta de Microsoft aunque cambie su UPN', async () => {
    await ssoUser('mgomez', 'mgomez@emaservicios.com.ar');
    assert.ok((await ssoLogin(microsoft('oid-mgomez', 'mgomez@emaservicios.com.ar'))).hasSession);
    const r = await ssoLogin(microsoft('oid-mgomez', 'maria.gomez@emaservicios.com.ar'));
    assert.equal(r.location, '/');
    assert.ok(r.hasSession);
  });

  test('sin usuario en AppHub, de otro dominio, inactivo o sin cuenta de Microsoft: "sin alta" y no abre sesión', async () => {
    await ssoUser('externo', 'externo@otraempresa.com');
    await ssoUser('inactivo', 'inactivo@emaservicios.com.ar', { active: false });
    const casos = [
      microsoft('oid-nadie', 'nadie@emaservicios.com.ar'),
      microsoft('oid-externo', 'externo@otraempresa.com'),
      microsoft('oid-inactivo', 'inactivo@emaservicios.com.ar'),
      { sub: 'logto-solo', email: 'jperez@emaservicios.com.ar' },
    ];
    for (const info of casos) {
      const r = await ssoLogin(info);
      assert.equal(r.location, '/login?sso_error=sin_alta', JSON.stringify(info));
      assert.equal(r.hasSession, false);
    }
    assert.ok(await one(`SELECT 1 FROM audit_logs WHERE action='login' AND result='failure' AND username='nadie@emaservicios.com.ar'`));
    assert.equal((await one(`SELECT sso_sub FROM users WHERE username='inactivo'`)).sso_sub, null, 'no se vincula un usuario inactivo');
  });

  test('un usuario vinculado que después se desactiva ya no puede entrar', async () => {
    const u = await ssoUser('baja', 'baja@emaservicios.com.ar');
    assert.ok((await ssoLogin(microsoft('oid-baja', 'baja@emaservicios.com.ar'))).hasSession);
    await pool.query(`UPDATE users SET active=false WHERE id=$1`, [u.id]);
    assert.equal((await ssoLogin(microsoft('oid-baja', 'baja@emaservicios.com.ar'))).location, '/login?sso_error=sin_alta');
  });

  test('otra cuenta de Microsoft con el email de un usuario ya vinculado no lo toma', async () => {
    await ssoUser('vinculado', 'vinculado@emaservicios.com.ar');
    assert.ok((await ssoLogin(microsoft('oid-original', 'vinculado@emaservicios.com.ar'))).hasSession);
    assert.equal((await ssoLogin(microsoft('oid-otra', 'vinculado@emaservicios.com.ar'))).location, '/login?sso_error=sin_alta');
  });

  test('state distinto, sin cookie de la ida o código rechazado por Logto: "fallo"', async () => {
    await ssoUser('fallos', 'fallos@emaservicios.com.ar');
    const info = microsoft('oid-fallos', 'fallos@emaservicios.com.ar');
    assert.equal((await ssoLogin(info, { state: 'otro-state' })).location, '/login?sso_error=fallo');
    assert.equal((await ssoLogin(info, { cookie: '' })).location, '/login?sso_error=fallo');
    assert.equal((await ssoLogin(info, { code: 'codigo-malo' })).location, '/login?sso_error=fallo');
    assert.equal((await one(`SELECT sso_sub FROM users WHERE username='fallos'`)).sso_sub, null);
  });

  test('si un admin le cambia el email se borra el vínculo; con el mismo email se mantiene', async () => {
    const u = await ssoUser('cambio', 'cambio@emaservicios.com.ar');
    assert.ok((await ssoLogin(microsoft('oid-cambio', 'cambio@emaservicios.com.ar'))).hasSession);
    const admin = await login(ADMIN.username, ADMIN.password);
    assert.equal((await api('PUT', `/users/${u.id}`, { session: admin, body: { email: 'CAMBIO@emaservicios.com.ar', fullName: 'Otro nombre' } })).status, 200);
    assert.equal((await one(`SELECT sso_sub FROM users WHERE id=$1`, [u.id])).sso_sub, 'oid-cambio');
    const list = await api('GET', '/users', { session: admin });
    assert.equal(list.body.find((x: any) => x.id === u.id).sso_linked, true);
    assert.equal((await api('PUT', `/users/${u.id}`, { session: admin, body: { email: 'nuevo@emaservicios.com.ar' } })).status, 200);
    assert.equal((await one(`SELECT sso_sub FROM users WHERE id=$1`, [u.id])).sso_sub, null);
  });
});
