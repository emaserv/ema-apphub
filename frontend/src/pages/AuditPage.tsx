import { useState } from 'react';
import { Download } from 'lucide-react';
import { api, fmtDate } from '../api/client';
import DataTable from '../components/DataTable';
import { Field, Spinner, useData } from '../components/ui';

const detail = (a: any) => (a.details ? Object.entries(a.details).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ') : '');

export default function AuditPage() {
  const [f, setF] = useState({ user: '', action: '', application: '', result: '', from: '', to: '' });
  const [q, setQ] = useState(f);
  const { data } = useData<any[]>(() => api('/audit', { query: { ...q, limit: 1000 } }), [q]);

  const exportCsv = () => {
    const rows = [['fecha', 'usuario', 'ip', 'accion', 'aplicacion', 'resultado', 'detalle'], ...(data ?? []).map((a) => [a.created_at, a.username, a.ip, a.action, a.application_name ?? '', a.result, JSON.stringify(a.details ?? {})])];
    const csv = rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(';')).join('\n');
    const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
    const a = document.createElement('a'); a.href = url; a.download = `auditoria-${new Date().toISOString().slice(0, 10)}.csv`; a.click(); URL.revokeObjectURL(url);
  };

  return (
    <>
      <div className="page-head"><div><span className="eyebrow">Seguridad</span><h1>Auditoría</h1><p>Registro de todas las acciones: usuario, fecha, IP, aplicación, acción y resultado.</p></div>
        <button className="btn outline" onClick={exportCsv}><Download size={15} />Exportar CSV</button></div>
      <div className="card row" style={{ marginBottom: 16, alignItems: 'flex-end' }}>
        <Field label="Usuario"><input className="input" value={f.user} onChange={(e) => setF({ ...f, user: e.target.value })} /></Field>
        <Field label="Acción"><input className="input" value={f.action} onChange={(e) => setF({ ...f, action: e.target.value })} placeholder="deploy, login…" /></Field>
        <Field label="Aplicación"><input className="input" value={f.application} onChange={(e) => setF({ ...f, application: e.target.value })} /></Field>
        <Field label="Resultado"><select className="input" value={f.result} onChange={(e) => setF({ ...f, result: e.target.value })}><option value="">Todos</option><option value="success">Éxito</option><option value="failure">Fallo</option></select></Field>
        <Field label="Desde"><input className="input" type="datetime-local" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} /></Field>
        <Field label="Hasta"><input className="input" type="datetime-local" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></Field>
        <button className="btn primary" onClick={() => setQ(f)}>Filtrar</button>
      </div>
      {!data ? <Spinner /> : (
        <DataTable rows={data} rowKey={(a) => String(a.id)} initialSort={{ key: 'date', dir: 'desc' }} compact searchPlaceholder="Buscar en los resultados…"
          columns={[
            { key: 'date', label: 'Fecha', value: (a) => a.created_at, filter: false, render: (a) => <span className="small nowrap">{fmtDate(a.created_at)}</span> },
            { key: 'user', label: 'Usuario', value: (a) => a.username, filter: 'select', render: (a) => <b>{a.username}</b> },
            { key: 'ip', label: 'IP', value: (a) => a.ip ?? '', render: (a) => <span className="mono small">{a.ip ?? '—'}</span> },
            { key: 'action', label: 'Acción', value: (a) => a.action, filter: 'select', render: (a) => <span className="badge">{a.action}</span> },
            { key: 'app', label: 'Aplicación', value: (a) => a.application_name ?? '', filter: 'select', render: (a) => a.application_name ?? '—' },
            { key: 'detail', label: 'Detalle', value: (a) => detail(a), sortable: false,
              render: (a) => <div className="mono small ellipsis" style={{ maxWidth: 420 }} title={JSON.stringify(a.details)}>{detail(a)}</div> },
            { key: 'result', label: 'Resultado', value: (a) => (a.result === 'success' ? 'Éxito' : 'Fallo'), filter: 'select',
              render: (a) => (a.result === 'success' ? <span className="badge ok">Éxito</span> : <span className="badge err">Fallo</span>) },
          ]} />
      )}
    </>
  );
}
