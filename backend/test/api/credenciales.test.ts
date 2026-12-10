import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, api, createUser, login, newApp, one, pool, Session, start, stop } from './helpers';
import { encrypt } from '../../src/lib/crypto';
import { upsertVar } from '../../src/services/core';

/**
 * Credenciales (pestaña de cada app y apartado general): ver en claro exige secrets.view y queda auditado;
 * editar variables exige además apps.edit. Las variables DATABASE_ de sistema no se editan sueltas.
 */
let su: Session;
let devS: Session;
let userS: Session;
let appId = '';
let envId = '';

before(async () => {
  await start();
  su = await login(ADMIN.username, ADMIN.password);
  await createUser('developer', 'dev1');
  devS = await login('dev1', 'Clave12345x');
  await createUser('user', 'usu1');
  userS = await login('usu1', 'Clave12345x');
  const r = await api('POST', '/applications', { session: su, body: newApp('App Credenciales') });
  appId = r.body.application.id;
  envId = r.body.environment.id;
  // Base de datos y variables cargadas directo (los tests de API no usan Docker)
  const db = await one(`INSERT INTO databases (application_id, environment_id, container_name, host, database_name, volume_name, status)
                        VALUES ($1,$2,'ema-app-credenciales-production-db','ema-app-credenciales-production-db','app_cred','vol','running') RETURNING id`, [appId, envId]);
  await pool.query(`INSERT INTO database_credentials (database_id, username, password_enc, is_owner, privileges) VALUES ($1,'app_cred_user',$2,true,'owner'),($1,'lector',$3,false,'readonly')`,
    [db.id, encrypt('Pass/Owner 123'), encrypt('PassLector123')]);
  await upsertVar(envId, 'DATABASE_URL', 'postgresql://x', true, true);
  await upsertVar(envId, 'API_TOKEN', 'tok-secreto', true);
  await upsertVar(envId, 'SMTP_USER', 'avisos@ema.com', false);
  await upsertVar(envId, 'COLOR', 'azul', false);
});
after(stop);

const creds = (s: Session) => api('GET', `/applications/${appId}/credentials?environment=production`, { session: s });

describe('ver credenciales', () => {
  test('el Superadmin las ve en claro: base (con URL) y variables que son credenciales', async () => {
    const r = await creds(su);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const owner = r.body.database.users.find((u: any) => u.isOwner);
    assert.equal(owner.username, 'app_cred_user');
    assert.equal(owner.password, 'Pass/Owner 123');
    assert.equal(owner.url, 'postgresql://app_cred_user:Pass%2FOwner%20123@ema-app-credenciales-production-db:5432/app_cred');
    assert.equal(r.body.database.users.find((u: any) => !u.isOwner).password, 'PassLector123');
    assert.deepEqual(r.body.variables.map((v: any) => [v.key, v.value]), [['API_TOKEN', 'tok-secreto'], ['SMTP_USER', 'avisos@ema.com']]);
  });

  test('cada apertura queda en la auditoría', async () => {
    assert.ok(await one(`SELECT 1 FROM audit_logs WHERE action='credentials_view' AND username='admin'`));
  });

  test('sin secrets.view (Desarrollador) no las ve', async () => {
    assert.equal((await creds(devS)).status, 403);
    assert.equal((await api('GET', '/credentials', { session: devS })).status, 403);
  });

  test('un Usuario no ve las de una app ajena', async () => {
    assert.equal((await creds(userS)).status, 404);
  });

  test('apartado general: resumen por ambiente, sin valores', async () => {
    const r = await api('GET', '/credentials', { session: su });
    assert.equal(r.status, 200);
    const row = r.body.find((x: any) => x.application_id === appId);
    assert.equal(row.environment, 'production');
    assert.equal(row.db_users, 2);
    assert.equal(row.credentials, 2);
    assert.ok(!JSON.stringify(r.body).includes('tok-secreto'));
    assert.deepEqual((await api('GET', '/credentials', { session: userS })).body, [], 'un Usuario sólo ve las de sus apps');
  });
});

describe('editar credenciales', () => {
  const put = (s: Session, body: any) => api('PUT', `/applications/${appId}/credentials/variables`, { session: s, body: { environment: 'production', ...body } });

  test('cambia el valor de una sin tocar las demás', async () => {
    const r = await put(su, { key: 'API_TOKEN', value: 'tok-nuevo', isSecret: true });
    assert.equal(r.status, 200);
    const vars = (await creds(su)).body.variables;
    assert.equal(vars.find((v: any) => v.key === 'API_TOKEN').value, 'tok-nuevo');
    assert.equal(vars.find((v: any) => v.key === 'SMTP_USER').value, 'avisos@ema.com');
    const row = await one(`SELECT value, value_enc FROM environment_variables WHERE environment_id=$1 AND key='API_TOKEN'`, [envId]);
    assert.equal(row.value, null, 'una secreta se guarda cifrada');
    assert.ok(row.value_enc);
  });

  test('agrega una nueva', async () => {
    assert.equal((await put(su, { key: 'SMTP_PASSWORD', value: 'clave-smtp' })).status, 200);
    assert.ok((await creds(su)).body.variables.some((v: any) => v.key === 'SMTP_PASSWORD' && v.value === 'clave-smtp' && v.isSecret));
    const a = await one(`SELECT details FROM audit_logs WHERE action='credential_update' ORDER BY created_at DESC LIMIT 1`);
    assert.equal(a.details.key, 'SMTP_PASSWORD');
    assert.ok(!JSON.stringify(a.details).includes('clave-smtp'), 'el valor no va a la auditoría');
  });

  test('no deja tocar las DATABASE_ de sistema ni nombres inválidos', async () => {
    assert.equal((await put(su, { key: 'DATABASE_URL', value: 'x' })).status, 400);
    assert.equal((await put(su, { key: 'DATABASE_PASSWORD', value: 'x' })).status, 400);
    assert.equal((await put(su, { key: 'MAL NOMBRE', value: 'x' })).status, 400);
  });

  test('elimina', async () => {
    assert.equal((await api('DELETE', `/applications/${appId}/credentials/variables/SMTP_PASSWORD?environment=production`, { session: su })).status, 200);
    assert.ok(!(await creds(su)).body.variables.some((v: any) => v.key === 'SMTP_PASSWORD'));
    assert.equal((await api('DELETE', `/applications/${appId}/credentials/variables/DATABASE_URL?environment=production`, { session: su })).status, 400);
    assert.equal((await api('DELETE', `/applications/${appId}/credentials/variables/NO_EXISTE?environment=production`, { session: su })).status, 404);
  });

  test('un Usuario edita las de su propia app', async () => {
    const mine = (await api('POST', '/applications', { session: userS, body: newApp('App de Usu') })).body.application.id;
    const r = await api('PUT', `/applications/${mine}/credentials/variables`, { session: userS, body: { environment: 'production', key: 'API_KEY', value: 'k1' } });
    assert.equal(r.status, 200);
    assert.equal((await api('GET', `/applications/${mine}/credentials?environment=production`, { session: userS })).body.variables[0].value, 'k1');
  });
});

describe('salud de Docker', () => {
  test('sin Docker responde que no hay conexión (no falla)', async () => {
    const r = await api('GET', '/docker/health', { session: su });
    assert.equal(r.status, 200);
    assert.equal(r.body.online, false);
  });
});
