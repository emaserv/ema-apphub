import { useState } from 'react';
import { useNavigate } from 'react-router';
import { api, ENV_LABEL, fmtDate } from '../api/client';
import DataTable from '../components/DataTable';
import DeploymentLog from '../components/DeploymentLog';
import { Empty, Modal, Spinner, StatusBadge, useData } from '../components/ui';

export default function Deployments() {
  const [status, setStatus] = useState('');
  const { data } = useData<any[]>(() => api('/deployments', { query: { status } }), [status], 5000);
  const [sel, setSel] = useState<string | null>(null);
  const nav = useNavigate();
  const secs = (d: any) => (d.started_at && d.finished_at ? Math.round((new Date(d.finished_at).getTime() - new Date(d.started_at).getTime()) / 1000) : null);
  return (
    <>
      <div className="page-head">
        <div><span className="eyebrow">CI/CD</span><h1>Deployments</h1><p>Código → Validación → Build → Tests → Imagen → Deploy → Health check, con rollback automático.</p></div>
        <div className="seg">{[['', 'Todos'], ['running', 'En curso'], ['success', 'Exitosos'], ['failed', 'Fallidos'], ['rolled_back', 'Rollback']].map(([k, l]) => <button key={k} className={status === k ? 'active' : ''} onClick={() => setStatus(k)}>{l}</button>)}</div>
      </div>
      {!data ? <Spinner /> : !data.length ? <div className="card"><Empty title="Sin deployments" /></div> : (
        <DataTable rows={data} rowKey={(d) => d.id} onRowClick={(d) => setSel(d.id)} initialSort={{ key: 'date', dir: 'desc' }} searchPlaceholder="Buscar aplicación, versión, usuario…"
          columns={[
            { key: 'date', label: 'Fecha', value: (d) => d.created_at, filter: false, render: (d) => <span className="small nowrap">{fmtDate(d.created_at)}</span> },
            { key: 'app', label: 'Aplicación', value: (d) => d.application_name, render: (d) => <a onClick={(e) => { e.stopPropagation(); nav(`/aplicaciones/${d.application_id}`); }}><b>{d.application_name}</b></a> },
            { key: 'version', label: 'Versión', value: (d) => d.version, render: (d) => `v${d.version}` },
            { key: 'env', label: 'Ambiente', value: (d) => ENV_LABEL[d.environment] ?? d.environment, filter: 'select', render: (d) => <span className="badge sky">{ENV_LABEL[d.environment]}</span> },
            { key: 'trigger', label: 'Disparador', value: (d) => d.trigger, filter: 'select', render: (d) => <span className="small">{d.trigger}</span> },
            { key: 'user', label: 'Usuario', value: (d) => d.user_name ?? '', filter: 'select', render: (d) => <span className="small">{d.user_name ?? '—'}</span> },
            { key: 'dur', label: 'Duración', value: (d) => secs(d), numeric: true, filter: false, render: (d) => <span className="small">{secs(d) === null ? '—' : `${secs(d)} s`}</span> },
            { key: 'status', label: 'Estado', value: (d) => d.status, filter: 'select', render: (d) => <StatusBadge status={d.status} /> },
          ]} />
      )}
      {sel && <Modal size="lg" title="Detalle del deployment" onClose={() => setSel(null)}><DeploymentLog id={sel} /></Modal>}
    </>
  );
}
