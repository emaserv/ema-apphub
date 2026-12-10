import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { detectDumpFormat, resetSchemasSql, SqlCleaner } from '../src/services/dbImport';
import { grantsSql } from '../src/services/database';
import { credentialVars } from '../src/services/credentials';
import { summarizeContainers } from '../src/services/dockerHealth';

describe('importador: formato del archivo', () => {
  test('custom, gzip, tar y SQL', () => {
    assert.equal(detectDumpFormat(Buffer.from('PGDMP\x01\x0f\x00')), 'custom');
    assert.equal(detectDumpFormat(Buffer.from([0x1f, 0x8b, 8, 0])), 'gzip');
    const tar = Buffer.alloc(512); tar.write('ustar', 257, 'latin1');
    assert.equal(detectDumpFormat(tar), 'tar');
    assert.equal(detectDumpFormat(Buffer.from('-- PostgreSQL database dump\nSET x = 1;')), 'plain');
    assert.equal(detectDumpFormat(Buffer.alloc(0)), 'plain');
  });
});

describe('importador: limpieza del SQL', () => {
  const clean = (lines: string[]) => { const c = new SqlCleaner(); const out = lines.map((l) => c.line(l)).filter((l) => l !== null); c.finish(); return out; };

  test('quita dueños, permisos, roles, cambios de base y parámetros de versiones nuevas', () => {
    const out = clean([
      'SET statement_timeout = 0;',
      'SET transaction_timeout = 0;',
      "SELECT pg_catalog.set_config('search_path', '', false);",
      'CREATE TABLE public.t (id integer);',
      'ALTER TABLE public.t OWNER TO otro_usuario;',
      'GRANT ALL ON TABLE public.t TO alguien;',
      'REVOKE ALL ON SCHEMA public FROM PUBLIC;',
      'ALTER DEFAULT PRIVILEGES FOR ROLE x IN SCHEMA public GRANT SELECT ON TABLES TO y;',
      'CREATE ROLE intruso SUPERUSER;',
      'CREATE DATABASE otra;',
      'SET SESSION AUTHORIZATION otro;',
      '\\connect otra',
      '\\restrict abc123',
      'CREATE SCHEMA public;',
      '\\unrestrict abc123',
    ]);
    assert.deepEqual(out, [
      'SET statement_timeout = 0;',
      "SELECT pg_catalog.set_config('search_path', '', false);",
      'CREATE TABLE public.t (id integer);',
      'CREATE SCHEMA IF NOT EXISTS public;',
    ]);
  });

  test('los datos de un COPY pasan tal cual (\\N es NULL, aunque empiece con \\)', () => {
    const out = clean(['COPY public.t (id, nombre) FROM stdin;', '\\N\tAna', '2\tGRANT ALL ON x TO y;', '\\.', 'SELECT 1;']);
    assert.deepEqual(out, ['COPY public.t (id, nombre) FROM stdin;', '\\N\tAna', '2\tGRANT ALL ON x TO y;', '\\.', 'SELECT 1;']);
  });

  test('rechaza comandos de psql peligrosos y COPY … PROGRAM', () => {
    assert.throws(() => clean(['\\! rm -rf /']), /comando de psql/);
    assert.throws(() => clean(['\\i /etc/passwd']), /comando de psql/);
    assert.throws(() => clean(["COPY t FROM PROGRAM 'id';"]), /PROGRAM/);
  });

  test('un COPY sin terminar indica un archivo cortado', () => {
    assert.throws(() => clean(['COPY public.t (id) FROM stdin;', '1']), /incompleto/);
  });

  test('reset de esquemas deja un public del propietario', () => {
    const sql = resetSchemasSql('app_user');
    assert.match(sql, /DROP SCHEMA %I CASCADE/);
    assert.match(sql, /CREATE SCHEMA public;/);
    assert.match(sql, /ALTER SCHEMA public OWNER TO "app_user";/);
  });
});

describe('permisos de usuarios adicionales de la base', () => {
  test('sólo lectura y lectura/escritura', () => {
    const ro = grantsSql('owner_u', 'lector', 'readonly');
    assert.match(ro, /GRANT SELECT ON ALL TABLES IN SCHEMA public TO lector;/);
    assert.doesNotMatch(ro, /INSERT|SEQUENCES/);
    const rw = grantsSql('owner_u', 'escritor', 'readwrite');
    assert.match(rw, /GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES/);
    assert.match(rw, /ON ALL SEQUENCES IN SCHEMA public TO escritor/);
    assert.match(rw, /ALTER DEFAULT PRIVILEGES FOR ROLE owner_u/);
  });
  test('rechaza nombres que no son identificadores', () => {
    assert.throws(() => grantsSql('owner_u', 'x; DROP TABLE t', 'readonly'));
  });
});

describe('credenciales: qué variables se muestran', () => {
  test('secretas y las que por su nombre son credenciales; no las DATABASE_ de sistema', () => {
    const vars = [
      { key: 'API_TOKEN', isSecret: true, isSystem: false },
      { key: 'SMTP_USER', isSecret: false, isSystem: false },
      { key: 'ADMIN_EMAIL', isSecret: false, isSystem: false },
      { key: 'COLOR_PRIMARIO', isSecret: false, isSystem: false },
      { key: 'DATABASE_URL', isSecret: true, isSystem: true },
      { key: 'DATABASE_USER', isSecret: false, isSystem: true },
      { key: 'OTRA_COSA', isSecret: true, isSystem: false },
    ];
    assert.deepEqual(credentialVars(vars).map((v) => v.key), ['API_TOKEN', 'SMTP_USER', 'ADMIN_EMAIL', 'OTRA_COSA']);
  });
});

describe('salud de Docker: clasificación de contenedores', () => {
  test('cuenta estados y lista los que tienen problemas', () => {
    const { counts, problems } = summarizeContainers([
      { Names: ['/ok'], State: 'running', Status: 'Up 2 hours (healthy)' },
      { Names: ['/mal'], State: 'running', Status: 'Up 5 minutes (unhealthy)', Labels: { 'ema.managed': 'true', 'ema.app': 'crm', 'ema.env': 'production', 'ema.service': 'app' } },
      { Names: ['/arranca'], State: 'running', Status: 'Up 3 seconds (health: starting)' },
      { Names: ['/bucle'], State: 'restarting', Status: 'Restarting (1) 4 seconds ago' },
      { Names: ['/parado'], State: 'exited', Status: 'Exited (0) 2 days ago' },
      { Names: ['/stop'], State: 'exited', Status: 'Exited (143) 1 day ago' },
      { Names: ['/error'], State: 'exited', Status: 'Exited (1) 3 hours ago' },
      { Names: ['/oom'], State: 'exited', Status: 'Exited (137) 1 hour ago' },
      { Names: ['/pausa'], State: 'paused', Status: 'Up 1 hour (Paused)' },
      { Names: ['/nuevo'], State: 'created', Status: 'Created' },
    ]);
    assert.deepEqual(counts, { total: 10, running: 3, paused: 1, stopped: 4, restarting: 1, unhealthy: 1, starting: 1, failed: 2, created: 1 });
    assert.deepEqual(problems.map((p) => p.name), ['mal', 'bucle', 'error', 'oom']);
    assert.equal(problems[0].app, 'crm');
    assert.equal(problems[0].managed, true);
    assert.match(problems[3].reason, /memoria/);
  });
});
