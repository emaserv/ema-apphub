import { Request, Router } from 'express';
import fs from 'fs';
import path from 'path';
import cron from 'node-cron';
import { z } from 'zod';
import { one, q } from '../db/pool';
import { ah, badRequest, HttpError, notFound, parse } from '../lib/http';
import { requirePerm } from '../middleware/auth';
import { appAccessParam, canSeeApp, visibleAppIds } from '../services/appAccess';
import { audit } from '../services/audit';
import { backupApp, backupDatabase, deleteBackup, restoreBackup } from '../services/backup';
import { getApp, getEnv } from '../services/core';
import { dumpDatabase, importIntoDatabase, ImportMode, tempFile } from '../services/dbImport';
import { rmrf } from '../lib/util';
import { can } from '../middleware/auth';
import * as dbs from '../services/database';
import * as data from '../services/dbData';
import { listRefs } from '../services/git';
import { saveRepository } from '../services/apps';
import { reloadBackupSchedules } from '../services/monitor';
import { cleanupFiles, ctx, upload } from './_helpers';

const r = Router();
// Toda ruta /applications/:id exige que el usuario tenga acceso a esa app (si no, 404)
r.param('id', appAccessParam);

// ───────── base de datos por ambiente ─────────

r.get('/applications/:id/database', requirePerm('db.view'), ah(async (req, res) => {
  const { env } = await ctx(req);
  res.json(await dbs.databaseInfo(env));
}));

r.post('/applications/:id/database', requirePerm('db.manage'), ah(async (req, res) => {
  const { app, env } = await ctx(req);
  const b = parse(z.object({ databaseName: z.string().max(63).optional(), username: z.string().max(63).optional(), version: z.string().max(3).optional(),
    engine: z.literal('postgres').default('postgres'), environment: z.string().optional() }), req.body);
  try {
    const db = await dbs.createDatabase(app, env, b);
    await audit(req, { action: 'db_create', entityType: 'database', entityId: db?.id, app, details: { environment: env.name, database: db?.database_name } });
    res.status(201).json(db);
  } catch (e: any) {
    await audit(req, { action: 'db_create', entityType: 'database', app, result: 'failure', details: { environment: env.name, error: e.message } });
    throw e;
  }
}));

r.delete('/applications/:id/database', requirePerm('db.manage'), ah(async (req, res) => {
  const { app, env } = await ctx(req);
  if (req.query.confirm !== app.slug) throw badRequest(`Confirme escribiendo el identificador de la aplicación (${app.slug})`);
  await dbs.deleteDatabase(app, env);
  await audit(req, { action: 'db_delete', entityType: 'database', app, details: { environment: env.name } });
  res.json({ ok: true });
}));

r.post('/applications/:id/database/restart', requirePerm('db.manage'), ah(async (req, res) => {
  const { app, env } = await ctx(req);
  await dbs.restartDatabase(env);
  await audit(req, { action: 'db_restart', entityType: 'database', app, details: { environment: env.name } });
  res.json({ ok: true });
}));

r.post('/applications/:id/database/users', requirePerm('db.manage'), ah(async (req, res) => {
  const { app, env } = await ctx(req);
  const b = parse(z.object({ username: z.string(), privileges: z.enum(['readwrite', 'readonly']).default('readwrite'), password: z.string().optional() }), req.body);
  const u = await dbs.addUser(env, b.username, b.privileges, b.password || undefined);
  await audit(req, { action: 'db_user_create', entityType: 'database', app, details: { environment: env.name, username: b.username, privileges: b.privileges } });
  res.status(201).json(u);
}));

r.delete('/applications/:id/database/users/:uid', requirePerm('db.manage'), ah(async (req, res) => {
  const { app, env } = await ctx(req);
  await dbs.removeUser(env, req.params.uid);
  await audit(req, { action: 'db_user_delete', entityType: 'database', app, details: { environment: env.name, credentialId: req.params.uid } });
  res.json({ ok: true });
}));

r.post('/applications/:id/database/users/:uid/password', requirePerm('db.manage'), ah(async (req, res) => {
  const { app, env } = await ctx(req);
  const b = parse(z.object({ password: z.string().optional() }), req.body);
  await dbs.rotatePassword(app, env, req.params.uid, b.password || undefined);
  await audit(req, { action: 'db_password_rotate', entityType: 'database', app, details: { environment: env.name, credentialId: req.params.uid } });
  res.json({ ok: true, message: 'Contraseña actualizada. Por seguridad no se muestra; se inyectó en las variables del ambiente si corresponde.' });
}));

// ───────── importar / exportar datos ─────────
// db.import: Superadmin, Admin y Usuario (en sus apps). Antes de importar se hace un backup automático de la base de destino.

/** De dónde se pueden traer datos: bases de otros ambientes/apps que el usuario ve, y backups de base de datos. */
r.get('/applications/:id/database/import-sources', requirePerm('db.import'), ah(async (req, res) => {
  const { env } = await ctx(req);
  const ids = await visibleAppIds(req.user!);
  const [databases, backups] = await Promise.all([
    q(`SELECT a.id AS application_id, a.name AS application_name, a.slug, e.name AS environment, d.database_name, d.engine_version, d.status
         FROM databases d JOIN application_environments e ON e.id=d.environment_id JOIN applications a ON a.id=d.application_id
        WHERE e.id <> $1 AND ($2::uuid[] IS NULL OR a.id = ANY($2)) ORDER BY a.name, e.name`, [env.id, ids]),
    can(req.user, 'backups.view') ? q(`SELECT b.id, b.created_at, b.size_bytes, b.notes, b.scheduled, a.name AS application_name, a.id AS application_id, e.name AS environment
         FROM backups b JOIN applications a ON a.id=b.application_id LEFT JOIN application_environments e ON e.id=b.environment_id
        WHERE b.type='database' AND b.status='success' AND ($1::uuid[] IS NULL OR a.id = ANY($1))
        ORDER BY b.created_at DESC LIMIT 200`, [ids]) : Promise.resolve([]),
  ]);
  res.json({ databases, backups });
}));

/**
 * Importa datos en la base del ambiente. Origen:
 *  - archivo (multipart, campo "file"): .dump / .backup (pg_dump -Fc), .tar, .sql, y cualquiera de ellos en .gz;
 *  - source=app + sourceApplicationId + sourceEnvironment: copia la base de ese ambiente en este momento;
 *  - source=backup + backupId: un backup de base de datos.
 * mode: replace (borra la base actual y carga la nueva; exige confirm=<identificador de la app>) | append (agrega sobre lo existente).
 */
r.post('/applications/:id/database/import', requirePerm('db.import'), upload.single('file'), ah(async (req, res) => {
  const file = req.file;
  try {
    const { app, env } = await ctx(req);
    const b = parse(z.object({
      source: z.enum(['file', 'app', 'backup']).default(file ? 'file' : 'app'),
      mode: z.enum(['replace', 'append']).default('replace'),
      confirm: z.string().optional(),
      sourceApplicationId: z.string().max(80).optional(), sourceEnvironment: z.string().max(20).optional(),
      backupId: z.string().uuid().optional(), environment: z.string().optional(),
    }), req.body ?? {});
    if (b.mode === 'replace' && b.confirm !== app.slug) throw badRequest(`Para reemplazar los datos confirme escribiendo el identificador de la aplicación (${app.slug})`);
    if (env.name === 'production' && !can(req.user, 'apps.deploy.prod')) throw badRequest('Requiere permiso para modificar Producción (apps.deploy.prod)');

    let source: string;
    let removeSource = false;
    let tmpDir: string | null = null;
    let origin: Record<string, unknown>;
    if (b.source === 'file') {
      if (!file) throw badRequest('Adjunte el archivo a importar (.dump, .sql, .tar o .gz)');
      source = file.path;
      origin = { file: file.originalname, bytes: file.size };
    } else if (b.source === 'backup') {
      if (!b.backupId) throw badRequest('Indique el backup');
      if (!can(req.user, 'backups.view')) throw new HttpError(403, 'Requiere permiso: backups.view');
      const bk = await one(`SELECT * FROM backups WHERE id=$1 AND type='database' AND status='success'`, [b.backupId]);
      if (!bk || !bk.application_id || !(await canSeeApp(req.user!, bk.application_id))) throw notFound('Backup no encontrado');
      if (!bk.file_path || !fs.existsSync(bk.file_path)) throw notFound('El archivo del backup ya no está en el servidor');
      source = bk.file_path;
      origin = { backupId: bk.id, file: path.basename(bk.file_path) };
    } else {
      if (!b.sourceApplicationId) throw badRequest('Indique la aplicación de origen');
      if (!(await canSeeApp(req.user!, b.sourceApplicationId))) throw notFound('Aplicación de origen no encontrada');
      const srcApp = await getApp(b.sourceApplicationId);
      const srcEnv = await getEnv(srcApp.id, b.sourceEnvironment || null);
      if (srcEnv.id === env.id) throw badRequest('El origen y el destino son la misma base');
      const t = tempFile('origen.dump');
      tmpDir = t.dir;
      await dumpDatabase(srcEnv, t.file).catch((e) => { rmrf(t.dir); throw e; });
      source = t.file;
      removeSource = true;
      origin = { application: srcApp.name, environment: srcEnv.name };
    }
    try {
      const result = await importIntoDatabase(app, env, source, { mode: b.mode as ImportMode, userId: req.user!.id, removeSource });
      await audit(req, { action: 'db_import', entityType: 'database', app, details: { environment: env.name, source: b.source, ...origin, mode: b.mode, format: result.format } });
      res.json(result);
    } catch (e: any) {
      await audit(req, { action: 'db_import', entityType: 'database', app, result: 'failure', details: { environment: env.name, source: b.source, ...origin, mode: b.mode, error: e.message } });
      throw e;
    } finally {
      if (tmpDir) rmrf(tmpDir);
    }
  } finally {
    cleanupFiles(file ? [file] : undefined);
  }
}));

/** Descarga una copia de la base ahora (pg_dump). format=custom (.dump, para importar en otra base) | plain (.sql legible). */
r.get('/applications/:id/database/export', requirePerm('db.import'), ah(async (req, res) => {
  const { app, env } = await ctx(req);
  const format = req.query.format === 'plain' ? 'plain' : 'custom';
  const t = tempFile(format === 'plain' ? 'base.sql' : 'base.dump');
  try {
    await dumpDatabase(env, t.file, format);
    await audit(req, { action: 'db_export', entityType: 'database', app, details: { environment: env.name, format } });
    const name = `${app.slug}-${env.name}-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}.${format === 'plain' ? 'sql' : 'dump'}`;
    await new Promise<void>((resolve, reject) => res.download(t.file, name, (err) => (err && !res.headersSent ? reject(err) : resolve())));
  } finally {
    rmrf(t.dir);
  }
}));

// ───────── datos de la base: tablas y registros ─────────
// Ver: db.view (Superadmin, Admin, Desarrollador). Agregar, editar y eliminar: db.data.edit (Superadmin, Admin).

const TABLE_REF = { schema: z.string().min(1).max(63), table: z.string().min(1).max(63) };
const VALUES = z.record(z.string().max(63), z.string().max(1_000_000).nullable());
const PK = z.record(z.string().max(63), z.string().max(10_000));

r.get('/applications/:id/database/tables', requirePerm('db.view'), ah(async (req, res) => {
  const { env } = await ctx(req);
  res.json(await data.listTables(await data.execFor(env.id)));
}));

r.get('/applications/:id/database/rows', requirePerm('db.view'), ah(async (req, res) => {
  const { env } = await ctx(req);
  const b = parse(z.object({ ...TABLE_REF, limit: z.coerce.number().int().optional(), offset: z.coerce.number().int().optional(),
    order: z.string().max(63).optional(), dir: z.enum(['asc', 'desc']).optional(),
    search: z.string().max(500).optional(), filters: z.string().max(20_000).optional() }), req.query);
  // filters: JSON [{ col, op, value }] (viene en la query string)
  let filters: data.RowFilter[] = [];
  if (b.filters) {
    let raw: unknown;
    try { raw = JSON.parse(b.filters); } catch { throw badRequest('Filtros inválidos'); }
    filters = parse(z.array(z.object({ col: z.string().min(1).max(63), op: z.enum(data.FILTER_OPS), value: z.string().max(1000).optional() })).max(40), raw);
  }
  const exec = await data.execFor(env.id);
  const t = await data.tableInfo(exec, b.schema, b.table);
  const page = await data.readRows(exec, t, { limit: b.limit ?? 50, offset: b.offset ?? 0, order: b.order || undefined, dir: b.dir, filters, search: b.search });
  res.json({ table: { ...t, editable: data.editable(t) }, ...page });
}));

r.post('/applications/:id/database/rows', requirePerm('db.data.edit'), ah(async (req, res) => {
  const { app, env } = await ctx(req);
  const b = parse(z.object({ ...TABLE_REF, values: VALUES, environment: z.string().optional() }), req.body);
  const exec = await data.execFor(env.id);
  const t = await data.tableInfo(exec, b.schema, b.table);
  await data.writeOne(exec, data.insertSql(t, b.values));
  // En la auditoría van la tabla y las columnas, no los valores (pueden ser datos personales o sensibles)
  await audit(req, { action: 'db_row_insert', entityType: 'database', app, details: { environment: env.name, table: `${t.schema}.${t.name}`, columns: Object.keys(b.values) } });
  res.status(201).json({ ok: true });
}));

r.put('/applications/:id/database/rows', requirePerm('db.data.edit'), ah(async (req, res) => {
  const { app, env } = await ctx(req);
  const b = parse(z.object({ ...TABLE_REF, pk: PK, values: VALUES, environment: z.string().optional() }), req.body);
  const exec = await data.execFor(env.id);
  const t = await data.tableInfo(exec, b.schema, b.table);
  await data.writeOne(exec, data.updateSql(t, b.pk, b.values));
  await audit(req, { action: 'db_row_update', entityType: 'database', app, details: { environment: env.name, table: `${t.schema}.${t.name}`, pk: b.pk, columns: Object.keys(b.values) } });
  res.json({ ok: true });
}));

r.post('/applications/:id/database/rows/delete', requirePerm('db.data.edit'), ah(async (req, res) => {
  const { app, env } = await ctx(req);
  const b = parse(z.object({ ...TABLE_REF, pk: PK, environment: z.string().optional() }), req.body);
  const exec = await data.execFor(env.id);
  const t = await data.tableInfo(exec, b.schema, b.table);
  await data.writeOne(exec, data.deleteSql(t, b.pk));
  await audit(req, { action: 'db_row_delete', entityType: 'database', app, details: { environment: env.name, table: `${t.schema}.${t.name}`, pk: b.pk } });
  res.json({ ok: true });
}));

r.get('/databases', requirePerm('db.view'), ah(async (req, res) => {
  res.json(await q(
    `SELECT d.id, d.engine, d.engine_version, d.container_name, d.host, d.port, d.database_name, d.status, d.created_at,
            a.id AS application_id, a.name AS application_name, a.slug, e.name AS environment,
            (SELECT username FROM database_credentials c WHERE c.database_id=d.id AND c.is_owner) AS owner,
            (SELECT count(*)::int FROM database_credentials c WHERE c.database_id=d.id) AS users_count,
            (SELECT max(created_at) FROM backups b WHERE b.database_id=d.id AND b.status='success') AS last_backup
       FROM databases d JOIN applications a ON a.id=d.application_id JOIN application_environments e ON e.id=d.environment_id
      WHERE ($1::uuid[] IS NULL OR a.id = ANY($1))
      ORDER BY a.name, e.name`, [await visibleAppIds(req.user!)]));
}));

// ───────── backups ─────────

r.get('/backups', requirePerm('backups.view'), ah(async (req, res) => {
  const appId = req.query.applicationId as string | undefined;
  res.json(await q(
    `SELECT b.id, b.type, b.status, b.size_bytes, b.scheduled, b.notes, b.error, b.created_at, b.finished_at, b.app_slug,
            a.id AS application_id, a.name AS application_name, e.name AS environment, u.full_name AS user_name,
            regexp_replace(b.file_path, '^.*/', '') AS file_name
       FROM backups b LEFT JOIN applications a ON a.id=b.application_id LEFT JOIN application_environments e ON e.id=b.environment_id
       LEFT JOIN users u ON u.id=b.created_by
      WHERE ($1::uuid IS NULL OR b.application_id=$1) AND ($2::uuid[] IS NULL OR b.application_id = ANY($2))
      ORDER BY b.created_at DESC LIMIT 500`, [appId ?? null, await visibleAppIds(req.user!)]));
}));

r.post('/applications/:id/backup', requirePerm('backups.manage'), ah(async (req, res) => {
  const { app, env } = await ctx(req);
  const b = parse(z.object({ type: z.enum(['app', 'database', 'both']).default('both'), notes: z.string().max(500).optional(), environment: z.string().optional() }), req.body);
  const out: any[] = [];
  const hasDb = await one(`SELECT 1 FROM databases WHERE environment_id=$1`, [env.id]);
  if (b.type !== 'database') out.push(await backupApp(app, env, req.user!.id, false, b.notes));
  if (b.type !== 'app') {
    if (!hasDb && b.type === 'database') throw badRequest('El ambiente no tiene base de datos');
    if (hasDb) out.push(await backupDatabase(app, env, req.user!.id, false, b.notes));
  }
  await audit(req, { action: 'backup', entityType: 'backup', app, details: { environment: env.name, type: b.type } });
  res.status(201).json(out);
}));

r.post('/applications/:id/restore', requirePerm('backups.manage'), ah(async (req, res) => {
  const app = await getApp(req.params.id);
  const { backupId } = parse(z.object({ backupId: z.string().uuid() }), req.body);
  const b = await one(`SELECT application_id FROM backups WHERE id=$1`, [backupId]);
  if (!b || b.application_id !== app.id) throw notFound('Backup no encontrado para esta aplicación');
  try {
    const result = await restoreBackup(backupId, req.user!);
    await audit(req, { action: 'restore', entityType: 'backup', entityId: backupId, app, details: result });
    res.json(result);
  } catch (e: any) {
    await audit(req, { action: 'restore', entityType: 'backup', entityId: backupId, app, result: 'failure', details: { error: e.message } });
    throw e;
  }
}));

/** Backup por id, sólo si es de una app que el usuario puede ver. */
async function visibleBackup(req: Request, bid: string) {
  const b = await one(`SELECT * FROM backups WHERE id::text=$1`, [bid]);
  const ids = await visibleAppIds(req.user!);
  if (!b || (ids && !ids.includes(b.application_id))) throw notFound('Backup no encontrado');
  return b;
}

r.get('/backups/:bid/download', requirePerm('backups.manage'), ah(async (req, res) => {
  const b = await visibleBackup(req, req.params.bid);
  if (!b.file_path || !fs.existsSync(b.file_path)) throw notFound('Archivo de backup no disponible');
  await audit(req, { action: 'backup_download', entityType: 'backup', entityId: b.id, details: { file: path.basename(b.file_path) } });
  res.download(b.file_path, path.basename(b.file_path));
}));

r.delete('/backups/:bid', requirePerm('backups.manage'), ah(async (req, res) => {
  await visibleBackup(req, req.params.bid);
  await deleteBackup(req.params.bid);
  await audit(req, { action: 'backup_delete', entityType: 'backup', entityId: req.params.bid });
  res.json({ ok: true });
}));

r.get('/applications/:id/backup-schedules', requirePerm('backups.view'), ah(async (req, res) => {
  const app = await getApp(req.params.id);
  res.json(await q(`SELECT s.*, e.name AS environment FROM backup_schedules s JOIN application_environments e ON e.id=s.environment_id
                    WHERE e.application_id=$1 ORDER BY e.name, s.type`, [app.id]));
}));

r.post('/applications/:id/backup-schedules', requirePerm('backups.manage'), ah(async (req, res) => {
  const { app, env } = await ctx(req);
  const b = parse(z.object({ type: z.enum(['app', 'database']), cron: z.string().max(60), retention: z.number().int().min(1).max(365).default(7),
    enabled: z.boolean().default(true), environment: z.string().optional() }), req.body);
  if (!cron.validate(b.cron)) throw badRequest('Expresión cron inválida (ej: "0 3 * * *" = todos los días 03:00)');
  const s = await one(`INSERT INTO backup_schedules (environment_id, type, cron, retention, enabled) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [env.id, b.type, b.cron, b.retention, b.enabled]);
  await reloadBackupSchedules();
  await audit(req, { action: 'backup_schedule_create', entityType: 'backup_schedule', entityId: s.id, app, details: b });
  res.status(201).json(s);
}));

r.delete('/applications/:id/backup-schedules/:sid', requirePerm('backups.manage'), ah(async (req, res) => {
  const app = await getApp(req.params.id);
  await q(`DELETE FROM backup_schedules s USING application_environments e WHERE s.id=$1 AND e.id=s.environment_id AND e.application_id=$2`, [req.params.sid, app.id]);
  await reloadBackupSchedules();
  await audit(req, { action: 'backup_schedule_delete', entityType: 'backup_schedule', entityId: req.params.sid, app });
  res.json({ ok: true });
}));

// ───────── repositorio Git ─────────

const GIT = z.object({
  url: z.string().min(4).max(500), provider: z.string().optional(), authType: z.enum(['none', 'token', 'basic', 'ssh']).default('none'),
  username: z.string().max(120).nullable().optional(), credential: z.string().max(20000).nullable().optional(),
  branch: z.string().max(200).nullable().optional(), tag: z.string().max(200).nullable().optional(), commit: z.string().max(64).nullable().optional(),
  subdirectory: z.string().max(255).nullable().optional(), autoDeployEnvironment: z.enum(['development', 'test', 'staging', 'production']).nullable().optional(),
});

r.put('/applications/:id/repository', requirePerm('git.manage'), ah(async (req, res) => {
  const app = await getApp(req.params.id);
  const b = parse(GIT, req.body);
  await saveRepository(app.id, { ...b, subdirectory: b.subdirectory ?? undefined, autoDeployEnvironment: b.autoDeployEnvironment ?? undefined });
  await audit(req, { action: 'repository_update', entityType: 'repository', app, details: { url: b.url, branch: b.branch, tag: b.tag, commit: b.commit, authType: b.authType } });
  res.json({ ok: true });
}));

r.delete('/applications/:id/repository', requirePerm('git.manage'), ah(async (req, res) => {
  const app = await getApp(req.params.id);
  await q(`DELETE FROM repositories WHERE application_id=$1`, [app.id]);
  await audit(req, { action: 'repository_delete', entityType: 'repository', app });
  res.json({ ok: true });
}));

r.post('/git/refs', requirePerm('git.manage', 'apps.create'), ah(async (req, res) => {
  const b = parse(GIT, req.body);
  res.json(await listRefs(b));
}));

r.get('/repositories', requirePerm('apps.view'), ah(async (req, res) => {
  res.json(await q(`SELECT r.id, r.provider, r.url, r.auth_type, r.branch, r.tag, r.commit_sha, r.last_commit, r.last_sync_at, r.auto_deploy_environment,
                           a.id AS application_id, a.name AS application_name, a.slug
                      FROM repositories r JOIN applications a ON a.id=r.application_id
                     WHERE ($1::uuid[] IS NULL OR a.id = ANY($1)) ORDER BY a.name`, [await visibleAppIds(req.user!)]));
}));

export default r;
