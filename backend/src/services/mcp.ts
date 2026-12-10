import crypto from 'crypto';
import { config } from '../config';
import { one, q } from '../db/pool';
import { decrypt, encrypt } from '../lib/crypto';

/**
 * Conector MCP por usuario.
 * Cada usuario tiene un token propio; la dirección de su conector es <apphub>/mcp/<token> y el servidor MCP
 * (servicio "mcp" de docker-compose) trabaja con la identidad de ese usuario: sus permisos, las aplicaciones
 * que puede ver y sus cuotas. El token no sirve para entrar a la API: sólo el servicio "mcp", que conoce
 * MCP_INTERNAL_KEY, puede cambiarlo por una sesión (POST /auth/mcp-session).
 */
export const MCP_TOKEN_RE = /^u_[0-9a-f]{48}$/;
const hashToken = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

/** El conector funciona sólo si backend y servicio "mcp" comparten MCP_INTERNAL_KEY (mínimo 24 caracteres). */
export const mcpEnabled = () => config.mcpInternalKey.length >= 24;

export function internalKeyOk(given: string | undefined): boolean {
  if (!mcpEnabled() || !given) return false;
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(config.mcpInternalKey).digest();
  return crypto.timingSafeEqual(a, b);
}

export const mcpBase = () => config.mcpPublicUrl || config.appsPathBaseUrl;
export const mcpUrl = (token: string) => `${mcpBase()}/mcp/${token}`;
/** Dirección general del conector: la IA pide usuario y contraseña de AppHub al agregarlo (OAuth). */
export const mcpLoginUrl = () => `${mcpBase()}/mcp`;

/** Genera (o reemplaza) el token del usuario. El anterior deja de funcionar de inmediato. */
export async function setMcpToken(userId: string): Promise<string> {
  const token = `u_${crypto.randomBytes(24).toString('hex')}`;
  await q(`UPDATE users SET mcp_token_hash=$2, mcp_token_enc=$3, updated_at=now() WHERE id=$1`, [userId, hashToken(token), encrypt(token)]);
  return token;
}

export async function userMcpToken(userId: string): Promise<string> {
  const u = await one(`SELECT mcp_token_enc FROM users WHERE id=$1`, [userId]);
  if (u?.mcp_token_enc) {
    try { return decrypt(u.mcp_token_enc); } catch { /* no se puede leer (MASTER_KEY nueva): se genera otro */ }
  }
  return setMcpToken(userId);
}

export interface McpInfo { enabled: boolean; url: string; loginUrl: string; lastUsedAt: string | null }

export async function mcpInfo(userId: string): Promise<McpInfo> {
  const token = await userMcpToken(userId);
  const u = await one(`SELECT mcp_last_used_at FROM users WHERE id=$1`, [userId]);
  return { enabled: mcpEnabled(), url: mcpUrl(token), loginUrl: mcpLoginUrl(), lastUsedAt: u?.mcp_last_used_at ?? null };
}

/** Al iniciar: los usuarios que ya existían reciben su conector (los nuevos lo reciben al crearse). */
export async function ensureAllMcpTokens(): Promise<number> {
  const rows = await q<{ id: string }>(`SELECT id FROM users WHERE mcp_token_hash IS NULL`);
  for (const r of rows) await setMcpToken(r.id);
  return rows.length;
}

/** Usuario activo dueño del token (y registra el uso); null si el token no existe o el usuario está desactivado. */
export async function userByMcpToken(token: string): Promise<{ id: string; username: string; sessionVersion: number; tokenHash: string } | null> {
  if (!MCP_TOKEN_RE.test(token)) return null;
  const tokenHash = hashToken(token);
  const u = await one(`SELECT id, username, active, session_version FROM users WHERE mcp_token_hash=$1`, [tokenHash]);
  if (!u || !u.active) return null;
  await q(`UPDATE users SET mcp_last_used_at=now() WHERE id=$1`, [u.id]);
  return { id: u.id, username: u.username, sessionVersion: u.session_version, tokenHash };
}
