import { useRef, useState } from 'react';
import { Check, Copy, Plug, RefreshCw } from 'lucide-react';
import { api, fmtDate } from '../api/client';
import { Confirm, Modal, Spinner, useAction, useData, useToast } from './ui';

export interface McpInfo { enabled: boolean; url: string; lastUsedAt: string | null }

/**
 * Conector MCP de un usuario: la dirección que se agrega en la IA (Claude, etc.) para subir y desplegar aplicaciones
 * con los permisos, las aplicaciones y las cuotas de ese usuario. Sin userId muestra el conector propio.
 * `initial` evita pedirlo de nuevo cuando la API ya lo devolvió (al crear el usuario).
 */
export function McpPanel({ userId, userName, initial }: { userId?: string; userName?: string; initial?: McpInfo }) {
  const base = userId ? `/users/${userId}/mcp` : '/auth/mcp';
  const { data, error, setData } = useData<McpInfo>(() => (initial ? Promise.resolve(initial) : api(base)), [base]);
  const { run, busy } = useAction();
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const [confirm, setConfirm] = useState(false);

  const copy = async () => {
    if (!data) return;
    try {
      if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(data.url);
      else { input.current?.select(); document.execCommand('copy'); }
      setCopied(true); setTimeout(() => setCopied(false), 2000);
      toast('Dirección copiada');
    } catch { input.current?.select(); toast('Seleccione la dirección y cópiela con Ctrl+C', 'err'); }
  };

  if (error) return <div className="alert warn">{error}</div>;
  if (!data) return <Spinner />;
  const whose = userName ? `de ${userName}` : 'propio';
  return (
    <div className="stack">
      {!data.enabled && <div className="alert warn"><span>El conector MCP no está habilitado en el servidor (falta <code>MCP_INTERNAL_KEY</code> en el <code>.env</code>). La dirección va a funcionar cuando se configure y se reinicie AppHub.</span></div>}
      <div className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
        <input ref={input} className="input mono" readOnly value={data.url} onFocus={(e) => e.currentTarget.select()} style={{ fontSize: 12 }} />
        <button className="btn primary" onClick={copy} style={{ whiteSpace: 'nowrap' }}>{copied ? <Check size={15} /> : <Copy size={15} />}Copiar</button>
      </div>
      <p className="muted small" style={{ margin: 0 }}>
        Pegue esta dirección en la IA como conector personalizado (en Claude: <b>Configuración → Conectores → Agregar conector personalizado</b>).
        La IA va a poder subir, desplegar y revisar aplicaciones con los permisos {userName ? <>de <b>{userName}</b></> : 'de su usuario'}: sólo ve las aplicaciones que ese usuario ve, y todo queda en la auditoría a su nombre.
      </p>
      <p className="muted small" style={{ margin: 0 }}>
        La dirección es una llave de acceso: no la comparta. Último uso: <b>{data.lastUsedAt ? fmtDate(data.lastUsedAt) : 'nunca'}</b>.
      </p>
      <div><button className="btn outline sm" disabled={busy} onClick={() => setConfirm(true)}><RefreshCw size={14} />Generar una dirección nueva</button></div>
      {confirm && <Confirm title="Generar una dirección nueva" danger confirmLabel="Generar"
        text={<>La dirección actual del conector {whose} deja de funcionar de inmediato y hay que volver a agregar el conector en la IA con la dirección nueva.</>}
        onClose={() => setConfirm(false)}
        onConfirm={async () => { const r = await run(() => api<McpInfo>(`${base}/regenerate`, { body: {} }), 'Dirección nueva generada'); if (r) setData(r); }} />}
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
