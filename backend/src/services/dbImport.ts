import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { pipeline } from 'stream/promises';
import zlib from 'zlib';
import { one } from '../db/pool';
import { run } from '../lib/exec';
import { badRequest, notFound } from '../lib/http';
import { rmrf } from '../lib/util';
import { backupDatabase } from './backup';
import { AppRow, EnvRow } from './core';
import { ownerCredentials, reapplyGrants } from './database';
import { pgErrorMessage } from './dbData';
import { createStaging } from './storage';

/**
 * Importador de bases PostgreSQL: carga en la base de un ambiente los datos de
 *  - un archivo subido: copia de pg_dump en formato custom (.dump), tar, o SQL (.sql), opcionalmente comprimido con gzip (.gz);
 *  - la base de otro ambiente u otra aplicación (pg_dump en el momento);
 *  - un backup de base de datos ya hecho (de cualquier aplicación visible).
 *
 * Cómo se hace, para que nunca quede a medias:
 *  1. Se hace un backup automático de la base de destino (si falla, no se importa).
 *  2. Todo se lleva a SQL (pg_restore -f - con --no-owner --no-privileges: los dueños y permisos del origen no existen acá)
 *     y se limpia línea por línea (prepareSql).
 *  3. Se ejecuta en UNA sola transacción con psql: si algo falla, no cambia nada.
 *     En modo "reemplazar", la misma transacción primero borra los esquemas de la base.
 *  4. Se vuelven a dar los permisos a los usuarios adicionales de la base.
 */

export type ImportMode = 'replace' | 'append';
export type DumpFormat = 'custom' | 'tar' | 'gzip' | 'plain';

/** Formato de un archivo por sus primeros bytes (al menos 262). */
export function detectDumpFormat(head: Buffer): DumpFormat {
  if (head.length >= 5 && head.subarray(0, 5).toString('latin1') === 'PGDMP') return 'custom';
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) return 'gzip';
  if (head.length >= 262 && head.subarray(257, 262).toString('latin1') === 'ustar') return 'tar';
  return 'plain';
}

/** Borra todos los esquemas de la base (los de sistema no) y deja un public vacío. Va dentro de la transacción del import. */
export function resetSchemasSql(owner: string) {
  return `DO $apphub$ DECLARE s text; BEGIN
  FOR s IN SELECT nspname FROM pg_namespace WHERE nspname NOT IN ('pg_catalog', 'information_schema') AND nspname NOT LIKE 'pg\\_%' LOOP
    EXECUTE format('DROP SCHEMA %I CASCADE', s);
  END LOOP;
END $apphub$;
CREATE SCHEMA public;
ALTER SCHEMA public OWNER TO "${owner.replace(/"/g, '""')}";
GRANT USAGE ON SCHEMA public TO PUBLIC;
`;
}

/**
 * Limpia un script SQL línea por línea antes de ejecutarlo:
 *  - quita lo que depende de la instalación de origen: dueños (OWNER TO), permisos (GRANT/REVOKE), cambios de usuario,
 *    crear/borrar/conectarse a otra base, parámetros que esta versión de PostgreSQL puede no conocer;
 *  - "CREATE SCHEMA public" pasa a "IF NOT EXISTS" (la base siempre lo tiene);
 *  - rechaza comandos de psql que ejecutan programas o leen archivos (\! \i \o …) y COPY … PROGRAM.
 * Los datos de los COPY … FROM stdin se copian tal cual (pueden empezar con \N, que es NULL).
 */
export class SqlCleaner {
  private inCopy = false;
  dropped = 0;

  line(raw: string): string | null {
    if (this.inCopy) {
      if (raw === '\\.') this.inCopy = false;
      return raw;
    }
    const l = raw.trim();
    if (/^COPY\b[\s\S]*\bFROM\s+stdin\b/i.test(l)) {
      this.inCopy = true;
      return raw;
    }
    if (/^COPY\b[\s\S]*\b(TO|FROM)\s+PROGRAM\b/i.test(l)) throw badRequest('El archivo usa COPY … PROGRAM (ejecutar programas): no está permitido');
    if (l.startsWith('\\')) {
      // \restrict / \unrestrict (dumps nuevos de PostgreSQL) y \connect se ignoran; el resto de los comandos de psql no se permite
      if (/^\\(restrict|unrestrict|connect|c)\b/.test(l)) { this.dropped++; return null; }
      if (l === '\\.') return null;
      throw badRequest(`El archivo tiene un comando de psql que no se permite al importar: ${l.slice(0, 40)}`);
    }
    if (/^ALTER\s+.+\s+OWNER\s+TO\s+/i.test(l)
      || /^(GRANT|REVOKE)\s/i.test(l)
      || /^ALTER\s+DEFAULT\s+PRIVILEGES\s/i.test(l)
      || /^(CREATE|DROP|ALTER)\s+DATABASE\s/i.test(l)
      || /^(CREATE|ALTER|DROP)\s+(ROLE|USER)\s/i.test(l)
      || /^SET\s+(SESSION\s+AUTHORIZATION|ROLE)\b/i.test(l)
      || /^RESET\s+(SESSION\s+AUTHORIZATION|ROLE)\b/i.test(l)
      // Parámetros de versiones más nuevas: en una base más vieja darían error y cortarían todo el import
      || /^SET\s+(transaction_timeout|default_table_access_method)\s*=/i.test(l)
      || /^SELECT\s+pg_catalog\.set_config\('default_table_access_method'/i.test(l)) {
      this.dropped++;
      return null;
    }
    if (/^CREATE\s+SCHEMA\s+public\s*;$/i.test(l)) return 'CREATE SCHEMA IF NOT EXISTS public;';
    return raw;
  }

  /** Al terminar: un COPY sin su "\." final indica un archivo cortado. */
  finish() {
    if (this.inCopy) throw badRequest('El archivo está incompleto: termina en medio de los datos de una tabla (COPY sin "\\.")');
  }
}

/** Escribe el script final: (reset de esquemas) + el SQL limpio. */
export async function prepareSql(source: string, target: string, opts: { reset?: string }) {
  const out = fs.createWriteStream(target);
  let failed: Error | null = null;
  out.on('error', (e) => { failed = e; });
  const write = (s: string) => new Promise<void>((res, rej) => {
    if (failed) return rej(failed);
    if (out.write(s)) res(); else out.once('drain', () => res());
  });
  const cleaner = new SqlCleaner();
  let statements = 0;
  try {
    // Sin avisos (NOTICE) de PostgreSQL: si no, su DETAIL se mezcla con el mensaje del error real
    await write('SET client_min_messages = warning;\n');
    if (opts.reset) await write(opts.reset);
    const rl = readline.createInterface({ input: fs.createReadStream(source, { encoding: 'utf8' }), crlfDelay: Infinity });
    for await (const raw of rl) {
      const l = cleaner.line(raw);
      if (l === null) continue;
      if (/;\s*$/.test(l)) statements++;
      await write(l + '\n');
    }
    cleaner.finish();
  } finally {
    await new Promise<void>((res) => out.end(res));
  }
  return { statements, dropped: cleaner.dropped };
}

async function head(file: string, n = 512) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    const read = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/** La base responde (pg_isready dentro de su contenedor). */
async function assertDbReady(db: any, username: string, which: string) {
  const r = await run('docker', ['exec', db.container_name, 'pg_isready', '-U', username, '-d', db.database_name], { timeoutMs: 20_000 }).catch(() => null);
  if (!r || r.code !== 0) throw badRequest(`La base de datos de ${which} no está en ejecución o no responde`);
}

/** Base del ambiente, encendida, con su usuario propietario. */
async function targetDb(env: EnvRow) {
  const db = await one(`SELECT * FROM databases WHERE environment_id=$1`, [env.id]);
  if (!db) throw notFound('El ambiente no tiene base de datos: créela primero (pestaña Base de datos)');
  const creds = await ownerCredentials(db.id);
  await assertDbReady(db, creds.username, 'destino');
  return { db, ...creds };
}

/** pg_dump de la base de otro ambiente (formato custom) a un archivo. */
export async function dumpDatabase(env: EnvRow, file: string, format: 'custom' | 'plain' = 'custom') {
  const db = await one(`SELECT * FROM databases WHERE environment_id=$1`, [env.id]);
  if (!db) throw notFound('El ambiente no tiene base de datos');
  const { username } = await ownerCredentials(db.id);
  await assertDbReady(db, username, 'origen');
  const r = await run('docker', ['exec', db.container_name, 'pg_dump', '-U', username, '-d', db.database_name,
    format === 'custom' ? '-Fc' : '-Fp', '--no-owner', '--no-privileges'], { stdoutFile: file, timeoutMs: 60 * 60_000 });
  if (r.code !== 0) throw badRequest(`No se pudo leer la base de origen (pg_dump): ${pgErrorMessage(r.stderr)}`);
  return db;
}

export interface ImportResult { mode: ImportMode; format: DumpFormat; statements: number; ignored: number; safetyBackupId: string | null; sizeBytes: number }

/**
 * Importa `file` en la base del ambiente. `file` se borra al terminar sólo si `removeSource`.
 * Lanza un error 400 con el mensaje de PostgreSQL si algo falla (y en ese caso la base queda como estaba).
 */
export async function importIntoDatabase(app: AppRow, env: EnvRow, file: string, opts: { mode: ImportMode; userId: string | null; removeSource?: boolean }): Promise<ImportResult> {
  const { db, username } = await targetDb(env);
  const work = createStaging('import');
  try {
    let src = file;
    let format = detectDumpFormat(await head(src));
    if (format === 'gzip') {
      const raw = path.join(work, 'descomprimido');
      try { await pipeline(fs.createReadStream(src), zlib.createGunzip(), fs.createWriteStream(raw)); } catch {
        throw badRequest('El archivo .gz está dañado o no es gzip');
      }
      src = raw;
      format = detectDumpFormat(await head(src));
      if (format === 'gzip') throw badRequest('El archivo está comprimido dos veces');
    }
    const sizeBytes = fs.statSync(src).size;
    if (!sizeBytes) throw badRequest('El archivo está vacío');

    // 1) Copia de seguridad de la base de destino antes de tocarla
    let safetyBackupId: string | null = null;
    try {
      const b = await backupDatabase(app, env, opts.userId, false, 'Copia automática antes de importar datos');
      safetyBackupId = b?.id ?? null;
    } catch (e: any) {
      throw badRequest(`No se importó nada: falló el backup previo de la base de destino (${e.message})`);
    }

    // 2) Todo a SQL
    let sql = src;
    if (format === 'custom' || format === 'tar') {
      sql = path.join(work, 'dump.sql');
      const r = await run('docker', ['exec', '-i', db.container_name, 'pg_restore', '--no-owner', '--no-privileges', '-f', '-'],
        { stdinFile: src, stdoutFile: sql, timeoutMs: 60 * 60_000 });
      if (r.code !== 0) {
        const msg = r.stderr.trim().split('\n').slice(-3).join(' ');
        throw badRequest(/unsupported version/i.test(msg)
          ? `La copia la generó una versión de PostgreSQL más nueva que la de esta base (${db.engine_version}). Genere el archivo en formato SQL (pg_dump -Fp) o use una base de igual o mayor versión.`
          : `El archivo no es una copia válida de PostgreSQL: ${msg}`);
      }
    }
    const final = path.join(work, 'import.sql');
    const prep = await prepareSql(sql, final, { reset: opts.mode === 'replace' ? resetSchemasSql(username) : undefined });

    // 3) Una sola transacción: o entra todo o no cambia nada
    const r = await run('docker', ['exec', '-i', db.container_name, 'psql', '-v', 'ON_ERROR_STOP=1', '-X', '-q', '--single-transaction',
      '-U', username, '-d', db.database_name], { stdinFile: final, timeoutMs: 60 * 60_000 });
    if (r.code !== 0) throw badRequest(`No se importó nada (la base quedó como estaba): ${pgErrorMessage(r.stderr)}`);

    // 4) Permisos de los usuarios adicionales
    await reapplyGrants(db.id).catch((e) => console.error('[import] permisos de usuarios', e.message));
    return { mode: opts.mode, format, statements: prep.statements, ignored: prep.dropped, safetyBackupId, sizeBytes };
  } finally {
    rmrf(work);
    if (opts.removeSource) fs.rmSync(file, { force: true });
  }
}

/** Carpeta temporal para un archivo intermedio (dump de otra base, etc.). Borrarla con rmrf(dir). */
export function tempFile(name: string) {
  const dir = createStaging('dump');
  return { dir, file: path.join(dir, name) };
}
