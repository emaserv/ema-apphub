/**
 * Rutas públicas del ingreso con Microsoft (ver services/sso.ts):
 *   GET /api/sso/status    → { enabled } (la pantalla de login muestra el botón sólo si está configurado)
 *   GET /api/sso/login     → redirige a Logto. Es la URL que va en la tarjeta de EMA App Suite.
 *   GET /api/sso/callback  → Logto vuelve acá; crea la sesión normal de AppHub y redirige a /
 * Errores → /login?sso_error=fallo | sin_alta | no_configurado
 */
import { Request, Response, Router } from 'express';
import jwt from 'jsonwebtoken';
import * as oidc from 'openid-client';
import { config } from '../config';
import { q } from '../db/pool';
import { ah } from '../lib/http';
import { issueSession } from '../middleware/auth';
import { audit } from '../services/audit';
import { findOrLinkUser, microsoftIdentity, resetSsoClient, SSO_SCOPE, ssoClient, ssoEnabled, ssoSettings } from '../services/sso';

const router = Router();

/** Cookie con el state y el verificador PKCE del ida y vuelta a Logto (10 minutos, firmada). */
export const SSO_COOKIE = 'ema_sso';
const SSO_COOKIE_PATH = '/api/sso';
const SSO_COOKIE_MAX_AGE = 10 * 60 * 1000;
const SSO_AUDIENCE = 'ema-apphub-sso';

const backToLogin = (res: Response, reason: 'fallo' | 'sin_alta' | 'no_configurado') => res.redirect(`/login?sso_error=${reason}`);

router.get('/sso/status', (_req, res) => res.json({ enabled: ssoEnabled() }));

router.get('/sso/login', ah(async (_req, res) => {
  const s = ssoSettings();
  if (!ssoEnabled(s)) return backToLogin(res, 'no_configurado');
  let client: oidc.Configuration;
  try {
    client = await ssoClient(s);
  } catch (e) {
    console.error('[sso] no se pudo leer la configuración de Logto:', (e as Error).message);
    return backToLogin(res, 'fallo');
  }
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const params: Record<string, string> = {
    redirect_uri: s.redirectUri,
    scope: SSO_SCOPE,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    state,
  };
  if (s.directSignIn) params.direct_sign_in = s.directSignIn;

  // SameSite=Lax (no Strict): la vuelta desde Logto es una navegación desde otro sitio y tiene que traer esta cookie
  res.cookie(SSO_COOKIE, jwt.sign({ v: verifier, s: state }, config.jwtSecret, { expiresIn: '10m', audience: SSO_AUDIENCE }),
    { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, maxAge: SSO_COOKIE_MAX_AGE, path: SSO_COOKIE_PATH });
  res.redirect(oidc.buildAuthorizationUrl(client, params).href);
}));

router.get('/sso/callback', ah(async (req: Request, res) => {
  const s = ssoSettings();
  res.clearCookie(SSO_COOKIE, { path: SSO_COOKIE_PATH });
  if (!ssoEnabled(s)) return backToLogin(res, 'no_configurado');

  let oid: string | null;
  let email: string;
  try {
    const saved = jwt.verify(req.cookies?.[SSO_COOKIE] ?? '', config.jwtSecret, { audience: SSO_AUDIENCE }) as { v: string; s: string };
    const client = await ssoClient(s);
    // La URL pública del callback con los parámetros que mandó Logto (detrás de los proxies req.url no sirve)
    const current = new URL(s.redirectUri);
    current.search = new URL(req.originalUrl, 'http://x').search;
    // Valida state, PKCE y el id_token (emisor, audiencia, vencimiento). Si canceló en Microsoft también cae al catch.
    const tokens = await oidc.authorizationCodeGrant(client, current, { pkceCodeVerifier: saved.v, expectedState: saved.s });
    // "identities" no viene en el id_token: se pide al userinfo
    const claims = await oidc.fetchUserInfo(client, tokens.access_token, tokens.claims()!.sub);
    ({ oid, email } = microsoftIdentity(claims, s.idpTarget));
  } catch (e) {
    console.error('[sso] falló el ingreso con Microsoft:', (e as Error).message);
    resetSsoClient();
    return backToLogin(res, 'fallo');
  }

  // Entró a Logto sin cuenta de Microsoft (p. ej. con usuario y contraseña de Logto)
  const user = oid ? await findOrLinkUser(oid, email, s.emailDomain) : null;
  if (!user) {
    await audit(req, { action: 'login', entityType: 'user', result: 'failure', details: { method: 'microsoft', email, reason: 'sin_alta' } },
      { id: null as any, username: email || 'microsoft' });
    return backToLogin(res, 'sin_alta');
  }
  await q(`UPDATE users SET last_login_at=now() WHERE id=$1`, [user.id]);
  issueSession(res, user.id, user.session_version);
  await audit(req, { action: 'login', entityType: 'user', entityId: user.id, details: { method: 'microsoft' } }, { id: user.id, username: user.username });
  res.redirect('/');
}));

export default router;
