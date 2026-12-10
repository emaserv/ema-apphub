-- Conector MCP por usuario: cada usuario tiene su propia dirección https://<apphub>/mcp/<token>,
-- con la que una IA sube y despliega aplicaciones con los permisos de ese usuario.
-- El token se guarda cifrado con MASTER_KEY (para poder mostrar la dirección) y con hash (para buscarlo al autenticar).
ALTER TABLE users ADD COLUMN mcp_token_hash   VARCHAR(64) UNIQUE;
ALTER TABLE users ADD COLUMN mcp_token_enc    TEXT;
ALTER TABLE users ADD COLUMN mcp_last_used_at TIMESTAMPTZ;
