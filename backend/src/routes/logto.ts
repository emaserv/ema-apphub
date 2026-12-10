import crypto from 'crypto';
import { Request, Response, Router } from 'express';
import { config } from '../config';
import { one, q } from '../db/pool';
import { ah } from '../lib/http';
import { issueSession } from '../middleware/auth';
import { audit } from '../services/audit';

/**
 * Inicio de sesión con Logto (Pulpo Auth) por OpenID Connect: código de autorización + PKCE.
 * El usuario de Logto entra como el usuario de la plataforma que tenga el MISMO email (activo).
 * No crea usuarios: los permisos siguen administrándose en "Usuarios".
 * Se habilita definiendo LOGTO_ENDPOINT, LOGTO_APP_ID y LOGTO_APP_SECRET.
 */
export const logtoAuth = Router();

const FLOW_COOKIE = 'ema_logto_flow';
const enabled = () => !!(config.logto.endpoint && config.logto.appId && config.logto.appSecret);

/** Dirección pública desde la que entró el usuario (sirve para varios dominios: duckdns, pulpocode, …). */
function baseUrl(req: Request): string {
  if (config.logto.redirectBase) return config.logto.redirectBase;
  return `${req.protocol}://${req.get('host')}`;
}
const callbackUrl = (req: Request) => `${baseUrl(req)}/api/auth/logto/callback`;
const b64url = (b: Buffer) => b.toString('base64url');

function fail(res: Response, code: string) {
  res.clearCookie(FLOW_COOKIE, { path: '/api/auth/logto' });
  res.redirect(`/login?logto_error=${encodeURIComponent(code)}`);
}

/** Para que el login muestre (o no) el botón "Ingresar con Pulpo Auth". */
logtoAuth.get('/auth/logto/config', (_req, res) => res.json({ enabled: enabled(), label: config.logto.buttonLabel }));

logtoAuth.get('/auth/logto/start', (req, res) => {
  if (!enabled()) return fail(res, 'disabled');
  const state = b64url(crypto.randomBytes(24));
  const nonce = b64url(crypto.randomBytes(24));
  const verifier = b64url(crypto.randomBytes(48));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const redirectUri = callbackUrl(req);
  // Firmada con JWT_SECRET para que no se pueda adulterar; lax para que vuelva en la redirección desde Logto
  const payload = b64url(Buffer.from(JSON.stringify({ state, nonce, verifier, redirectUri, t: Date.now() })));
  const sig = b64url(crypto.createHmac('sha256', config.jwtSecret).update(payload).digest());
  res.cookie(FLOW_COOKIE, `${payload}.${sig}`, { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, maxAge: 10 * 60 * 1000, path: '/api/auth/logto' });
  const u = new URL(`${config.logto.endpoint}/oidc/auth`);
  u.search = new URLSearchParams({
    client_id: config.logto.appId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid profile email',
    state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
  }).toString();
  res.redirect(u.toString());
});

function readFlow(raw: unknown): { state: string; nonce: string; verifier: string; redirectUri: string; t: number } | null {
  if (typeof raw !== 'string' || !raw.includes('.')) return null;
  const [payload, sig] = raw.split('.');
  const good = b64url(crypto.createHmac('sha256', config.jwtSecret).update(payload).digest());
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try {
    const f = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return Date.now() - f.t < 10 * 60 * 1000 ? f : null;
  } catch { return null; }
}

logtoAuth.get('/auth/logto/callback', ah(async (req, res) => {
  if (!enabled()) return fail(res, 'disabled');
  if (req.query.error) return fail(res, 'denied');
  const flow = readFlow(req.cookies?.[FLOW_COOKIE]);
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  if (!flow || !code || req.query.state !== flow.state) return fail(res, 'state');

  // Canje del código directo contra Logto (canal de servidor a servidor por HTTPS)
  const tokenRes = await fetch(`${config.logto.endpoint}/oidc/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(config.logto.appId)}:${encodeURIComponent(config.logto.appSecret)}`).toString('base64'),
    },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: flow.redirectUri, code_verifier: flow.verifier }),
  }).catch(() => null);
  if (!tokenRes?.ok) {
    console.error('[logto] canje de código falló', tokenRes?.status, await tokenRes?.text().catch(() => ''));
    return fail(res, 'token');
  }
  const tok: any = await tokenRes.json();
  let claims: any;
  try { claims = JSON.parse(Buffer.from(String(tok.id_token).split('.')[1], 'base64url').toString()); } catch { return fail(res, 'token'); }
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== `${config.logto.endpoint}/oidc` || !aud.includes(config.logto.appId) || claims.nonce !== flow.nonce
    || !(claims.exp * 1000 > Date.now())) {
    console.error('[logto] id_token inválido', { iss: claims.iss, aud: claims.aud });
    return fail(res, 'token');
  }
  // Si el email no vino en el id_token, se pide a /oidc/me
  let email: string | undefined = claims.email; let verified: boolean | undefined = claims.email_verified;
  if (!email && tok.access_token) {
    const me: any = await fetch(`${config.logto.endpoint}/oidc/me`, { headers: { Authorization: `Bearer ${tok.access_token}` } })
      .then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
    email = me.email; verified = me.email_verified;
  }
  if (!email) return fail(res, 'no_email');
  if (verified === false && !config.logto.allowUnverified) return fail(res, 'unverified');

  const u = await one(`SELECT * FROM users WHERE lower(email)=lower($1)`, [email]);
  if (!u || !u.active) {
    await audit(req, { action: 'login', entityType: 'user', result: 'failure', details: { via: 'logto', email } }, { id: null as any, username: email });
    return fail(res, 'no_user');
  }
  res.clearCookie(FLOW_COOKIE, { path: '/api/auth/logto' });
  await q(`UPDATE users SET last_login_at=now() WHERE id=$1`, [u.id]);
  issueSession(res, u.id, u.session_version);
  await audit(req, { action: 'login', entityType: 'user', entityId: u.id, details: { via: 'logto', sub: claims.sub } }, { id: u.id, username: u.username });
  res.redirect('/');
}));
