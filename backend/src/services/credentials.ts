import { one, q } from '../db/pool';
import { decrypt } from '../lib/crypto';
import { listVars } from './core';

/**
 * Credenciales de un ambiente en un solo lugar (pestaña "Credenciales" y apartado general):
 * usuarios de la base con su contraseña y URL de conexión, y las variables que son credenciales
 * (las secretas y las que por su nombre son usuarios, contraseñas, tokens o claves).
 * Los valores se devuelven en claro: las rutas que usan esto exigen secrets.view y lo auditan.
 */

/** Nombres de variable que son credenciales aunque no se hayan marcado como secretas. */
export const CREDENTIAL_NAME_RE = /(USER|USERNAME|LOGIN|EMAIL|PASS|PASSWD|PASSWORD|SECRET|TOKEN|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CLIENT_ID|CLIENT_SECRET|CREDENTIAL)/i;
/** Variables que la plataforma maneja sola por la base de datos: se muestran en la sección de la base, no se editan sueltas. */
export const DB_SYSTEM_RE = /^DATABASE_/;

export interface CredentialVar { key: string; value: string; isSecret: boolean; isSystem: boolean; updatedAt: string }

/** Las variables que se muestran como credenciales (función pura: la usan los tests). */
export function credentialVars<T extends { key: string; isSecret: boolean; isSystem: boolean }>(vars: T[]): T[] {
  return vars.filter((v) => !(v.isSystem && DB_SYSTEM_RE.test(v.key)) && (v.isSecret || CREDENTIAL_NAME_RE.test(v.key)));
}

export async function environmentCredentials(envId: string) {
  const vars: CredentialVar[] = (await listVars(envId)).map((v) => ({
    key: v.key, value: v.is_secret ? safeDecrypt(v.value_enc) : v.value ?? '', isSecret: v.is_secret, isSystem: v.is_system, updatedAt: v.updated_at,
  }));
  const db = await one(`SELECT * FROM databases WHERE environment_id=$1`, [envId]);
  let database: any = null;
  if (db) {
    const creds = await q(`SELECT id, username, password_enc, is_owner, privileges, created_at, rotated_at FROM database_credentials
                            WHERE database_id=$1 ORDER BY is_owner DESC, username`, [db.id]);
    database = {
      engine: db.engine, version: db.engine_version, host: db.host, port: db.port, database: db.database_name, container: db.container_name,
      users: creds.map((c: any) => {
        const password = safeDecrypt(c.password_enc);
        return {
          id: c.id, username: c.username, password, isOwner: c.is_owner, privileges: c.privileges, createdAt: c.created_at, rotatedAt: c.rotated_at,
          url: `postgresql://${c.username}:${encodeURIComponent(password)}@${db.host}:${db.port}/${db.database_name}`,
        };
      }),
    };
  }
  return { database, variables: credentialVars(vars) };
}

/** Un secreto que no se puede descifrar (MASTER_KEY cambiada) no rompe toda la pantalla: se informa en su lugar. */
function safeDecrypt(v: string | null): string {
  try { return decrypt(v); } catch { return '(no se puede descifrar: fue guardado con otra MASTER_KEY)'; }
}

/** Resumen para el apartado general: por ambiente, cuántas credenciales tiene (sin valores). `ids` null = todas las apps. */
export async function credentialsSummary(ids: string[] | null) {
  const rows = await q(`
    SELECT a.id AS application_id, a.name AS application_name, a.slug, e.name AS environment, e.status,
           d.database_name, d.status AS database_status,
           (SELECT count(*)::int FROM database_credentials c WHERE c.database_id=d.id) AS db_users,
           COALESCE((SELECT json_agg(json_build_object('key', v.key, 'isSecret', v.is_secret, 'isSystem', v.is_system))
                       FROM environment_variables v WHERE v.environment_id=e.id), '[]') AS vars
      FROM applications a JOIN application_environments e ON e.application_id=a.id
      LEFT JOIN databases d ON d.environment_id=e.id
     WHERE ($1::uuid[] IS NULL OR a.id = ANY($1))
     ORDER BY a.name, array_position(ARRAY['production','staging','test','development'], e.name::text)`, [ids]);
  return rows.map(({ vars, ...r }: any) => ({ ...r, credentials: credentialVars(vars).length }));
}
