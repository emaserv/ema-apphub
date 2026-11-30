import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resolveQuota } from '../src/services/quotas';
import { config } from '../src/config';
import { internalKeyOk, MCP_TOKEN_RE, mcpEnabled, mcpUrl } from '../src/services/mcp';

const NONE = { maxApps: null, maxDiskMb: null, maxMemoryMb: null };

describe('cuota efectiva de un usuario', () => {
  const defaults = { maxApps: 3, maxDiskMb: 500, maxMemoryMb: 1024 };

  test('sin cuota propia usa la de la plataforma', () => {
    assert.deepEqual(resolveQuota(NONE, 'developer', defaults), defaults);
    assert.deepEqual(resolveQuota(NONE, 'user', defaults), defaults);
  });

  test('la cuota propia pisa a la de la plataforma, campo por campo', () => {
    assert.deepEqual(resolveQuota({ maxApps: 10, maxDiskMb: null, maxMemoryMb: 0 }, 'user', defaults), { maxApps: 10, maxDiskMb: 500, maxMemoryMb: 0 });
  });

  test('Superadmin y Admin no tienen cuota, salvo una propia', () => {
    assert.deepEqual(resolveQuota(NONE, 'admin', defaults), NONE);
    assert.deepEqual(resolveQuota(NONE, 'superadmin', defaults), NONE);
    assert.deepEqual(resolveQuota({ ...NONE, maxApps: 2 }, 'admin', defaults), { ...NONE, maxApps: 2 });
  });

  test('sin valores por defecto no hay límite', () => {
    assert.deepEqual(resolveQuota(NONE, 'developer', NONE), NONE);
  });
});

describe('conector MCP', () => {
  const saved = { key: config.mcpInternalKey, url: config.mcpPublicUrl, base: config.appsPathBaseUrl };
  const restore = () => { config.mcpInternalKey = saved.key; config.mcpPublicUrl = saved.url; config.appsPathBaseUrl = saved.base; };

  test('sin MCP_INTERNAL_KEY (o con una corta) está deshabilitado y ninguna clave vale', () => {
    try {
      config.mcpInternalKey = '';
      assert.equal(mcpEnabled(), false);
      assert.equal(internalKeyOk(''), false);
      config.mcpInternalKey = 'corta';
      assert.equal(mcpEnabled(), false);
      assert.equal(internalKeyOk('corta'), false);
    } finally { restore(); }
  });

  test('sólo vale la clave exacta', () => {
    try {
      config.mcpInternalKey = 'k'.repeat(32);
      assert.equal(mcpEnabled(), true);
      assert.equal(internalKeyOk('k'.repeat(32)), true);
      assert.equal(internalKeyOk('k'.repeat(31)), false);
      assert.equal(internalKeyOk(undefined), false);
    } finally { restore(); }
  });

  test('la dirección usa MCP_PUBLIC_URL y, si falta, la de APPS_PATH_BASE_URL', () => {
    try {
      config.appsPathBaseUrl = 'https://apphub.ema.com.ar';
      config.mcpPublicUrl = '';
      assert.equal(mcpUrl('u_abc'), 'https://apphub.ema.com.ar/mcp/u_abc');
      config.mcpPublicUrl = 'https://ia.ema.com.ar';
      assert.equal(mcpUrl('u_abc'), 'https://ia.ema.com.ar/mcp/u_abc');
    } finally { restore(); }
  });

  test('formato del token', () => {
    assert.ok(MCP_TOKEN_RE.test(`u_${'a1'.repeat(24)}`));
    for (const bad of ['', 'u_', `u_${'a'.repeat(47)}`, `x_${'a'.repeat(48)}`, `u_${'G'.repeat(48)}`, `u_${'a'.repeat(48)}/x`]) assert.ok(!MCP_TOKEN_RE.test(bad), bad);
  });
});
