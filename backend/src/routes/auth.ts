import bcrypt from 'bcryptjs';
import { Router } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { z } from 'zod';
import { one, q } from '../db/pool';
import { ah, badRequest, conflict, HttpError, notFound, parse } from '../lib/http';
import { AUTH_COOKIE, authenticate, clearSession, issueSession, requirePerm, revokeSessions, signToken, userFromToken } from '../middleware/auth';
import { audit } from '../services/audit';
import { closeUserSockets } from '../services/liveSockets';
import { isOwnerScoped } from '../services/appAccess';
import { internalKeyOk, mcpEnabled, mcpInfo, mcpLoginUrl, mcpUrl, setMcpToken, userByMcpToken, userMcpToken } from '../services/mcp';
import { quotaSummary } from '../services/quotas';

export const publicAuth = Router();
export const privateAuth = Router();

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Demasiados intentos. Espere 15 minutos.' }, skipSuccessfulRequests: true });

const PASSWORD = z.string().min(10, 'Mínimo 10 caracteres').max(200)
  .refine((p) => /[A-Za-z]/.test(p) && /\d/.test(p), 'Debe contener letras y números');

publicAuth.post('/auth/login', loginLimiter, ah(async (req, res) => {
  const b = parse(z.object({ username: z.string().min(1).max(160), password: z.string().min(1).max(200) }), req.body);
  const u = await one(`SELECT * FROM users WHERE lower(username)=lower($1) OR lower(email)=lower($1)`, [b.username]);
  const ok = u && u.active && (await bcrypt.compare(b.password, u.password_hash));
  if (!ok) {
    await audit(req, { action: 'login', entityType: 'user', result: 'failure', details: { username: b.username } }, u ? { id: u.id, username: u.username } : { id: null as any, username: b.username });
    throw new HttpError(401, 'Usuario o contraseña incorrectos');
  }
  await q(`UPDATE users SET last_login_at=now() WHERE id=$1`, [u.id]);
  issueSession(res, u.id, u.session_version);
  await audit(req, { action: 'login', entityType: 'user', entityId: u.id }, { id: u.id, username: u.username });
  res.json({ ok: true, mustChangePassword: u.must_change_password });
}));

// ───────── conector MCP por usuario ─────────

const mcpLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Demasiados intentos con tokens MCP inválidos. Espere 15 minutos.' }, skipSuccessfulRequests: true });

/**
 * Uso interno del servicio "mcp": cambia el token MCP de un usuario por una sesión de ese usuario.
 * Exige la clave compartida MCP_INTERNAL_KEY, así el token MCP solo no sirve para entrar a la API.
 * La sesión deja de valer si el usuario cierra sesión, lo desactivan o genera una dirección nueva para su conector.
 */
publicAuth.post('/auth/mcp-session', mcpLimiter, ah(async (req, res) => {
  if (!mcpEnabled()) throw new HttpError(503, 'El conector MCP por usuario no está habilitado (falta MCP_INTERNAL_KEY)');
  if (!internalKeyOk(req.header('x-mcp-internal-key'))) throw new HttpError(403, 'Clave interna de MCP inválida');
  const b = parse(z.object({ token: z.string().min(10).max(200) }), req.body);
  const u = await userByMcpToken(b.token);
  if (!u) throw new HttpError(401, 'Token de MCP inválido o usuario inactivo');
  await audit(req, { action: 'mcp_session', entityType: 'user', entityId: u.id }, { id: u.id, username: u.username });
  res.json({ token: signToken(u.id, u.sessionVersion, u.tokenHash), username: u.username });
}));

/**
 * Uso interno del servicio "mcp" al agregar el conector con inicio de sesión (OAuth): la persona escribe su usuario y
 * contraseña de AppHub en la página del conector y el servicio los verifica acá. Devuelve el token MCP de ese usuario,
 * que la IA usa desde entonces (generar una dirección nueva en AppHub lo corta).
 * Mismo límite de intentos que el login, por IP real de la persona (la informa el servicio "mcp") y usuario.
 */
const mcpLoginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Demasiados intentos. Espere 15 minutos.' }, skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    const fwd = internalKeyOk(req.header('x-mcp-internal-key')) ? req.header('x-mcp-client-ip') : undefined;
    const user = String(req.body?.username ?? '').toLowerCase().slice(0, 160);
    return `${ipKeyGenerator(fwd || req.ip || '')}|${user}`;
  } });

publicAuth.post('/auth/mcp-login', mcpLoginLimiter, ah(async (req, res) => {
  if (!mcpEnabled()) throw new HttpError(503, 'El conector MCP no está habilitado (falta MCP_INTERNAL_KEY)');
  if (!internalKeyOk(req.header('x-mcp-internal-key'))) throw new HttpError(403, 'Clave interna de MCP inválida');
  const b = parse(z.object({ username: z.string().min(1).max(160), password: z.string().min(1).max(200), client: z.string().max(200).optional() }), req.body);
  const u = await one(`SELECT * FROM users WHERE lower(username)=lower($1) OR lower(email)=lower($1)`, [b.username]);
  const ok = u && u.active && (await bcrypt.compare(b.password, u.password_hash));
  const who = u ? { id: u.id, username: u.username } : { id: null as any, username: b.username };
  if (!ok) {
    await audit(req, { action: 'mcp_login', entityType: 'user', result: 'failure', details: { username: b.username, client: b.client } }, who);
    throw new HttpError(401, 'Usuario o contraseña incorrectos');
  }
  if (u.must_change_password) {
    await audit(req, { action: 'mcp_login', entityType: 'user', entityId: u.id, result: 'failure', details: { reason: 'must_change_password', client: b.client } }, who);
    throw new HttpError(403, 'Antes de conectar una IA tiene que cambiar su contraseña inicial: ingrese a AppHub desde el navegador y cámbiela.');
  }
  await audit(req, { action: 'mcp_login', entityType: 'user', entityId: u.id, details: { client: b.client } }, who);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ token: await userMcpToken(u.id), username: u.username, fullName: u.full_name });
}));

// Cierra TODAS las sesiones del usuario (todos los navegadores), no sólo borra la cookie de éste:
// así un token copiado deja de servir. Es pública para que siempre se pueda limpiar la cookie.
publicAuth.post('/auth/logout', ah(async (req, res) => {
  const user = await userFromToken(req.cookies?.[AUTH_COOKIE]);
  if (user) {
    await revokeSessions(user.id);
    await audit(req, { action: 'logout', entityType: 'user', entityId: user.id }, { id: user.id, username: user.username });
  }
  clearSession(res);
  res.json({ ok: true });
}));

privateAuth.get('/auth/me', (req, res) => res.json(req.user));

/** Cuota efectiva y consumo del usuario conectado (aplicaciones, disco, memoria). */
privateAuth.get('/auth/quota', ah(async (req, res) => res.json(await quotaSummary(req.user!.id))));

/** Mi conector MCP: dirección para agregar en la IA (trabaja con mis permisos). */
privateAuth.get('/auth/mcp', ah(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(await mcpInfo(req.user!.id));
}));

privateAuth.post('/auth/mcp/regenerate', ah(async (req, res) => {
  await setMcpToken(req.user!.id);
  await audit(req, { action: 'mcp_token_regenerate', entityType: 'user', entityId: req.user!.id });
  res.setHeader('Cache-Control', 'no-store');
  res.json(await mcpInfo(req.user!.id));
}));

privateAuth.post('/auth/change-password', ah(async (req, res) => {
  const b = parse(z.object({ currentPassword: z.string(), newPassword: PASSWORD }), req.body);
  const u = await one(`SELECT password_hash FROM users WHERE id=$1`, [req.user!.id]);
  if (!(await bcrypt.compare(b.currentPassword, u.password_hash))) throw badRequest('La contraseña actual no es correcta');
  await q(`UPDATE users SET password_hash=$2, must_change_password=false, updated_at=now() WHERE id=$1`, [req.user!.id, await bcrypt.hash(b.newPassword, 12)]);
  // Cierra las sesiones de otros navegadores y renueva la de éste para no echar al usuario
  issueSession(res, req.user!.id, await revokeSessions(req.user!.id));
  await audit(req, { action: 'password_change', entityType: 'user', entityId: req.user!.id });
  res.json({ ok: true });
}));

// ───────── usuarios ─────────

privateAuth.get('/roles', ah(async (_req, res) => {
  res.json(await q(`SELECT r.id, r.code, r.name, r.description,
                           COALESCE(array_agg(p.code ORDER BY p.code) FILTER (WHERE p.code IS NOT NULL), '{}') AS permissions
                      FROM roles r LEFT JOIN role_permissions rp ON rp.role_id=r.id LEFT JOIN permissions p ON p.id=rp.permission_id
                     GROUP BY r.id ORDER BY r.id`));
}));

privateAuth.get('/permissions', requirePerm('users.manage'), ah(async (_req, res) => {
  res.json(await q(`SELECT code, description FROM permissions ORDER BY code`));
}));

privateAuth.get('/users', requirePerm('users.manage'), ah(async (_req, res) => {
  res.json(await q(`SELECT u.id, u.username, u.email, u.full_name, u.active, u.last_login_at, u.created_at, r.code AS role, r.name AS role_name,
                           u.all_apps, (u.sso_sub IS NOT NULL) AS sso_linked, COALESCE((SELECT array_agg(ua.application_id) FROM user_applications ua WHERE ua.user_id=u.id), '{}') AS application_ids,
                           u.max_apps, u.max_disk_mb, u.max_memory_mb, u.mcp_last_used_at,
                           (SELECT count(*)::int FROM applications a WHERE a.author_id=u.id) AS apps_count
                      FROM users u JOIN roles r ON r.id=u.role_id ORDER BY u.full_name`));
}));

const ROLE = z.enum(['superadmin', 'admin', 'developer', 'viewer', 'user']);
/** Aplicaciones asignadas (sólo cuentan para Desarrollador y Consulta). */
const APP_IDS = z.array(z.string().uuid()).max(1000);
/** Cuotas: sin indicar = no tocar · null = usar el valor por defecto de la plataforma · número = cuota propia. */
const QUOTA_FIELDS = {
  maxApps: z.number().int().min(0).nullable().optional(), maxDiskMb: z.number().int().min(0).nullable().optional(),
  maxMemoryMb: z.number().int().min(0).nullable().optional(),
};

/** Deja asignadas exactamente estas aplicaciones al usuario (ignora ids de apps que no existen). */
async function setUserApps(userId: string, appIds: string[], byUserId: string) {
  await q(`WITH del AS (DELETE FROM user_applications WHERE user_id=$1 AND NOT (application_id = ANY($2::uuid[])))
           INSERT INTO user_applications (user_id, application_id, created_by)
           SELECT $1, a.id, $3 FROM applications a WHERE a.id = ANY($2::uuid[]) ON CONFLICT DO NOTHING`, [userId, appIds, byUserId]);
}

privateAuth.post('/users', requirePerm('users.manage'), ah(async (req, res) => {
  const b = parse(z.object({ username: z.string().regex(/^[a-zA-Z0-9._-]{3,60}$/), email: z.string().email(), fullName: z.string().min(2).max(160),
    role: ROLE, password: PASSWORD, allApps: z.boolean().optional(), applicationIds: APP_IDS.optional(), ...QUOTA_FIELDS }), req.body);
  if (await one(`SELECT 1 FROM users WHERE lower(username)=lower($1) OR lower(email)=lower($2)`, [b.username, b.email])) throw conflict('Usuario o email existente');
  // Los usuarios nuevos arrancan sin aplicaciones, salvo que se marque "Todas" o se elijan algunas
  const u = await one(`INSERT INTO users (username, email, full_name, password_hash, role_id, must_change_password, all_apps, max_apps, max_disk_mb, max_memory_mb)
                       VALUES ($1,$2,$3,$4,(SELECT id FROM roles WHERE code=$5), true, $6, $7, $8, $9) RETURNING id, username, email, full_name`,
    [b.username, b.email, b.fullName, await bcrypt.hash(b.password, 12), b.role, b.allApps ?? false, b.maxApps ?? null, b.maxDiskMb ?? null, b.maxMemoryMb ?? null]);
  // Usuario (dueño): sólo ve lo que crea, no se le asignan aplicaciones
  if (b.applicationIds?.length && !isOwnerScoped(b.role)) await setUserApps(u.id, b.applicationIds, req.user!.id);
  await audit(req, { action: 'user_create', entityType: 'user', entityId: u.id,
    details: { username: b.username, role: b.role, allApps: b.allApps ?? false, applications: b.applicationIds?.length ?? 0,
      maxApps: b.maxApps, maxDiskMb: b.maxDiskMb, maxMemoryMb: b.maxMemoryMb } });
  // Cada usuario nuevo nace con su conector MCP: se devuelve para mostrárselo a quien lo creó
  res.setHeader('Cache-Control', 'no-store');
  res.status(201).json({ ...u, mcp: { enabled: mcpEnabled(), url: mcpUrl(await setMcpToken(u.id)), loginUrl: mcpLoginUrl(), lastUsedAt: null } });
}));

privateAuth.put('/users/:uid', requirePerm('users.manage'), ah(async (req, res) => {
  const b = parse(z.object({ email: z.string().email().optional(), fullName: z.string().min(2).max(160).optional(), role: ROLE.optional(),
    active: z.boolean().optional(), password: PASSWORD.optional(), allApps: z.boolean().optional(), applicationIds: APP_IDS.optional(), ...QUOTA_FIELDS }), req.body);
  const u = await one(`SELECT u.*, r.code AS role FROM users u JOIN roles r ON r.id=u.role_id WHERE u.id=$1`, [req.params.uid]);
  if (!u) throw notFound('Usuario no encontrado');
  if (u.id === req.user!.id && (b.active === false || (b.role && b.role !== u.role))) throw badRequest('No puede desactivarse ni cambiarse el rol a sí mismo');
  if (u.role === 'superadmin' && (b.active === false || (b.role && b.role !== 'superadmin'))) {
    const n = await one(`SELECT count(*)::int AS n FROM users u JOIN roles r ON r.id=u.role_id WHERE r.code='superadmin' AND u.active`);
    if (n.n <= 1) throw badRequest('Debe existir al menos un Super Administrador activo');
  }
  // Si cambia el email se borra el vínculo con Microsoft: el próximo ingreso lo vincula con el email nuevo
  await q(`UPDATE users SET sso_sub = CASE WHEN $2::text IS NOT NULL AND lower($2::text) <> lower(email) THEN NULL ELSE sso_sub END,
             email=COALESCE($2::text,email), full_name=COALESCE($3,full_name), role_id=COALESCE((SELECT id FROM roles WHERE code=$4), role_id),
             active=COALESCE($5,active), password_hash=COALESCE($6,password_hash), must_change_password = must_change_password OR $7,
             all_apps=COALESCE($8,all_apps), updated_at=now() WHERE id=$1`,
    [u.id, b.email ?? null, b.fullName ?? null, b.role ?? null, b.active ?? null, b.password ? await bcrypt.hash(b.password, 12) : null, !!b.password,
     b.allApps ?? null]);
  const quotaSets: string[] = []; const quotaVals: unknown[] = [u.id];
  for (const [k, col] of [['maxApps', 'max_apps'], ['maxDiskMb', 'max_disk_mb'], ['maxMemoryMb', 'max_memory_mb']] as const) {
    if (b[k] !== undefined) { quotaVals.push(b[k]); quotaSets.push(`${col}=$${quotaVals.length}`); }
  }
  if (quotaSets.length) await q(`UPDATE users SET ${quotaSets.join(', ')}, updated_at=now() WHERE id=$1`, quotaVals);
  let appsChanged = false;
  if (b.applicationIds && !isOwnerScoped(b.role ?? u.role)) {
    const before = (await q(`SELECT application_id FROM user_applications WHERE user_id=$1`, [u.id])).map((x) => x.application_id).sort().join();
    await setUserApps(u.id, b.applicationIds, req.user!.id);
    const after = (await q(`SELECT application_id FROM user_applications WHERE user_id=$1`, [u.id])).map((x) => x.application_id).sort().join();
    appsChanged = before !== after;
  }
  // Si cambiaron sus accesos, se cortan su terminal y logs abiertos (al reconectar se revisa el acceso nuevo)
  const accessChanged = (b.role && b.role !== u.role) || (b.allApps !== undefined && b.allApps !== u.all_apps) || appsChanged;
  if (accessChanged && u.id !== req.user!.id) closeUserSockets(u.id, 'Cambiaron sus accesos');
  // Contraseña reseteada o usuario desactivado: se cierran sus sesiones abiertas
  if (b.password || b.active === false) {
    const sv = await revokeSessions(u.id);
    if (u.id === req.user!.id) issueSession(res, u.id, sv); // un admin que resetea su propia contraseña sigue conectado
  }
  await audit(req, { action: 'user_update', entityType: 'user', entityId: u.id, details: { ...b, password: b.password ? '(reset)' : undefined, applicationIds: undefined,
    applications: b.applicationIds?.length } });
  res.json({ ok: true });
}));

/** Conector MCP de un usuario (para entregárselo o configurarlo por él). Queda en la auditoría quién lo vio. */
privateAuth.get('/users/:uid/mcp', requirePerm('users.manage'), ah(async (req, res) => {
  const u = await one(`SELECT id, username FROM users WHERE id::text=$1`, [req.params.uid]);
  if (!u) throw notFound('Usuario no encontrado');
  await audit(req, { action: 'mcp_token_view', entityType: 'user', entityId: u.id, details: { username: u.username } });
  res.setHeader('Cache-Control', 'no-store');
  res.json(await mcpInfo(u.id));
}));

privateAuth.post('/users/:uid/mcp/regenerate', requirePerm('users.manage'), ah(async (req, res) => {
  const u = await one(`SELECT id, username FROM users WHERE id::text=$1`, [req.params.uid]);
  if (!u) throw notFound('Usuario no encontrado');
  await setMcpToken(u.id);
  await audit(req, { action: 'mcp_token_regenerate', entityType: 'user', entityId: u.id, details: { username: u.username } });
  res.setHeader('Cache-Control', 'no-store');
  res.json(await mcpInfo(u.id));
}));

privateAuth.delete('/users/:uid', requirePerm('users.manage'), ah(async (req, res) => {
  if (req.params.uid === req.user!.id) throw badRequest('No puede eliminarse a sí mismo');
  const u = await one(`SELECT username FROM users WHERE id=$1`, [req.params.uid]);
  if (!u) throw notFound('Usuario no encontrado');
  await q(`UPDATE users SET active=false, updated_at=now() WHERE id=$1`, [req.params.uid]);
  await revokeSessions(req.params.uid);
  await audit(req, { action: 'user_disable', entityType: 'user', entityId: req.params.uid, details: { username: u.username } });
  res.json({ ok: true });
}));

export { authenticate };
