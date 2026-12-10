import { ReactNode, useState } from 'react';
import { Copy, Database, Eye, EyeOff, KeyRound, Pencil, Plus, RefreshCw, RotateCw, Trash2 } from 'lucide-react';
import { api, ENV_LABEL, fmtDate } from '../../api/client';
import { useAuth } from '../../auth';
import { Confirm, Field, Modal, Spinner, Switch, useAction, useData, useToast } from '../../components/ui';
import { TabProps } from './OverviewTab';

/**
 * Credenciales del ambiente en un solo lugar: usuarios de la base (contraseña y URL de conexión) y las variables
 * que son credenciales. Ver requiere secrets.view y cada apertura queda en la auditoría. Editar variables requiere
 * apps.edit; cambiar contraseñas de la base, db.manage.
 */
interface Cred { key: string; value: string; isSecret: boolean; isSystem: boolean; updatedAt: string }
interface DbUser { id: string; username: string; password: string; isOwner: boolean; privileges: string; url: string; rotatedAt: string | null }
interface Data {
  environment: string; url: string | null; variables: Cred[];
  database: null | { version: string; host: string; port: number; database: string; users: DbUser[] };
}

function Hidden({ value, show }: { value: string; show: boolean }) {
  if (!value) return <span className="muted">— (vacío)</span>;
  return <span className="mono" style={{ wordBreak: 'break-all' }}>{show ? value : '•'.repeat(Math.min(16, Math.max(8, value.length)))}</span>;
}

export default function CredentialsTab({ app, env }: TabProps) {
  const { can } = useAuth();
  const { data, error, reload } = useData<Data>(() => api(`/applications/${app.id}/credentials`, { query: { environment: env.name } }), [app.id, env.name]);
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [edit, setEdit] = useState<{ cred: Cred | null } | null>(null);
  const [del, setDel] = useState<Cred | null>(null);
  const [pw, setPw] = useState<DbUser | null>(null);
  const [restart, setRestart] = useState(false);
  const { run, busy } = useAction();
  const toast = useToast();
  const canEdit = can('apps.edit');
  const canDb = can('db.manage');
  const q = { environment: env.name };

  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); toast('Copiado'); } catch { toast('No se pudo copiar: seleccione el texto y use Ctrl+C', 'err'); }
  };

  if (error) return <div className="card"><div className="alert err">{error}</div></div>;
  if (!data) return <div className="card"><Spinner /></div>;

  /** Fila con valor oculto: ojo, copiar y (opcional) acciones. `plain` = dato no sensible, se muestra siempre. */
  const row = (id: string, label: ReactNode, value: string, opts: { plain?: boolean; actions?: ReactNode; sub?: ReactNode } = {}) => {
    const show = opts.plain || all || !!open[id];
    return (
      <tr key={id}>
        <td style={{ width: 260 }}><div>{label}</div>{opts.sub && <div className="muted small">{opts.sub}</div>}</td>
        <td>{opts.plain ? <span className="mono" style={{ wordBreak: 'break-all' }}>{value || '—'}</span> : <Hidden value={value} show={show} />}</td>
        <td className="nowrap" style={{ textAlign: 'right' }}>
          {!opts.plain && !!value && <button className="btn ghost icon" title={show ? 'Ocultar' : 'Mostrar'} onClick={() => setOpen({ ...open, [id]: !open[id] })}>{show ? <EyeOff size={15} /> : <Eye size={15} />}</button>}
          {!!value && <button className="btn ghost icon" title="Copiar" onClick={() => copy(value)}><Copy size={15} /></button>}
          {opts.actions}
        </td>
      </tr>
    );
  };
  const db = data.database;
  const afterSave = (r: { restartRequired?: boolean }) => { if (r?.restartRequired) setRestart(true); return reload(); };

  return (
    <div className="stack" style={{ gap: 16 }}>
      <div className="row between">
        <span className="muted small">Credenciales de <b>{app.name}</b> en {ENV_LABEL[env.name]}. Cada vez que se abre esta pestaña queda registrado en Auditoría.</span>
        <div className="row">
          <button className="btn sm outline" onClick={() => setAll(!all)}>{all ? <EyeOff size={14} /> : <Eye size={14} />}{all ? 'Ocultar todo' : 'Mostrar todo'}</button>
          <button className="btn ghost icon" title="Actualizar" onClick={() => void reload()}><RefreshCw size={15} /></button>
        </div>
      </div>

      {restart && (
        <div className="alert warn row">
          <span>Los cambios se aplican cuando se recrea el contenedor de la aplicación.</span>
          {can('apps.operate') && <button className="btn sm primary right" disabled={busy} onClick={() => run(async () => {
            await api(`/applications/${app.id}/recreate`, { body: q }); setRestart(false);
          }, 'Contenedor recreado')}><RotateCw size={13} />Aplicar ahora</button>}
        </div>
      )}

      <div className="card stack">
        <div className="card-title"><h3 className="row"><Database size={16} />Base de datos{db && ` — PostgreSQL ${db.version}`}</h3></div>
        {!db ? <span className="muted">Este ambiente no tiene base de datos.</span> : (
          <>
            <table className="table"><tbody>
              {row('db:host', 'Host (red interna)', db.host, { plain: true })}
              {row('db:port', 'Puerto', String(db.port), { plain: true })}
              {row('db:name', 'Base de datos', db.database, { plain: true })}
              {db.users.flatMap((u) => [
                row(`db:u:${u.id}`, <>Usuario <span className={`badge ${u.isOwner ? 'sky' : ''}`}>{u.isOwner ? 'propietario' : u.privileges}</span></>, u.username, { plain: true }),
                row(`db:p:${u.id}`, <>Contraseña de <code>{u.username}</code></>, u.password, {
                  sub: u.rotatedAt ? `Cambiada ${fmtDate(u.rotatedAt)}` : undefined,
                  actions: canDb && <button className="btn ghost icon" title="Cambiar contraseña" onClick={() => setPw(u)}><Pencil size={15} /></button>,
                }),
                row(`db:url:${u.id}`, <>URL de conexión de <code>{u.username}</code></>, u.url),
              ])}
            </tbody></table>
            <p className="muted small" style={{ margin: 0 }}>El host sólo resuelve dentro de la red interna del ambiente. La app recibe la del propietario en <code>DATABASE_URL</code>.</p>
          </>
        )}
      </div>

      <div className="card stack">
        <div className="card-title">
          <div><h3 className="row"><KeyRound size={16} />Credenciales de la aplicación</h3>
            <p className="muted small" style={{ margin: '4px 0 0' }}>Variables secretas y las que por su nombre son usuarios, contraseñas, tokens o claves. El resto de las variables está en la pestaña Variables.</p></div>
          {canEdit && <button className="btn sm primary" onClick={() => setEdit({ cred: null })}><Plus size={14} />Agregar credencial</button>}
        </div>
        {data.variables.length
          ? <table className="table"><tbody>{data.variables.map((v) => row(`v:${v.key}`, <code>{v.key}</code>, v.value, {
              plain: !v.isSecret,
              sub: <>{v.isSecret ? 'Secreta (cifrada)' : 'No secreta'} · {fmtDate(v.updatedAt)}</>,
              actions: canEdit && !v.isSystem && <>
                <button className="btn ghost icon" title="Editar" onClick={() => setEdit({ cred: v })}><Pencil size={15} /></button>
                <button className="btn ghost icon" title="Eliminar" style={{ color: 'var(--err)' }} onClick={() => setDel(v)}><Trash2 size={15} /></button>
              </>,
            }))}</tbody></table>
          : <span className="muted">Esta aplicación no tiene credenciales cargadas en {ENV_LABEL[env.name]}.</span>}
      </div>

      {edit && <CredModal cred={edit.cred} envLabel={ENV_LABEL[env.name]} onClose={() => setEdit(null)}
        onSave={(b) => run(async () => {
          const r = await api(`/applications/${app.id}/credentials/variables`, { method: 'PUT', body: { ...b, ...q } });
          setEdit(null); await afterSave(r);
        }, edit.cred ? 'Credencial actualizada' : 'Credencial agregada')} />}
      {del && <Confirm title={`Eliminar ${del.key}`} danger confirmLabel="Eliminar"
        text={<>Se elimina la variable <code>{del.key}</code> de {ENV_LABEL[env.name]}. Si la aplicación la usa, puede dejar de funcionar.</>}
        onConfirm={() => run(async () => {
          const r = await api(`/applications/${app.id}/credentials/variables/${encodeURIComponent(del.key)}?environment=${env.name}`, { method: 'DELETE' });
          await afterSave(r);
        }, 'Credencial eliminada')} onClose={() => setDel(null)} />}
      {pw && <DbPasswordModal user={pw} onClose={() => setPw(null)} onSave={(password) => run(async () => {
        await api(`/applications/${app.id}/database/users/${pw.id}/password`, { body: { password: password || undefined, ...q } });
        setPw(null); await reload();
      }, 'Contraseña actualizada')} />}
    </div>
  );
}

function CredModal({ cred, envLabel, onClose, onSave }: { cred: Cred | null; envLabel: string; onClose: () => void; onSave: (b: { key: string; value: string; isSecret: boolean }) => void }) {
  const [f, setF] = useState({ key: cred?.key ?? '', value: cred?.value ?? '', isSecret: cred?.isSecret ?? true });
  const [show, setShow] = useState(!cred?.isSecret);
  return (
    <Modal title={cred ? `Editar ${cred.key}` : 'Agregar credencial'} onClose={onClose}
      footer={<><button className="btn outline" onClick={onClose}>Cancelar</button><button className="btn primary" disabled={!f.key} onClick={() => onSave(f)}>Guardar</button></>}>
      <div className="stack">
        <Field label="Nombre de la variable" hint="Letras, números y _ (ej. SMTP_PASSWORD, API_TOKEN)">
          <input className="input mono" disabled={!!cred} value={f.key} onChange={(e) => setF({ ...f, key: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_') })} />
        </Field>
        <Field label="Valor">
          <div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
            <input className="input mono" type={show ? 'text' : 'password'} value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} autoComplete="off" />
            <button type="button" className="btn ghost icon" title={show ? 'Ocultar' : 'Mostrar'} onClick={() => setShow(!show)}>{show ? <EyeOff size={15} /> : <Eye size={15} />}</button>
          </div>
        </Field>
        <Switch checked={f.isSecret} onChange={(v) => setF({ ...f, isSecret: v })} label="Secreta (se guarda cifrada y no se muestra en la pestaña Variables)" />
        <div className="alert info"><span>Se guarda en {envLabel}. La aplicación la recibe cuando se recrea su contenedor.</span></div>
      </div>
    </Modal>
  );
}

function DbPasswordModal({ user, onClose, onSave }: { user: DbUser; onClose: () => void; onSave: (pw: string) => void }) {
  const [pw, setPw] = useState('');
  return (
    <Modal title={`Cambiar contraseña de ${user.username}`} onClose={onClose}
      footer={<><button className="btn outline" onClick={onClose}>Cancelar</button><button className="btn primary" onClick={() => onSave(pw)}>Actualizar</button></>}>
      <div className="stack">
        <Field label="Nueva contraseña" hint="Vacío = generar una segura automáticamente. Entre 12 y 128 caracteres, sin espacios ni comillas.">
          <input className="input mono" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="off" />
        </Field>
        {user.isOwner && <div className="alert warn"><span>Es el usuario propietario: la nueva contraseña se carga en <code>DATABASE_URL</code> / <code>DATABASE_PASSWORD</code> y la aplicación se recrea sola.</span></div>}
      </div>
    </Modal>
  );
}
