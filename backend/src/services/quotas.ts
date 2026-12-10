import { one, q } from '../db/pool';
import { HttpError } from '../lib/http';
import { UNRESTRICTED_ROLES } from './appAccess';

/**
 * Cuotas por usuario. Se aplican sobre las aplicaciones que creó el usuario (applications.author_id):
 *  · maxApps      cantidad máxima de aplicaciones
 *  · maxDiskMb    espacio en disco: código de las versiones + backups
 *  · maxMemoryMb  memoria RAM: suma de los límites de memoria de sus ambientes en ejecución
 * Orden: cuota propia del usuario → valor por defecto de la plataforma (settings 'quotas.defaults';
 * no vale para Superadmin ni Admin) → sin límite (null).
 */
export interface Quota { maxApps: number | null; maxDiskMb: number | null; maxMemoryMb: number | null }
export interface Usage { apps: number; diskBytes: number; memoryMb: number }

const MB = 1024 * 1024;
const NO_LIMIT: Quota = { maxApps: null, maxDiskMb: null, maxMemoryMb: null };
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? null : Number(v));

export async function defaultQuotas(): Promise<Quota> {
  const r = await one(`SELECT value FROM settings WHERE key='quotas.defaults'`);
  const v = r?.value ?? {};
  return { maxApps: num(v.maxApps), maxDiskMb: num(v.maxDiskMb), maxMemoryMb: num(v.maxMemoryMb) };
}

export async function saveDefaultQuotas(qt: Quota) {
  await q(`INSERT INTO settings (key, value, updated_at) VALUES ('quotas.defaults', $1, now())
           ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`, [JSON.stringify(qt)]);
}

/** Combina la cuota propia con la de la plataforma (función pura: la usan los tests). */
export function resolveQuota(own: Quota, role: string, defaults: Quota): Quota {
  const d = UNRESTRICTED_ROLES.includes(role) ? NO_LIMIT : defaults;
  return { maxApps: own.maxApps ?? d.maxApps, maxDiskMb: own.maxDiskMb ?? d.maxDiskMb, maxMemoryMb: own.maxMemoryMb ?? d.maxMemoryMb };
}

/** Cuota efectiva del usuario. */
export async function effectiveQuota(userId: string): Promise<Quota> {
  const u = await one(`SELECT u.max_apps, u.max_disk_mb, u.max_memory_mb, r.code AS role FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=$1`, [userId]);
  if (!u) return NO_LIMIT;
  return resolveQuota({ maxApps: u.max_apps, maxDiskMb: u.max_disk_mb, maxMemoryMb: u.max_memory_mb }, u.role, await defaultQuotas());
}

/** Consumo actual del usuario (aplicaciones que creó). */
export async function usage(userId: string): Promise<Usage> {
  const r = await one(`
    SELECT (SELECT count(*)::int FROM applications WHERE author_id=$1) AS apps,
           (SELECT COALESCE(sum(v.size_bytes),0)::bigint FROM application_versions v JOIN applications a ON a.id=v.application_id WHERE a.author_id=$1)
         + (SELECT COALESCE(sum(b.size_bytes),0)::bigint FROM backups b JOIN applications a ON a.id=b.application_id WHERE a.author_id=$1 AND b.status='success') AS disk_bytes,
           (SELECT COALESCE(sum(e.memory_limit_mb),0)::int FROM application_environments e JOIN applications a ON a.id=e.application_id
             WHERE a.author_id=$1 AND e.status IN ('running','deploying')) AS memory_mb`, [userId]);
  return { apps: r?.apps ?? 0, diskBytes: Number(r?.disk_bytes ?? 0), memoryMb: r?.memory_mb ?? 0 };
}

export async function quotaSummary(userId: string) {
  const [quota, use] = await Promise.all([effectiveQuota(userId), usage(userId)]);
  return { quota, usage: use, limited: quota.maxApps !== null || quota.maxDiskMb !== null || quota.maxMemoryMb !== null };
}

const exceeded = (msg: string) => new HttpError(409, msg);
const fmtMb = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${mb} MB`);

/** Al crear o clonar una aplicación. */
export async function assertCanCreateApp(userId: string) {
  const { maxApps } = await effectiveQuota(userId);
  if (maxApps === null) return;
  const { apps } = await usage(userId);
  if (apps >= maxApps) throw exceeded(`Cuota alcanzada: su cuenta permite ${maxApps} aplicación(es) y ya tiene ${apps}. Elimine alguna o pida más cuota a un administrador.`);
}

/** Al subir código o crear versiones: `extraBytes` es lo que se va a agregar. `ownerId` = autor de la aplicación. */
export async function assertDiskQuota(ownerId: string | null, extraBytes: number) {
  if (!ownerId) return;
  const { maxDiskMb } = await effectiveQuota(ownerId);
  if (maxDiskMb === null) return;
  const { diskBytes } = await usage(ownerId);
  if (diskBytes + extraBytes > maxDiskMb * MB) {
    throw exceeded(`Cuota de disco superada: ${fmtMb(Math.round(diskBytes / MB))} usados + ${fmtMb(Math.round(extraBytes / MB))} nuevos > ${fmtMb(maxDiskMb)} permitidos. Elimine versiones o backups viejos o pida más cuota.`);
  }
}

/**
 * Al configurar, desplegar o iniciar un ambiente. Si el autor de la app tiene cuota de memoria, el ambiente debe tener
 * límite de memoria y la suma de sus ambientes en ejecución no puede superarla.
 * `envId` se excluye de la suma (se cuenta con `memoryMb`); `countThisEnv: false` = sólo revisa los demás.
 */
export async function assertMemoryQuota(ownerId: string | null, envId: string | null, memoryMb: number | null, countThisEnv = true) {
  if (!ownerId) return;
  const { maxMemoryMb } = await effectiveQuota(ownerId);
  if (maxMemoryMb === null) return;
  if (countThisEnv && !memoryMb) {
    throw exceeded(`La cuenta dueña de la aplicación tiene una cuota de memoria de ${fmtMb(maxMemoryMb)}: defina un límite de memoria para el ambiente (pestaña "Puertos y dominio").`);
  }
  const r = await one(`SELECT COALESCE(sum(e.memory_limit_mb),0)::int AS mb FROM application_environments e JOIN applications a ON a.id=e.application_id
                        WHERE a.author_id=$1 AND e.status IN ('running','deploying') AND ($2::uuid IS NULL OR e.id <> $2)`, [ownerId, envId]);
  const total = (r?.mb ?? 0) + (countThisEnv ? memoryMb ?? 0 : 0);
  if (total > maxMemoryMb) {
    throw exceeded(`Cuota de memoria superada: ${fmtMb(total)} entre los ambientes en ejecución > ${fmtMb(maxMemoryMb)} permitidos. Detenga otro ambiente, baje el límite o pida más cuota.`);
  }
}
