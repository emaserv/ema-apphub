import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { microsoftIdentity, ssoEnabled, ssoSettings } from '../src/services/sso';

describe('identidad de Microsoft en el userinfo de Logto', () => {
  test('toma el oid de identities.azuread.userId y el UPN como email (en minúsculas)', () => {
    const claims = {
      sub: 'logto-1', email: 'otro@ejemplo.com',
      identities: { azuread: { userId: 'oid-123', details: { email: 'mail@emaservicios.com.ar', rawData: { userPrincipalName: ' JPerez@EMAservicios.com.ar ' } } } },
    };
    assert.deepEqual(microsoftIdentity(claims), { oid: 'oid-123', email: 'jperez@emaservicios.com.ar' });
  });

  test('sin UPN usa el email del detalle, después el mail y por último el email de Logto', () => {
    assert.equal(microsoftIdentity({ identities: { azuread: { userId: 'x', details: { email: 'a@e.com' } } } }).email, 'a@e.com');
    assert.equal(microsoftIdentity({ identities: { azuread: { userId: 'x', details: { rawData: { mail: 'b@e.com' } } } } }).email, 'b@e.com');
    assert.equal(microsoftIdentity({ email: 'c@e.com', identities: { azuread: { userId: 'x' } } }).email, 'c@e.com');
  });

  test('si entró a Logto sin cuenta de Microsoft no hay oid', () => {
    assert.equal(microsoftIdentity({ sub: 'logto-1', email: 'a@e.com' }).oid, null);
    assert.equal(microsoftIdentity({ identities: { google: { userId: 'g-1' } } }).oid, null);
  });

  test('respeta otro conector configurado (OIDC_IDP_TARGET)', () => {
    assert.equal(microsoftIdentity({ identities: { entra2: { userId: 'z' } } }, 'entra2').oid, 'z');
  });
});

describe('configuración del ingreso con Microsoft', () => {
  test('queda habilitado sólo con discovery, client id, secret y redirect uri', () => {
    const full = { ...ssoSettings(), discoveryUrl: 'https://l/oidc/.well-known/openid-configuration', clientId: 'id', clientSecret: 's', redirectUri: 'https://a/api/sso/callback' };
    assert.equal(ssoEnabled(full), true);
    for (const k of ['discoveryUrl', 'clientId', 'clientSecret', 'redirectUri'] as const) assert.equal(ssoEnabled({ ...full, [k]: '' }), false, k);
  });

  test('por defecto va directo a Microsoft y sólo vincula emails de emaservicios.com.ar', () => {
    const before = { ...process.env };
    try {
      delete process.env.OIDC_DIRECT_SIGN_IN; delete process.env.OIDC_IDP_TARGET; process.env.OIDC_EMAIL_DOMAIN = '@EMAservicios.com.ar';
      const s = ssoSettings();
      assert.equal(s.directSignIn, 'social:azuread');
      assert.equal(s.idpTarget, 'azuread');
      assert.equal(s.emailDomain, 'emaservicios.com.ar');
    } finally {
      process.env = before;
    }
  });
});
