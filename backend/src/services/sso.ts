/**
 * Ingreso con Microsoft a través de Logto (OpenID Connect), para entrar desde la tarjeta de EMA App Suite.
 *
 * AppHub habla OIDC sólo con Logto. Logto tiene el conector "azuread" (Microsoft Entra ID de EMA) y,
 * con direct_sign_in=social:azuread, manda directo a Microsoft si todavía no hay sesión. La cuenta de
 * Microsoft llega en el claim "identities" del userinfo (scope identities).
 *
 * Convive con el usuario y contraseña. Es sólo para personas que YA tienen usuario en AppHub: el primer
 * ingreso vincula al usuario cuyo email es el de su cuenta de Microsoft y guarda su "oid" en users.sso_sub;
 * los siguientes ingresos lo buscan por ese oid. Nunca se crean usuarios desde acá.
 *
 * Las variables se leen en cada uso (no al arrancar), así los tests pueden apuntar a un Logto de prueba.
 */
import fs from 'fs';
import path from 'path';
import * as oidc from 'openid-client';
import { Agent, fetch as undiciFetch } from 'undici';
import { one, q } from '../db/pool';

export interface SsoSettings {
  discoveryUrl: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** PEM de la CA que firma el certificado de Logto ("EMA Sandbox CA"). */
  caBundle: string;
  /** Vacío = mostrar la pantalla de Logto en vez de ir directo a Microsoft. */
  directSignIn: string;
  idpTarget: string;
  /** Sólo se vincula por email si es de este dominio (vacío = cualquiera). */
  emailDomain: string;
}

const env = (name: string, fallback = '') => (process.env[name] ?? fallback).trim();

export function ssoSettings(): SsoSettings {
  return {
    discoveryUrl: env('OIDC_DISCOVERY_URL'),
    clientId: env('OIDC_CLIENT_ID'),
    clientSecret: env('OIDC_CLIENT_SECRET'),
    redirectUri: env('OIDC_REDIRECT_URI'),
    caBundle: env('OIDC_CA_BUNDLE'),
    directSignIn: env('OIDC_DIRECT_SIGN_IN', 'social:azuread'),
    idpTarget: env('OIDC_IDP_TARGET', 'azuread'),
    emailDomain: env('OIDC_EMAIL_DOMAIN', 'emaservicios.com.ar').replace(/^@/, '').toLowerCase(),
  };
}

export function ssoEnabled(s = ssoSettings()): boolean {
  return !!(s.discoveryUrl && s.clientId && s.clientSecret && s.redirectUri);
}

export const SSO_SCOPE = 'openid email profile identities';

let cached: { key: string; config: oidc.Configuration } | null = null;

/** Configuración del cliente OIDC (descubre los endpoints de Logto la primera vez y la guarda). */
export async function ssoClient(s = ssoSettings()): Promise<oidc.Configuration> {
  const key = [s.discoveryUrl, s.clientId, s.clientSecret, s.caBundle].join('\n');
  if (cached?.key === key) return cached.config;

  const options: oidc.DiscoveryRequestOptions = {};
  if (s.caBundle) {
    // Sólo las llamadas a Logto confían en la CA interna; el resto de AppHub sigue con las CAs normales
    const file = path.isAbsolute(s.caBundle) ? s.caBundle : path.resolve(process.cwd(), s.caBundle);
    const dispatcher = new Agent({ connect: { ca: fs.readFileSync(file, 'utf8') } });
    options[oidc.customFetch] = ((url: string, init: any) => undiciFetch(url, { ...init, dispatcher })) as any;
  }
  // http:// sólo se permite si se configuró así a propósito (Logto de prueba en los tests)
  if (s.discoveryUrl.startsWith('http://')) options.execute = [oidc.allowInsecureRequests];

  const config = await oidc.discovery(new URL(s.discoveryUrl), s.clientId, s.clientSecret, undefined, options);
  cached = { key, config };
  return config;
}

/** Olvida la configuración descubierta (si Logto cambió o falló, se vuelve a pedir). */
export function resetSsoClient() {
  cached = null;
}

/** (oid, email) de la cuenta de Microsoft que trae el userinfo de Logto. */
export function microsoftIdentity(claims: Record<string, any>, target = 'azuread'): { oid: string | null; email: string } {
  const ident = claims?.identities?.[target] ?? {};
  const details = ident.details ?? {};
  const raw = details.rawData ?? {};
  // UPN primero (el "usuario@emaservicios.com.ar" de Microsoft); después el mail
  const email = String(raw.userPrincipalName || details.email || raw.mail || claims?.email || '').trim().toLowerCase();
  const oid = ident.userId ? String(ident.userId) : null;
  return { oid, email };
}

export interface SsoUser { id: string; username: string; session_version: number }

/**
 * Devuelve el usuario activo de AppHub de esa cuenta de Microsoft, o null si no tiene alta.
 * 1) ya vinculado (por oid); 2) primer ingreso: exactamente un usuario con ese email y sin otra cuenta vinculada.
 */
export async function findOrLinkUser(oid: string, email: string, emailDomain: string): Promise<SsoUser | null> {
  const linked = await one(`SELECT id, username, active, session_version FROM users WHERE sso_sub=$1`, [oid]);
  if (linked) return linked.active ? linked : null;

  if (!email || (emailDomain && !email.endsWith(`@${emailDomain}`))) return null;
  const candidates = await q(`SELECT id, username, active, session_version, sso_sub FROM users WHERE lower(trim(email))=$1`, [email]);
  if (candidates.length !== 1) return null;
  const u = candidates[0];
  // Inactivo, o ya vinculado a OTRA cuenta de Microsoft (un admin lo desvincula cambiándole el email)
  if (!u.active || u.sso_sub) return null;

  const r = await one(`UPDATE users SET sso_sub=$2, updated_at=now() WHERE id=$1 AND sso_sub IS NULL RETURNING id`, [u.id, oid]);
  return r ? { id: u.id, username: u.username, session_version: u.session_version } : null;
}
