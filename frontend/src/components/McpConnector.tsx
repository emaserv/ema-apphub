import { useRef, useState } from 'react';
import { Check, Copy, KeyRound, LogIn, Plug, RefreshCw } from 'lucide-react';
import { api, fmtDate } from '../api/client';
import { Confirm, Modal, Spinner, useAction, useData, useToast } from './ui';

export interface McpInfo { enabled: boolean; url: string; loginUrl?: string; lastUsedAt: string | null }

/** Dirección con botón Copiar. */
function CopyField({ value, label }: { value: string; label: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const toast = useToast();
  const copy = async () => {
    try {
      if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(value);
      else { input.current?.select(); document.execCommand('copy'); }
      setCopied(true); setTimeout(() => setCopied(false), 2000);
      toast(`${label} copiada`);
    } catch { input.current?.select(); toast('Seleccione la dirección y cópiela con Ctrl+C', 'err'); }
  };
  return (
    <div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
      <input ref={input} className="input mono" readOnly value={value} onFocus={(e) => e.currentTarget.select()} style={{ fontSize: 12 }} />
      <button className="btn primary" onClick={copy} style={{ whiteSpace: 'nowrap' }}>{copied ? <Check size={15} /> : <Copy size={15} />}Copiar</button>
    </div>
  );
}

/**
 * Conector MCP de un usuario. Dos formas de agregarlo en la IA (Claude, etc.):
 *  - dirección general (…/mcp): la IA pide usuario y contraseña de AppHub al instalarlo (recomendada, no hay nada secreto que copiar);
 *  - dirección personal (…/mcp/<token>): ya autenticada, para clientes que no permiten iniciar sesión.
 * En los dos casos trabaja con los permisos, las aplicaciones y las cuotas del usuario. Sin userId muestra el conector propio.
 * `initial` evita pedirlo de nuevo cuando la API ya lo devolvió (al crear el usuario).
 */
export function McpPanel({ userId, userName, initial }: { userId?: string; userName?: string; initial?: McpInfo }) {
  const base = userId ? `/users/${userId}/mcp` : '/auth/mcp';
  const { data, error, setData } = useData<McpInfo>(() => (initial ? Promise.resolve(initial) : api(base)), [base]);
  const { run, busy } = useAction();
  const [confirm, setConfirm] = useState(false);
  const [showPersonal, setShowPersonal] = useState(false);

  if (error) return <div className="alert warn">{error}</div>;
  if (!data) return <Spinner />;
  const whose = userName ? `de ${userName}` : 'propio';
  const loginUrl = data.loginUrl ?? data.url.replace(/\/mcp\/[^/]+$/, '/mcp');
  return (
    <div className="stack">
      {!data.enabled && <div className="alert warn"><span>El conector MCP no está habilitado en el servidor (falta <code>MCP_INTERNAL_KEY</code> en el <code>.env</code>). Las direcciones van a funcionar cuando se configure y se reinicie AppHub.</span></div>}

      <div className="stack" style={{ gap: 6 }}>
        <b className="row" style={{ gap: 6 }}><LogIn size={15} />Con inicio de sesión <span className="badge ok">recomendado</span></b>
        <CopyField value={loginUrl} label="Dirección" />
        <p className="muted small" style={{ margin: 0 }}>
          Es la misma para todos: al agregarla en la IA (en Claude: <b>Configuración → Conectores → Agregar conector personalizado</b>) se abre una página de AppHub
          que pide <b>usuario y contraseña</b>{userName ? <> — {userName} tiene que ingresar con los suyos</> : ''}. No hay nada secreto que copiar.
        </p>
      </div>

      <div className="stack" style={{ gap: 6 }}>
        <button className="btn ghost sm" style={{ alignSelf: 'flex-start', paddingLeft: 0 }} onClick={() => setShowPersonal(!showPersonal)}>
          <KeyRound size={14} />{showPersonal ? 'Ocultar' : 'Mostrar'} la dirección personal {whose === 'propio' ? '' : whose} (sin inicio de sesión)
        </button>
        {showPersonal && (
          <>
            <CopyField value={data.url} label="Dirección personal" />
            <p className="muted small" style={{ margin: 0 }}>
              Ya trae la llave adentro: sirve para clientes que no pueden iniciar sesión. <b>No la comparta</b>: quien la tenga actúa como {userName ? <b>{userName}</b> : 'usted'}.
            </p>
          </>
        )}
      </div>

      <p className="muted small" style={{ margin: 0 }}>
        La IA puede subir, desplegar y revisar aplicaciones con los permisos {userName ? <>de <b>{userName}</b></> : 'de su usuario'}: sólo ve las aplicaciones que ese usuario ve, y todo queda en la auditoría a su nombre.
        Último uso: <b>{data.lastUsedAt ? fmtDate(data.lastUsedAt) : 'nunca'}</b>.
      </p>
      <div><button className="btn outline sm" disabled={busy} onClick={() => setConfirm(true)}><RefreshCw size={14} />Cortar el acceso y generar una dirección nueva</button></div>
      {confirm && <Confirm title="Cortar el acceso de las IA conectadas" danger confirmLabel="Cortar acceso"
        text={<>Las IA conectadas con el conector {whose} pierden el acceso de inmediato: las que usan la dirección general tienen que volver a iniciar sesión, y la dirección personal cambia.</>}
        onClose={() => setConfirm(false)}
        onConfirm={async () => { const r = await run(() => api<McpInfo>(`${base}/regenerate`, { body: {} }), 'Acceso cortado: dirección nueva generada'); if (r) setData(r); }} />}
    </div>
  );
}

export function McpModal({ user, initial, created, onClose }: { user: { id: string; full_name?: string; username: string }; initial?: McpInfo; created?: boolean; onClose: () => void }) {
  const name = user.full_name || user.username;
  return (
    <Modal title={<span className="row"><Plug size={17} />Conector MCP de {name}</span>} onClose={onClose} footer={<button className="btn primary" onClick={onClose}>Listo</button>}>
      <div className="stack">
        {created && <div className="alert ok"><span>Usuario creado. Este es su conector MCP: ya está listo para agregarlo en la IA.</span></div>}
        <McpPanel userId={user.id} userName={name} initial={initial} />
      </div>
    </Modal>
  );
}

export function McpCard() {
  return (
    <div className="card stack" style={{ marginTop: 16 }}>
      <div className="card-title"><div><h3 className="row"><Plug size={16} />Mi conector MCP</h3>
        <p className="muted small" style={{ margin: '4px 0 0' }}>Conecte una IA a AppHub para que suba y despliegue aplicaciones por usted. Cada usuario tiene su propio conector.</p></div></div>
      <McpPanel />
    </div>
  );
}
