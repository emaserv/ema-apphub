import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, api, createUser, login, newApp, one, pool, Session, start, stop } from './helpers';
import { config } from '../../src/config';
import { ensureAllMcpTokens } from '../../src/services/mcp';

/**
 * Conector MCP por usuario: cada usuario tiene su dirección …/mcp/<token>. El servicio "mcp" cambia ese token
 * por una sesión del usuario (POST /auth/mcp-session, con la clave interna) y trabaja con sus permisos y sus apps.
 */
const KEY = 'clave-interna-de-prueba-0123456789';
const tokenOf = (url: string) => url.split('/mcp/')[1];
/** Lo que hace el servicio "mcp": token del usuario + clave interna → sesión de ese usuario. */
const mcpSession = (token: string, key: string | null = KEY) =>
  api('POST', '/auth/mcp-session', { body: { token }, headers: key ? { 'x-mcp-internal-key': key } : {} });

let su: Session;
let nuevo: any; // usuario creado por la API (rol Usuario)
let nuevoToken = '';
let appAdmin = '';

before(async () => {
  await start();
  config.mcpInternalKey = KEY;
  config.mcpPublicUrl = 'https://apphub.test';
  su = await login(ADMIN.username, ADMIN.password);
  appAdmin = (await api('POST', '/applications', { session: su, body: newApp('App del Admin') })).body.application.id;
});
after(stop);

describe('alta del conector', () => {
  test('al crear un usuario se crea su conector y se devuelve la dirección', async () => {
    const r = await api('POST', '/users', { session: su,
      body: { username: 'ia-uno', email: 'ia1@test.local', fullName: 'IA Uno', role: 'user', password: 'Clave12345x' } });
    assert.equal(r.status, 201);
    nuevo = r.body;
    assert.equal(nuevo.mcp.enabled, true);
    assert.match(nuevo.mcp.url, /^https:\/\/apphub\.test\/mcp\/u_[0-9a-f]{48}$/);
    assert.equal(nuevo.mcp.lastUsedAt, null);
    nuevoToken = tokenOf(nuevo.mcp.url);
    const row = await one(`SELECT mcp_token_hash, mcp_token_enc FROM users WHERE id=$1`, [nuevo.id]);
    assert.ok(row.mcp_token_hash && row.mcp_token_enc, 'el token debe quedar guardado (hash + cifrado)');
    assert.ok(!row.mcp_token_enc.includes(nuevoToken) && row.mcp_token_hash !== nuevoToken, 'el token no se guarda en claro');
  });

  test('cada usuario tiene un conector distinto', async () => {
    const r = await api('POST', '/users', { session: su,
      body: { username: 'ia-dos', email: 'ia2@test.local', fullName: 'IA Dos', role: 'developer', password: 'Clave12345x' } });
    assert.equal(r.status, 201);
    assert.notEqual(r.body.mcp.url, nuevo.mcp.url);
  });

  test('los usuarios que ya existían reciben el suyo al arrancar', async () => {
    const viejo = await createUser('developer', 'dev-viejo'); // directo en la base: sin conector
    assert.equal((await one(`SELECT mcp_token_hash FROM users WHERE id=$1`, [viejo.id])).mcp_token_hash, null);
    assert.ok((await ensureAllMcpTokens()) >= 1);
    assert.ok((await one(`SELECT mcp_token_hash FROM users WHERE id=$1`, [viejo.id])).mcp_token_hash);
    assert.equal(await ensureAllMcpTokens(), 0, 'no regenera los que ya tienen');
  });

  test('el usuario ve su propia dirección y es siempre la misma', async () => {
    const s = await login('ia-uno', 'Clave12345x');
    const a = await api('GET', '/auth/mcp', { session: s });
    assert.equal(a.status, 200);
    assert.equal(a.body.url, nuevo.mcp.url);
    assert.equal((await api('GET', '/auth/mcp', { session: s })).body.url, nuevo.mcp.url);
  });
});

describe('sesión del conector (servicio mcp → API)', () => {
  test('exige la clave interna', async () => {
    assert.equal((await mcpSession(nuevoToken, null)).status, 403);
    assert.equal((await mcpSession(nuevoToken, 'otra-clave-interna-0123456789abcdef')).status, 403);
  });

  test('rechaza tokens que no existen', async () => {
    assert.equal((await mcpSession(`u_${'0'.repeat(48)}`)).status, 401);
    assert.equal((await mcpSession('cualquier-cosa')).status, 401);
  });

  test('el token MCP solo no sirve para entrar a la API', async () => {
    assert.equal((await api('GET', '/auth/me', { token: nuevoToken })).status, 401);
  });

  test('con token y clave da una sesión de ESE usuario, con sus permisos y sus aplicaciones', async () => {
    const r = await mcpSession(nuevoToken);
    assert.equal(r.status, 200);
    assert.equal(r.body.username, 'ia-uno');
    const me = await api('GET', '/auth/me', { token: r.body.token });
    assert.equal(me.status, 200);
    assert.equal(me.body.username, 'ia-uno');
    assert.equal(me.body.role, 'user');
    // Rol Usuario: no ve la app del admin, sí la que crea por el conector (sin cookie no hace falta CSRF)
    assert.deepEqual((await api('GET', '/applications', { token: r.body.token })).body, []);
    assert.equal((await api('GET', `/applications/${appAdmin}`, { token: r.body.token })).status, 404);
    const c = await api('POST', '/applications', { token: r.body.token, body: newApp('App por IA') });
    assert.equal(c.status, 201);
    assert.equal((await api('GET', '/applications', { token: r.body.token })).body.length, 1);
    assert.equal((await one(`SELECT u.username FROM applications a JOIN users u ON u.id=a.author_id WHERE a.id=$1`, [c.body.application.id])).username, 'ia-uno');
    // y no puede lo que su rol no permite
    assert.equal((await api('GET', '/users', { token: r.body.token })).status, 403);
  });

  test('registra el uso y queda en la auditoría a nombre del usuario', async () => {
    const list = (await api('GET', '/users', { session: su })).body;
    assert.ok(list.find((u: any) => u.username === 'ia-uno').mcp_last_used_at);
    assert.equal(list.find((u: any) => u.username === 'ia-dos').mcp_last_used_at, null);
    assert.ok(await one(`SELECT 1 FROM audit_logs WHERE action='mcp_session' AND username='ia-uno'`));
  });

  test('si el usuario cierra sesión, la del conector deja de valer y el servicio obtiene otra', async () => {
    const r = await mcpSession(nuevoToken);
    const s = await login('ia-uno', 'Clave12345x');
    await api('POST', '/auth/logout', { session: s });
    assert.equal((await api('GET', '/auth/me', { token: r.body.token })).status, 401);
    const r2 = await mcpSession(nuevoToken);
    assert.equal((await api('GET', '/auth/me', { token: r2.body.token })).status, 200);
  });

  test('sin MCP_INTERNAL_KEY el conector queda deshabilitado', async () => {
    config.mcpInternalKey = '';
    try {
      assert.equal((await mcpSession(nuevoToken)).status, 503);
      const s = await login('ia-uno', 'Clave12345x');
      assert.equal((await api('GET', '/auth/mcp', { session: s })).body.enabled, false);
    } finally { config.mcpInternalKey = KEY; }
  });
});

describe('administración de conectores', () => {
  test('sólo quien administra usuarios ve el conector de otro, y queda auditado', async () => {
    const dev = await login('ia-dos', 'Clave12345x');
    assert.equal((await api('GET', `/users/${nuevo.id}/mcp`, { session: dev })).status, 403);
    assert.equal((await api('POST', `/users/${nuevo.id}/mcp/regenerate`, { session: dev, body: {} })).status, 403);
    const r = await api('GET', `/users/${nuevo.id}/mcp`, { session: su });
    assert.equal(r.status, 200);
    assert.equal(r.body.url, nuevo.mcp.url);
    assert.ok(await one(`SELECT 1 FROM audit_logs WHERE action='mcp_token_view' AND entity_id=$1`, [nuevo.id]));
    assert.equal((await api('GET', '/users/no-existe/mcp', { session: su })).status, 404);
  });

  test('generar una dirección nueva invalida la anterior', async () => {
    const abierta = await mcpSession(nuevoToken);
    assert.equal((await api('GET', '/auth/me', { token: abierta.body.token })).status, 200);
    const r = await api('POST', `/users/${nuevo.id}/mcp/regenerate`, { session: su, body: {} });
    assert.equal(r.status, 200);
    assert.notEqual(r.body.url, nuevo.mcp.url);
    assert.equal((await mcpSession(nuevoToken)).status, 401);
    assert.equal((await api('GET', '/auth/me', { token: abierta.body.token })).status, 401, 'la sesión abierta con la dirección vieja también se corta');
    nuevoToken = tokenOf(r.body.url);
    assert.equal((await mcpSession(nuevoToken)).status, 200);
  });

  test('el usuario puede regenerar la suya', async () => {
    const s = await login('ia-uno', 'Clave12345x');
    const r = await api('POST', '/auth/mcp/regenerate', { session: s, body: {} });
    assert.equal(r.status, 200);
    assert.equal((await mcpSession(nuevoToken)).status, 401);
    nuevoToken = tokenOf(r.body.url);
    assert.equal((await mcpSession(nuevoToken)).status, 200);
  });

  test('un usuario desactivado pierde el conector', async () => {
    const before = await mcpSession(nuevoToken);
    assert.equal((await api('PUT', `/users/${nuevo.id}`, { session: su, body: { active: false } })).status, 200);
    assert.equal((await mcpSession(nuevoToken)).status, 401);
    assert.equal((await api('GET', '/auth/me', { token: before.body.token })).status, 401);
  });
});

describe('conector con inicio de sesión (OAuth): verificación de usuario y contraseña', () => {
  const mcpLogin = (body: any, opts: { key?: string | null; ip?: string } = {}) =>
    api('POST', '/auth/mcp-login', { body, headers: { ...(opts.key === null ? {} : { 'x-mcp-internal-key': opts.key ?? KEY }), ...(opts.ip ? { 'x-mcp-client-ip': opts.ip } : {}) } });
  let ana: { id: string; username: string; password: string };

  before(async () => {
    ana = await createUser('developer', 'ana-oauth');
  });

  test('la información del conector trae la dirección general', async () => {
    const s = await login('ana-oauth', 'Clave12345x');
    const r = await api('GET', '/auth/mcp', { session: s });
    assert.equal(r.body.loginUrl, 'https://apphub.test/mcp');
  });

  test('exige la clave interna', async () => {
    assert.equal((await mcpLogin({ username: 'ana-oauth', password: 'Clave12345x' }, { key: null })).status, 403);
    assert.equal((await mcpLogin({ username: 'ana-oauth', password: 'Clave12345x' }, { key: 'otra-clave-interna-0123456789abcdef' })).status, 403);
  });

  test('con usuario y contraseña correctos devuelve el token MCP del usuario', async () => {
    const r = await mcpLogin({ username: 'ana-oauth', password: 'Clave12345x', client: 'Claude' }, { ip: '203.0.113.7' });
    assert.equal(r.status, 200);
    assert.match(r.body.token, /^u_[0-9a-f]{48}$/);
    assert.equal(r.body.username, 'ana-oauth');
    const s = await login('ana-oauth', 'Clave12345x');
    assert.equal(tokenOf((await api('GET', '/auth/mcp', { session: s })).body.url), r.body.token, 'es el mismo que el de su dirección personal');
    // y sirve para el servicio mcp
    assert.equal((await mcpSession(r.body.token)).status, 200);
    const a = await one(`SELECT details FROM audit_logs WHERE action='mcp_login' AND username='ana-oauth' AND result='success'`);
    assert.equal(a.details.client, 'Claude');
  });

  test('contraseña incorrecta o usuario inexistente: 401', async () => {
    assert.equal((await mcpLogin({ username: 'ana-oauth', password: 'mal' }, { ip: '203.0.113.8' })).status, 401);
    assert.equal((await mcpLogin({ username: 'nadie', password: 'Clave12345x' }, { ip: '203.0.113.8' })).status, 401);
    assert.ok(await one(`SELECT 1 FROM audit_logs WHERE action='mcp_login' AND result='failure'`));
  });

  test('quien todavía tiene la contraseña inicial tiene que cambiarla antes', async () => {
    await pool.query(`UPDATE users SET must_change_password=true WHERE id=$1`, [ana.id]);
    const r = await mcpLogin({ username: 'ana-oauth', password: 'Clave12345x' }, { ip: '203.0.113.9' });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /cambiar su contraseña/);
    await pool.query(`UPDATE users SET must_change_password=false WHERE id=$1`, [ana.id]);
  });

  test('límite de intentos por IP de la persona y usuario', async () => {
    for (let i = 0; i < 10; i++) await mcpLogin({ username: 'ana-oauth', password: 'mal' }, { ip: '198.51.100.1' });
    assert.equal((await mcpLogin({ username: 'ana-oauth', password: 'Clave12345x' }, { ip: '198.51.100.1' })).status, 429);
    // otra persona (otra IP) no queda bloqueada
    assert.equal((await mcpLogin({ username: 'ana-oauth', password: 'Clave12345x' }, { ip: '198.51.100.2' })).status, 200);
  });
});
