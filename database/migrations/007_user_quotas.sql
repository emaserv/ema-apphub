-- Cuotas por usuario (se aplican sobre las aplicaciones que creó: applications.author_id).
-- NULL = usar el valor por defecto de la plataforma (Configuración → Cuotas por defecto) o, si no hay, sin límite.
ALTER TABLE users ADD COLUMN max_apps      INT CHECK (max_apps IS NULL OR max_apps >= 0);
ALTER TABLE users ADD COLUMN max_disk_mb   INT CHECK (max_disk_mb IS NULL OR max_disk_mb >= 0);
ALTER TABLE users ADD COLUMN max_memory_mb INT CHECK (max_memory_mb IS NULL OR max_memory_mb >= 0);

-- Cuotas por defecto: valen para todos menos Superadmin y Admin, salvo que el usuario tenga una propia. NULL = sin límite.
INSERT INTO settings (key, value) VALUES ('quotas.defaults', '{"maxApps": null, "maxDiskMb": null, "maxMemoryMb": null}'::jsonb)
ON CONFLICT (key) DO NOTHING;
