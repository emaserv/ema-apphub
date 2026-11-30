import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, api, createUser, login, newApp, one, pool, Session, start, stop } from './helpers';
import { assertDiskQuota } from '../../src/services/quotas';

/**
 * Cuotas por usuario (aplicaciones, disco, memoria): propia del usuario → por defecto de la plataforma → sin límite.
 * Se cuentan las aplicaciones que creó el usuario.
 */
let su: Session;
let u: { id: string; username: string; password: string };
let uS: Session;
let app1 = '';

before(async () => {
  await start();
  su = await login(ADMIN.username, ADMIN.password);
  u = await createUser('user', 'con-cuota');
  uS = await login(u.username, u.password);
});
after(stop);

describe('cuotas por usuario', () => {
  test('sin cuotas no hay límite', async () => {
    const r = await api('GET', '/auth/quota', { session: uS });
    assert.equal(r.status, 200);
    assert.equal(r.body.limited, false);
    assert.deepEqual(r.body.quota, { maxApps: null, maxDiskMb: null, maxMemoryMb: null });
    assert.deepEqual(r.body.usage, { apps: 0, diskBytes: 0, memoryMb: 0 });
  });

  test('se asigna una cuota propia desde Usuarios y se ve en el listado', async () => {
    assert.equal((await api('PUT', `/users/${u.id}`, { session: su, body: { maxApps: 1, maxMemoryMb: 256 } })).status, 200);
    const row = (await api('GET', '/users', { session: su })).body.find((x: any) => x.id === u.id);
    assert.equal(row.max_apps, 1);
    assert.equal(row.max_disk_mb, null);
    assert.equal(row.max_memory_mb, 256);
    assert.equal(row.apps_count, 0);
    const mine = (await api('GET', '/auth/quota', { session: uS })).body;
    assert.equal(mine.limited, true);
    assert.equal(mine.quota.maxApps, 1);
  });

  test('rechaza valores inválidos', async () => {
    assert.equal((await api('PUT', `/users/${u.id}`, { session: su, body: { maxApps: -1 } })).status, 400);
    assert.equal((await api('PUT', `/users/${u.id}`, { session: su, body: { maxDiskMb: 1.5 } })).status, 400);
  });

  test('cantidad de aplicaciones: al llegar al máximo no puede crear otra', async () => {
    const a = await api('POST', '/applications', { session: uS, body: newApp('Primera') });
    assert.equal(a.status, 201);
    app1 = a.body.application.id;
    const b = await api('POST', '/applications', { session: uS, body: newApp('Segunda') });
    assert.equal(b.status, 409);
    assert.match(b.body.error, /Cuota alcanzada/);
    assert.equal(await one(`SELECT 1 FROM applications WHERE slug='segunda'`), null, 'no debe quedar creada a medias');
    assert.equal((await api('GET', '/auth/quota', { session: uS })).body.usage.apps, 1);
    assert.equal((await api('GET', '/users', { session: su })).body.find((x: any) => x.id === u.id).apps_count, 1);
  });

  test('tampoco clonando', async () => {
    const r = await api('POST', `/applications/${app1}/clone`, { session: uS, body: { name: 'Clon' } });
    assert.equal(r.status, 409);
  });

  test('memoria: el límite de un ambiente no puede superar la cuota', async () => {
    const over = await api('PUT', `/applications/${app1}/environments/production`, { session: uS, body: { memoryLimitMb: 512 } });
    assert.equal(over.status, 409);
    assert.match(over.body.error, /Cuota de memoria superada/);
    assert.equal((await api('PUT', `/applications/${app1}/environments/production`, { session: uS, body: { memoryLimitMb: 128 } })).status, 200);
  });

  test('memoria: cuenta los demás ambientes en ejecución del usuario', async () => {
    // Otra app suya "en ejecución" con 200 MB (se crea directo en la base: los tests de API no usan Docker)
    await api('PUT', `/users/${u.id}`, { session: su, body: { maxApps: 2 } });
    const otra = (await api('POST', '/applications', { session: uS, body: newApp('Otra') })).body.application.id;
    await pool.query(`UPDATE application_environments SET status='running', memory_limit_mb=200 WHERE application_id=$1`, [otra]);
    assert.equal((await api('GET', '/auth/quota', { session: uS })).body.usage.memoryMb, 200);
    assert.equal((await api('PUT', `/applications/${app1}/environments/production`, { session: uS, body: { memoryLimitMb: 100 } })).status, 409);
    assert.equal((await api('PUT', `/applications/${app1}/environments/production`, { session: uS, body: { memoryLimitMb: 56 } })).status, 200);
    // y no deja desplegar si se pasa
    await pool.query(`UPDATE application_environments SET memory_limit_mb=100 WHERE application_id=$1`, [app1]);
    await pool.query(`INSERT INTO application_versions (application_id, version, source_type, source_path, dockerfile, technology) VALUES ($1,'1.0.0','zip','/x','FROM x','node')`, [app1]);
    const d = await api('POST', `/applications/${app1}/deploy`, { session: uS, body: {} });
    assert.equal(d.status, 409);
    assert.match(d.body.error, /Cuota de memoria superada/);
    assert.equal(await one(`SELECT 1 FROM deployments WHERE application_id=$1`, [app1]), null, 'no debe quedar un deploy en cola');
  });

  test('disco: no deja agregar código si se pasa de la cuota', async () => {
    await api('PUT', `/users/${u.id}`, { session: su, body: { maxDiskMb: 1 } });
    await assert.rejects(assertDiskQuota(u.id, 2 * 1024 * 1024), /Cuota de disco superada/);
    await assertDiskQuota(u.id, 100 * 1024);
    await assertDiskQuota(null, 10 ** 12); // app sin autor: sin cuota
  });

  test('null vuelve al valor por defecto de la plataforma', async () => {
    assert.equal((await api('PUT', `/users/${u.id}`, { session: su, body: { maxApps: null, maxDiskMb: null, maxMemoryMb: null } })).status, 200);
    assert.equal((await api('GET', '/auth/quota', { session: uS })).body.limited, false);
  });
});

describe('cuotas por defecto de la plataforma', () => {
  test('sólo las cambia quien puede configurar la plataforma', async () => {
    assert.equal((await api('PUT', '/system/settings/quotas', { session: uS, body: { maxApps: 5, maxDiskMb: null, maxMemoryMb: null } })).status, 403);
    assert.deepEqual((await api('GET', '/system/settings/quotas', { session: uS })).body, { maxApps: null, maxDiskMb: null, maxMemoryMb: null });
    const r = await api('PUT', '/system/settings/quotas', { session: su, body: { maxApps: 2, maxDiskMb: 500, maxMemoryMb: null } });
    assert.equal(r.status, 200);
    assert.deepEqual((await api('GET', '/system/settings/quotas', { session: su })).body, { maxApps: 2, maxDiskMb: 500, maxMemoryMb: null });
  });

  test('valen para los usuarios sin cuota propia', async () => {
    const mine = (await api('GET', '/auth/quota', { session: uS })).body;
    assert.deepEqual(mine.quota, { maxApps: 2, maxDiskMb: 500, maxMemoryMb: null });
    // ya tiene 2 aplicaciones: la tercera se rechaza
    assert.equal((await api('POST', '/applications', { session: uS, body: newApp('Tercera') })).status, 409);
  });

  test('la cuota propia tiene prioridad', async () => {
    await api('PUT', `/users/${u.id}`, { session: su, body: { maxApps: 3 } });
    assert.equal((await api('POST', '/applications', { session: uS, body: newApp('Tercera') })).status, 201);
  });

  test('no valen para Superadmin ni Admin', async () => {
    assert.equal((await api('GET', '/auth/quota', { session: su })).body.limited, false);
    for (const n of ['Uno', 'Dos', 'Tres']) assert.equal((await api('POST', '/applications', { session: su, body: newApp(`Admin ${n}`) })).status, 201);
  });

  test('se puede crear un usuario con cuota', async () => {
    const r = await api('POST', '/users', { session: su,
      body: { username: 'nuevo-cuota', email: 'nc@test.local', fullName: 'Nuevo Cuota', role: 'developer', password: 'Clave12345x', maxApps: 4, maxMemoryMb: 1024 } });
    assert.equal(r.status, 201);
    const row = await one(`SELECT max_apps, max_disk_mb, max_memory_mb FROM users WHERE id=$1`, [r.body.id]);
    assert.deepEqual(row, { max_apps: 4, max_disk_mb: null, max_memory_mb: 1024 });
  });
});
