import { useNavigate } from 'react-router';
import { Download } from 'lucide-react';
import { api, ENV_LABEL, fmtBytes, fmtDate } from '../api/client';
import { useAuth } from '../auth';
import DataTable from '../components/DataTable';
import { Empty, Spinner, StatusBadge, useData } from '../components/ui';

export default function Backups() {
  const { data } = useData<any[]>(() => api('/backups'), [], 20000);
  const { can } = useAuth();
  const nav = useNavigate();
  const total = (data ?? []).reduce((s, b) => s + Number(b.size_bytes || 0), 0);
  return (
    <>
      <div className="page-head"><div><span className="eyebrow">Respaldo</span><h1>Backups</h1>
        <p>Historial de respaldos de aplicaciones y bases de datos. Ocupación total: <b>{fmtBytes(total)}</b>. Para crear, restaurar o programar, ingrese a la aplicación.</p></div></div>
      {!data ? <Spinner /> : !data.length ? <div className="card"><Empty title="Sin backups" /></div> : (
        <DataTable rows={data} rowKey={(b) => b.id} initialSort={{ key: 'date', dir: 'desc' }} searchPlaceholder="Buscar aplicación, archivo…"
          columns={[
            { key: 'date', label: 'Fecha', value: (b) => b.created_at, filter: false, render: (b) => <span className="small nowrap">{fmtDate(b.created_at)}</span> },
            { key: 'app', label: 'Aplicación', value: (b) => b.application_name ?? b.app_slug, filter: 'select',
              render: (b) => (b.application_id ? <a onClick={() => nav(`/aplicaciones/${b.application_id}?tab=backups`)} style={{ cursor: 'pointer' }}><b>{b.application_name}</b></a> : <span className="muted">{b.app_slug} (eliminada)</span>) },
            { key: 'env', label: 'Ambiente', value: (b) => (b.environment ? ENV_LABEL[b.environment] : ''), filter: 'select' },
            { key: 'type', label: 'Tipo', value: (b) => (b.type === 'app' ? 'Aplicación' : 'PostgreSQL'), filter: 'select', render: (b) => <span className="badge">{b.type === 'app' ? 'Aplicación' : 'PostgreSQL'}</span> },
            { key: 'file', label: 'Archivo', value: (b) => b.file_name ?? '', render: (b) => <span className="mono small">{b.file_name ?? '—'}</span> },
            { key: 'size', label: 'Tamaño', value: (b) => Number(b.size_bytes || 0), numeric: true, filter: false, render: (b) => <span className="small">{fmtBytes(b.size_bytes)}</span> },
            { key: 'origin', label: 'Origen', value: (b) => (b.scheduled ? 'Programado' : b.user_name ?? ''), filter: 'select', render: (b) => <span className="small">{b.scheduled ? 'Programado' : b.user_name ?? '—'}</span> },
            { key: 'status', label: 'Estado', value: (b) => b.status, filter: 'select', render: (b) => <StatusBadge status={b.status === 'running' ? 'queued' : b.status} /> },
            { key: 'dl', label: '', render: (b) => (can('backups.manage') && b.status === 'success' ? <a className="btn ghost icon" href={`/api/backups/${b.id}/download`}><Download size={15} /></a> : null) },
          ]} />
      )}
    </>
  );
}
