-- Ingreso con Microsoft a través de Logto (EMA App Suite).
-- sso_sub = "oid" de la cuenta de Microsoft del usuario. Se guarda en su primer ingreso por Microsoft
-- (se lo vincula por email) y los siguientes ingresos lo buscan por acá. Vacío = nunca entró por Microsoft.
ALTER TABLE users ADD COLUMN IF NOT EXISTS sso_sub VARCHAR(100);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_sso_sub ON users(sso_sub) WHERE sso_sub IS NOT NULL;
