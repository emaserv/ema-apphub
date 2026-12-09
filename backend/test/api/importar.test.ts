import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import pg from 'pg';
import { ADMIN, api, apiForm, apiRaw, createUser, login, newApp, one, pool, Session, start, stop } from './helpers';
import { encrypt } from '../../src/lib/crypto';

/**
 * Importador de bases y filtros del panel de datos, de punta a punta contra PostgreSQL real.
 * Las bases "de las apps" son bases de la instancia de tests; un "docker" falso en el PATH ejecuta
 * "docker exec <contenedor> <comando>" acá mismo (psql, pg_dump, pg_restore, pg_isready).
 * Si no están las herramientas de PostgreSQL (o son más viejas que el servidor), se saltea.
 */
const TEST_URL = new URL(process.env.TEST_DATABASE_URL!);
const PW = decodeURIComponent(TEST_URL.password) || 'test';

function toolsMajor(): number | null {
  if (process.platform === 'win32') return null;
  let major: number | null = null;
  for (const t of ['psql', 'pg_dump', 'pg_restore', 'pg_isready']) {
    const r = spawnSync(t, ['--version'], { encoding: 'utf8' });
    if (r.status !== 0) return null;
    const m = Number(/(\d+)(\.\d+)?/.exec(r.stdout)?.[1]);
    major = major === null ? m : Math.min(major, m);
  }
  return major;
}
const MAJOR = toolsMajor();
let skip: string | false = MAJOR === null ? 'faltan psql / pg_dump / pg_restore' : false;

let su: Session;
let srcApp = '';
let dstApp = '';
let dstEnv = '';
let safetyBackup = '';
let tmp = '';

const client = async (db: string, user = 'postgres', password = PW) => {
  const c = new pg.Client({ host: TEST_URL.hostname, port: Number(TEST_URL.port || 5432), user, password, database: db });
  await c.connect();
  return c;
};
const queryIn = async (db: string, sql: string, user?: string) => {
  const c = await client(db, user);
  try { return (await c.query(sql)).rows; } finally { await c.end(); }
};

before(async () => {
  await start();
  if (skip) return;
  const server = Number((await pool.query('SHOW server_version_num')).rows[0].server_version_num) / 10000;
  if (MAJOR! < Math.floor(server)) { skip = `pg_dump ${MAJOR} es más viejo que el servidor ${Math.floor(server)}`; return; }

  // "docker" falso: docker exec [-i] <contenedor> <comando…> → corre <comando…> contra la instancia de tests
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apphub-import-'));
  fs.writeFileSync(path.join(tmp, 'docker'), '#!/bin/sh\n[ "$1" = exec ] || { echo "docker falso: sólo exec" >&2; exit 1; }\nshift\n[ "$1" = -i ] && shift\nshift\nexec "$@"\n', { mode: 0o755 });
  process.env.PATH = `${tmp}${path.delimiter}${process.env.PATH}`;
  Object.assign(process.env, { PGHOST: TEST_URL.hostname, PGPORT: TEST_URL.port || '5432', PGPASSWORD: PW });

  // Roles y bases de las dos "apps" (el propietario es superusuario, como POSTGRES_USER en su contenedor)
  for (const db of ['imp_src', 'imp_dst']) await pool.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  for (const [r, su] of [['imp_src_owner', true], ['imp_dst_owner', true], ['imp_lector', false]] as const) {
    await pool.query(`DO $$BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='${r}') THEN CREATE ROLE ${r} LOGIN ${su ? 'SUPERUSER' : ''}; END IF; END$$`);
    await pool.query(`ALTER ROLE ${r} PASSWORD '${PW.replace(/'/g, "''")}'`);
  }
  await pool.query('CREATE DATABASE imp_src OWNER imp_src_owner');
  await pool.query('CREATE DATABASE imp_dst OWNER imp_dst_owner');
  const c = await client('imp_src', 'imp_src_owner');
  await c.query(`CREATE TABLE clientes (id serial PRIMARY KEY, nombre text NOT NULL, saldo numeric(12,2), alta date, activo boolean, datos jsonb);
    INSERT INTO clientes (nombre, saldo, alta, activo, datos) VALUES
      ('Ana Pérez', 1500.50, '2026-01-10', true, '{"zona":"norte"}'),
      ('Bruno Díaz', 20, '2026-03-05', false, NULL),
      ('Carla 100%_ok', 300, NULL, true, '{"zona":"sur"}'),
      ('Diego', NULL, '2025-12-31', NULL, NULL),
      ('ana maría', 9, '2026-02-01', true, NULL);
    CREATE TABLE pedidos (id serial PRIMARY KEY, cliente_id int REFERENCES clientes(id), total numeric);
    INSERT INTO pedidos (cliente_id, total) VALUES (1, 10), (1, 20), (3, 5);`);
  await c.end();
  await queryIn('imp_dst', `CREATE TABLE vieja (id int PRIMARY KEY); INSERT INTO vieja VALUES (1);
    GRANT CONNECT ON DATABASE imp_dst TO imp_lector;`, 'imp_dst_owner');

  su = await login(ADMIN.username, ADMIN.password);
  const mk = async (name: string, db: string, owner: string) => {
    const r = await api('POST', '/applications', { session: su, body: newApp(name) });
    const d = await one(`INSERT INTO databases (application_id, environment_id, container_name, host, database_name, volume_name, status)
                         VALUES ($1,$2,$3,$3,$4,'vol','running') RETURNING id`, [r.body.application.id, r.body.environment.id, `ctr-${db}`, db]);
    await pool.query(`INSERT INTO database_credentials (database_id, username, password_enc, is_owner, privileges) VALUES ($1,$2,$3,true,'owner')`, [d.id, owner, encrypt(PW)]);
    return { app: r.body.application.id as string, env: r.body.environment.id as string, db: d.id as string };
  };
  srcApp = (await mk('Origen Datos', 'imp_src', 'imp_src_owner')).app;
  const dst = await mk('Destino Datos', 'imp_dst', 'imp_dst_owner');
  dstApp = dst.app; dstEnv = dst.env;
  await pool.query(`INSERT INTO database_credentials (database_id, username, password_enc, privileges) VALUES ($1,'imp_lector',$2,'readonly')`, [dst.db, encrypt(PW)]);
});

after(async () => {
  if (!skip) {
    for (const db of ['imp_src', 'imp_dst']) await pool.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => undefined);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  await stop();
});

const rows = (q: Record<string, unknown>) => {
  const qs = new URLSearchParams({ environment: 'production', schema: 'public', table: 'clientes', ...Object.fromEntries(Object.entries(q).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])) });
  return api('GET', `/applications/${srcApp}/database/rows?${qs}`, { session: su });
};
const names = (r: any) => r.body.rows.map((x: any) => x.nombre);

describe('panel de datos: filtros y búsqueda', { skip }, () => {
  test('sin filtros: todos', async () => {
    const r = await rows({});
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.total, 5);
  });

  test('contiene (sin distinguir mayúsculas) y el total cuenta sólo los filtrados', async () => {
    const r = await rows({ filters: [{ col: 'nombre', op: 'contains', value: 'ana' }] });
    assert.deepEqual(names(r).sort(), ['Ana Pérez', 'ana maría']);
    assert.equal(r.body.total, 2);
  });

  test('% y _ se buscan literalmente', async () => {
    assert.deepEqual(names(await rows({ filters: [{ col: 'nombre', op: 'contains', value: '100%_' }] })), ['Carla 100%_ok']);
    assert.equal((await rows({ filters: [{ col: 'nombre', op: 'contains', value: '%' }] })).body.total, 1);
  });

  test('comparaciones con el tipo de la columna: números y fechas', async () => {
    assert.deepEqual(names(await rows({ filters: [{ col: 'saldo', op: 'gt', value: '100' }], order: 'saldo' })), ['Carla 100%_ok', 'Ana Pérez']);
    assert.deepEqual(names(await rows({ filters: [{ col: 'alta', op: 'gte', value: '2026-02-01' }], order: 'alta' })), ['ana maría', 'Bruno Díaz']);
    assert.deepEqual(names(await rows({ filters: [{ col: 'id', op: 'eq', value: '4' }] })), ['Diego']);
  });

  test('vacíos, distinto, empieza con, no contiene y json', async () => {
    assert.deepEqual(names(await rows({ filters: [{ col: 'saldo', op: 'null' }] })), ['Diego']);
    assert.equal((await rows({ filters: [{ col: 'datos', op: 'not_null' }] })).body.total, 2);
    assert.equal((await rows({ filters: [{ col: 'activo', op: 'neq', value: 'true' }] })).body.total, 1); // NULL no es "distinto"
    assert.deepEqual(names(await rows({ filters: [{ col: 'nombre', op: 'starts', value: 'b' }] })), ['Bruno Díaz']);
    assert.equal((await rows({ filters: [{ col: 'nombre', op: 'not_contains', value: 'a' }] })).body.total, 1);
    assert.deepEqual(names(await rows({ filters: [{ col: 'datos', op: 'contains', value: 'sur' }] })), ['Carla 100%_ok']);
  });

  test('varios filtros a la vez y búsqueda en todas las columnas', async () => {
    assert.deepEqual(names(await rows({ filters: [{ col: 'activo', op: 'eq', value: 'true' }, { col: 'saldo', op: 'lt', value: '1000' }], order: 'id' })), ['Carla 100%_ok', 'ana maría']);
    assert.deepEqual(names(await rows({ search: 'norte' })), ['Ana Pérez']);
    assert.equal((await rows({ search: '2025-12' })).body.total, 1);
  });

  test('errores claros: columna inexistente, operador inválido, valor que no es del tipo', async () => {
    assert.equal((await rows({ filters: [{ col: 'no_existe', op: 'eq', value: '1' }] })).status, 400);
    assert.equal((await rows({ filters: [{ col: 'id', op: 'drop', value: '1' }] })).status, 400);
    assert.equal((await rows({ filters: '{no es json' })).status, 400);
    const bad = await rows({ filters: [{ col: 'saldo', op: 'gt', value: 'mucho' }] });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /invalid input syntax/);
  });

  test('un valor con comillas no rompe la consulta', async () => {
    assert.equal((await rows({ filters: [{ col: 'nombre', op: 'eq', value: "x'; DROP TABLE clientes; --" }] })).body.total, 0);
    assert.equal((await rows({})).body.total, 5);
  });
});

describe('importador de bases', { skip }, () => {
  const imp = (body: any) => api('POST', `/applications/${dstApp}/database/import`, { session: su, body: { environment: 'production', ...body } });

  test('reemplazar exige confirmar con el identificador', async () => {
    const r = await imp({ source: 'app', sourceApplicationId: srcApp, mode: 'replace' });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /destino-datos/);
  });

  test('lista de orígenes: las otras bases y los backups', async () => {
    const r = await api('GET', `/applications/${dstApp}/database/import-sources?environment=production`, { session: su });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.databases.map((d: any) => d.database_name), ['imp_src']);
  });

  test('copiar la base de otra aplicación (reemplazar)', async () => {
    const r = await imp({ source: 'app', sourceApplicationId: srcApp, mode: 'replace', confirm: 'destino-datos' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.format, 'custom');
    assert.ok(r.body.safetyBackupId);
    safetyBackup = r.body.safetyBackupId;
    assert.equal((await queryIn('imp_dst', 'SELECT count(*)::int AS n FROM clientes'))[0].n, 5);
    assert.equal((await queryIn('imp_dst', 'SELECT count(*)::int AS n FROM pedidos'))[0].n, 3);
    assert.equal((await queryIn('imp_dst', "SELECT to_regclass('public.vieja') AS t"))[0].t, null, 'reemplazar borra lo que había');
    // la secuencia sigue: el próximo id no choca
    assert.equal((await queryIn('imp_dst', "INSERT INTO clientes (nombre) VALUES ('Nuevo') RETURNING id"))[0].id, 6);
    // los dueños quedan del propietario de ESTA base y el usuario de sólo lectura recupera su permiso
    assert.equal((await queryIn('imp_dst', "SELECT tableowner FROM pg_tables WHERE tablename='clientes'"))[0].tableowner, 'imp_dst_owner');
    assert.equal((await queryIn('imp_dst', 'SELECT count(*)::int AS n FROM clientes', 'imp_lector'))[0].n, 6);
    await assert.rejects(queryIn('imp_dst', "INSERT INTO clientes (nombre) VALUES ('x')", 'imp_lector'), /permission denied/);
    // backup previo y auditoría
    const b = await one(`SELECT type, status, notes FROM backups WHERE id=$1`, [safetyBackup]);
    assert.deepEqual(b, { type: 'database', status: 'success', notes: 'Copia automática antes de importar datos' });
    const a = await one(`SELECT details FROM audit_logs WHERE action='db_import' AND result='success'`);
    assert.equal(a.details.application, 'Origen Datos');
  });

  test('agregar sobre lo existente cuando hay conflicto: falla y no cambia nada', async () => {
    const r = await imp({ source: 'app', sourceApplicationId: srcApp, mode: 'append' });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /No se importó nada/);
    assert.equal((await queryIn('imp_dst', 'SELECT count(*)::int AS n FROM clientes'))[0].n, 6);
  });

  test('descargar una copia (.dump y .sql)', async () => {
    const d = await apiRaw(`/applications/${dstApp}/database/export?environment=production`, su);
    assert.equal(d.status, 200);
    assert.equal(d.buf.subarray(0, 5).toString(), 'PGDMP');
    assert.match(d.headers.get('content-disposition')!, /destino-datos-production-\d+\.dump/);
    const s = await apiRaw(`/applications/${dstApp}/database/export?environment=production&format=plain`, su);
    assert.match(s.buf.toString(), /CREATE TABLE public\.clientes/);
    assert.doesNotMatch(s.buf.toString(), /OWNER TO/);
  });

  const upload = (content: Buffer | string, name: string, mode = 'replace') => {
    const fd = new FormData();
    for (const [k, v] of Object.entries({ environment: 'production', source: 'file', mode, confirm: 'destino-datos' })) fd.append(k, v);
    fd.append('file', new Blob([typeof content === 'string' ? content : new Uint8Array(content)]), name);
    return apiForm(`/applications/${dstApp}/database/import`, fd, su);
  };
  const SQL = [
    'SET statement_timeout = 0;', 'SET transaction_timeout = 0;',
    'CREATE TABLE public.productos (id integer PRIMARY KEY, nombre text, precio numeric);',
    'ALTER TABLE public.productos OWNER TO alguien_que_no_existe;',
    'GRANT ALL ON TABLE public.productos TO otro_que_no_existe;',
    'COPY public.productos (id, nombre, precio) FROM stdin;', '1\tTornillo\t10.5', '2\t\\N\t3', '\\.', '',
  ].join('\n');

  test('archivo .sql de otra instalación (dueños y permisos que no existen acá)', async () => {
    const r = await upload(SQL, 'productos.sql');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.format, 'plain');
    assert.ok(r.body.ignored >= 3);
    assert.deepEqual(await queryIn('imp_dst', 'SELECT id, nombre FROM productos ORDER BY id'), [{ id: 1, nombre: 'Tornillo' }, { id: 2, nombre: null }]);
    assert.equal((await queryIn('imp_dst', "SELECT to_regclass('public.clientes') AS t"))[0].t, null);
  });

  test('archivo comprimido (.sql.gz) y .dump', async () => {
    const r = await upload(zlib.gzipSync(SQL.replace('Tornillo', 'Tuerca')), 'productos.sql.gz');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await queryIn('imp_dst', 'SELECT nombre FROM productos WHERE id=1'))[0].nombre, 'Tuerca');
    const dump = spawnSync('pg_dump', ['-Fc', '-U', 'imp_src_owner', '-d', 'imp_src'], { env: process.env });
    assert.equal(dump.status, 0, dump.stderr?.toString());
    const r2 = await upload(dump.stdout, 'origen.dump');
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal((await queryIn('imp_dst', 'SELECT count(*)::int AS n FROM clientes'))[0].n, 5);
  });

  test('archivo con comandos peligrosos o roto: se rechaza y no cambia nada', async () => {
    const r = await upload('CREATE TABLE x (id int);\n\\! echo hola\n', 'malo.sql');
    assert.equal(r.status, 400);
    assert.match(r.body.error, /comando de psql/);
    const r2 = await upload('CREATE TABLE x (id int);\nESTO NO ES SQL;\n', 'roto.sql');
    assert.equal(r2.status, 400);
    assert.match(r2.body.error, /No se importó nada/);
    assert.doesNotMatch(r2.body.error, /drop cascades/, 'sin avisos de PostgreSQL en el mensaje');
    assert.equal((await queryIn('imp_dst', 'SELECT count(*)::int AS n FROM clientes'))[0].n, 5, 'la base quedó como estaba');
    assert.equal((await queryIn('imp_dst', "SELECT to_regclass('public.x') AS t"))[0].t, null);
  });

  test('desde un backup (el automático de antes del primer import)', async () => {
    const r = await imp({ source: 'backup', backupId: safetyBackup, mode: 'replace', confirm: 'destino-datos' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(await queryIn('imp_dst', 'SELECT id FROM vieja'), [{ id: 1 }]);
    assert.equal((await queryIn('imp_dst', "SELECT to_regclass('public.clientes') AS t"))[0].t, null);
  });

  test('permisos: sin db.import no se puede; otro Usuario no ve la app', async () => {
    await createUser('developer', 'dev-imp');
    const dev = await login('dev-imp', 'Clave12345x');
    assert.equal((await api('POST', `/applications/${dstApp}/database/import`, { session: dev, body: { source: 'app', sourceApplicationId: srcApp, mode: 'append' } })).status, 403);
    await createUser('user', 'usu-imp');
    const usu = await login('usu-imp', 'Clave12345x');
    assert.equal((await api('POST', `/applications/${dstApp}/database/import`, { session: usu, body: { source: 'app', sourceApplicationId: srcApp, mode: 'append' } })).status, 404);
    assert.equal((await api('GET', `/applications/${dstApp}/database/export?environment=production`, { session: usu })).status, 404);
  });
});
