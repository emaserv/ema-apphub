import { useState } from 'react';
import { Pencil, Plug, Plus, ShieldCheck } from 'lucide-react';
import { api, fmtDate } from '../api/client';
import DataTable from '../components/DataTable';
import { McpInfo, McpModal } from '../components/McpConnector';
import { Field, Modal, Spinner, Switch, useAction, useData } from '../components/ui';

/** Roles limitados a sus aplicaciones asignadas (Superadmin y Admin ven todas). */
const RESTRICTED = ['developer', 'viewer'];
/** Roles que ven sólo las aplicaciones que crearon ellos mismos. */
const OWNER = ['user'];

function appsLabel(u: any) {
  if (OWNER.includes(u.role)) return 'Sólo las propias';
  if (!RESTRICTED.includes(u.role) || u.all_apps) return 'Todas';
  const n = u.application_ids?.length ?? 0;
  return n === 0 ? 'Ninguna' : n === 1 ? '1 aplicación' : `${n} aplicaciones`;
}

const fmtMb = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 ? 1 : 0)} GB` : `${mb} MB`);
/** Cuota propia del usuario; "por defecto" = usa los valores por defecto de la plataforma (Configuración). */
function quotaLabel(u: any) {
  if (u.max_apps == null && u.max_disk_mb == null && u.max_memory_mb == null) return 'por defecto';
  const v = (n: number | null, f: (x: number) => string) => (n == null ? 'def.' : f(n));
  return `${v(u.max_apps, String)} · ${v(u.max_disk_mb, fmtMb)} · ${v(u.max_memory_mb, fmtMb)}`;
}

export default function UsersPage() {
  const { data, reload } = useData<any[]>(() => api('/users'), []);
  const { data: roles } = useData<any[]>(() => api('/roles'), []);
  const [edit, setEdit] = useState<any>(null);
  const [mcp, setMcp] = useState<{ user: any; initial?: McpInfo; created?: boolean } | null>(null);
  return (
    <>
      <div className="page-head"><div><span className="eyebrow">Seguridad</span><h1>Usuarios y permisos</h1><p>Control de acceso basado en roles (RBAC).</p></div>
        <button className="btn primary" onClick={() => setEdit({})}><Plus size={15} />Nuevo usuario</button></div>
      {!data ? <Spinner /> : (
        <div style={{ marginBottom: 20 }}><DataTable rows={data} rowKey={(u) => u.id} searchPlaceholder="Buscar nombre, usuario, email…" initialSort={{ key: 'name', dir: 'asc' }}
          columns={[
            { key: 'name', label: 'Nombre', value: (u) => u.full_name, render: (u) => <b>{u.full_name}</b> },
            { key: 'username', label: 'Usuario', value: (u) => u.username, render: (u) => <span className="mono">{u.username}</span> },
            { key: 'email', label: 'Email', value: (u) => u.email, render: (u) => <>{u.email}{u.sso_linked && <span className="muted small" title="Ya entró con su cuenta de Microsoft. Cambiarle el email borra el vínculo."> · Microsoft</span>}</> },
            { key: 'role', label: 'Rol', value: (u) => u.role_name, filter: 'select', render: (u) => <span className="badge sky">{u.role_name}</span> },
            { key: 'apps', label: 'Aplicaciones', value: (u) => appsLabel(u), filter: 'select', render: (u) => <span className="small">{appsLabel(u)}</span> },
            { key: 'created', label: 'Creadas', title: 'Aplicaciones que creó el usuario (cuentan para su cuota)', value: (u) => Number(u.apps_count ?? 0), numeric: true, filter: false },
            { key: 'quota', label: 'Cuota (apps · disco · RAM)', value: (u) => quotaLabel(u), filter: 'select', render: (u) => <span className="small mono">{quotaLabel(u)}</span> },
            { key: 'login', label: 'Último acceso', value: (u) => u.last_login_at ?? '', filter: false, render: (u) => <span className="small">{fmtDate(u.last_login_at)}</span> },
            { key: 'active', label: 'Estado', value: (u) => (u.active ? 'Activo' : 'Inactivo'), filter: 'select', render: (u) => (u.active ? <span className="badge ok">Activo</span> : <span className="badge">Inactivo</span>) },
            { key: 'mcp', label: 'MCP', render: (u) => <button className="btn outline sm" title={u.mcp_last_used_at ? `Último uso: ${fmtDate(u.mcp_last_used_at)}` : 'Conector sin usar todavía'} onClick={() => setMcp({ user: u })}><Plug size={14} />Conector</button> },
            { key: 'edit', label: '', render: (u) => <button className="btn ghost icon" onClick={() => setEdit(u)}><Pencil size={15} /></button> },
          ]} /></div>
      )}
      <h2 className="row" style={{ marginBottom: 12 }}><ShieldCheck size={20} />Roles</h2>
      <div className="grid c4">{roles?.map((r) => (
        <div key={r.id} className="card stack" style={{ gap: 8 }}>
          <h3>{r.name}</h3><p className="muted small" style={{ margin: 0 }}>{r.description}</p>
          <div className="row" style={{ gap: 4 }}>{r.permissions.map((p: string) => <span key={p} className="badge" style={{ fontSize: 10.5 }}>{p}</span>)}</div>
        </div>
      ))}</div>
      {edit && <UserModal user={edit} roles={roles ?? []} onClose={() => setEdit(null)}
        onSaved={(created) => { setEdit(null); reload(); if (created?.mcp) setMcp({ user: created, initial: created.mcp, created: true }); }} />}
      {mcp && <McpModal user={mcp.user} initial={mcp.initial} created={mcp.created} onClose={() => { setMcp(null); reload(); }} />}
    </>
  );
}

function UserModal({ user, roles, onClose, onSaved }: { user: any; roles: any[]; onClose: () => void; onSaved: (created?: any) => void }) {
  const isNew = !user.id;
  const [f, setF] = useState({ username: user.username ?? '', email: user.email ?? '', fullName: user.full_name ?? '', role: user.role ?? 'developer', password: '', active: user.active ?? true,
    allApps: !!user.all_apps, applicationIds: (user.application_ids ?? []) as string[],
    maxApps: user.max_apps ?? '', maxDiskMb: user.max_disk_mb ?? '', maxMemoryMb: user.max_memory_mb ?? '' });
  const restricted = RESTRICTED.includes(f.role);
  const { data: apps } = useData<any[]>(() => api('/applications'), []);
  const { run, busy } = useAction();
  const toggleApp = (id: string, on: boolean) =>
    setF({ ...f, applicationIds: on ? [...f.applicationIds, id] : f.applicationIds.filter((x) => x !== id) });
  const access = { allApps: f.allApps, applicationIds: f.applicationIds };
  // Cuotas: vacío = null (usar el valor por defecto de la plataforma)
  const num = (v: any) => (v === '' || v === null ? null : Number(v));
  const quotas = { maxApps: num(f.maxApps), maxDiskMb: num(f.maxDiskMb), maxMemoryMb: num(f.maxMemoryMb) };
  const save = () => run(async () => {
    let created: any;
    if (isNew) created = await api('/users', { body: { username: f.username, email: f.email, fullName: f.fullName, role: f.role, password: f.password, ...access, ...quotas } });
    else await api(`/users/${user.id}`, { method: 'PUT', body: { email: f.email, fullName: f.fullName, role: f.role, active: f.active, password: f.password || undefined, ...access, ...quotas } });
    onSaved(created); // un usuario nuevo trae su conector MCP: se muestra a continuación
  }, isNew ? 'Usuario creado' : 'Usuario actualizado');
  return (
    <Modal title={isNew ? 'Nuevo usuario' : `Editar ${user.full_name}`} onClose={onClose} footer={<><button className="btn outline" onClick={onClose}>Cancelar</button><button className="btn primary" disabled={busy} onClick={save}>Guardar</button></>}>
      <div className="stack">
        <div className="grid c2">
          <Field label="Nombre completo"><input className="input" value={f.fullName} onChange={(e) => setF({ ...f, fullName: e.target.value })} /></Field>
          <Field label="Usuario"><input className="input mono" disabled={!isNew} value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} /></Field>
          <Field label="Email"><input className="input" type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
          <Field label="Rol"><select className="input" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>{roles.map((r) => <option key={r.code} value={r.code}>{r.name}</option>)}</select></Field>
        </div>
        <Field label={isNew ? 'Contraseña inicial' : 'Restablecer contraseña'} hint="Mínimo 10 caracteres con letras y números. Se pedirá cambiarla en el primer ingreso.">
          <input className="input" type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} placeholder={isNew ? '' : 'Dejar vacío para no cambiar'} />
        </Field>
        {!isNew && <Switch checked={f.active} onChange={(v) => setF({ ...f, active: v })} label="Usuario activo" />}
        <div className="stack" style={{ gap: 8 }}>
          <b>Aplicaciones</b>
          {OWNER.includes(f.role) ? <span className="muted small">Los Usuarios sólo ven las aplicaciones que suben ellos mismos.</span>
            : !restricted ? <span className="muted small">Superadministradores y Administradores ven todas las aplicaciones.</span> : (
            <>
              <Switch checked={f.allApps} onChange={(v) => setF({ ...f, allApps: v })} label="Todas las aplicaciones (también las que se creen después)" />
              {!f.allApps && (!apps ? <Spinner /> : !apps.length ? <span className="muted small">Todavía no hay aplicaciones.</span> : (
                <div className="stack" style={{ gap: 6, maxHeight: 220, overflowY: 'auto' }}>
                  {apps.map((a) => (
                    <label key={a.id} className="row" style={{ gap: 8, cursor: 'pointer' }}>
                      <input type="checkbox" checked={f.applicationIds.includes(a.id)} onChange={(e) => toggleApp(a.id, e.target.checked)} />
                      {a.name} <span className="muted mono small">{a.slug}</span>
                    </label>
                  ))}
                </div>
              ))}
              {!f.allApps && <span className="muted small">Sólo verá las aplicaciones marcadas. Lo que puede hacer en ellas depende del rol.</span>}
            </>
          )}
        </div>
        <div className="stack" style={{ gap: 8 }}>
          <b>Cuotas <span className="muted small" style={{ fontWeight: 400 }}>(vacío = valor por defecto de la plataforma; 0 = bloqueado)</span></b>
          <div className="grid c3">
            <Field label="Aplicaciones" hint="Las que crea el usuario"><input className="input" type="number" min={0} value={f.maxApps} onChange={(e) => setF({ ...f, maxApps: e.target.value })} placeholder="por defecto" /></Field>
            <Field label="Disco (MB)" hint="Código de las versiones + backups"><input className="input" type="number" min={0} value={f.maxDiskMb} onChange={(e) => setF({ ...f, maxDiskMb: e.target.value })} placeholder="por defecto" /></Field>
            <Field label="Memoria RAM (MB)" hint="Suma de los ambientes en ejecución"><input className="input" type="number" min={0} value={f.maxMemoryMb} onChange={(e) => setF({ ...f, maxMemoryMb: e.target.value })} placeholder="por defecto" /></Field>
          </div>
          {!restricted && !OWNER.includes(f.role) && <span className="muted small">Superadministradores y Administradores no tienen cuota, salvo que se les asigne una propia.</span>}
        </div>
      </div>
    </Modal>
  );
}
