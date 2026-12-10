import { useNavigate } from 'react-router';
import { KeyRound } from 'lucide-react';
import { api, ENV_LABEL } from '../api/client';
import DataTable from '../components/DataTable';
import { Empty, Spinner, StatusBadge, useData } from '../components/ui';

/**
 * Apartado general de credenciales: por aplicación y ambiente, cuántas credenciales tiene.
 * Los valores se ven (y se editan) en la pestaña Credenciales de cada aplicación, que queda auditada.
 */
export default function CredentialsPage() {
  const { data } = useData<any[]>(() => api('/credentials'), []);
  const nav = useNavigate();
  return (
    <>
      <div className="page-head"><div><span className="eyebrow">Seguridad</span><h1>Credenciales</h1>
        <p>Contraseñas de las bases y credenciales de cada aplicación. Elija un ambiente para verlas o editarlas: cada apertura queda en la auditoría.</p></div></div>
      {!data ? <Spinner /> : !data.length ? <div className="card"><Empty icon={<KeyRound size={36} />} title="No hay aplicaciones" /></div> : (
        <DataTable rows={data} rowKey={(r) => `${r.application_id}:${r.environment}`} searchPlaceholder="Buscar aplicación o ambiente"
          onRowClick={(r) => nav(`/aplicaciones/${r.application_id}?tab=credentials&env=${r.environment}`)}
          columns={[
            { key: 'app', label: 'Aplicación', value: (r) => r.application_name, render: (r) => <><b>{r.application_name}</b><div className="muted small mono">{r.slug}</div></> },
            { key: 'env', label: 'Ambiente', value: (r) => ENV_LABEL[r.environment] ?? r.environment, filter: 'select', render: (r) => <span className="badge sky">{ENV_LABEL[r.environment] ?? r.environment}</span> },
            { key: 'status', label: 'Estado', value: (r) => r.status, filter: 'select', render: (r) => <StatusBadge status={r.status} /> },
            { key: 'db', label: 'Base de datos', value: (r) => r.database_name ?? '', render: (r) => (r.database_name ? <span className="mono small">{r.database_name}</span> : <span className="muted">—</span>) },
            { key: 'dbUsers', label: 'Usuarios de base', value: (r) => r.db_users, numeric: true },
            { key: 'creds', label: 'Credenciales de la app', value: (r) => r.credentials, numeric: true },
            { key: 'go', label: '', sortable: false, render: () => <span className="btn sm outline"><KeyRound size={13} />Ver</span> },
          ]} />
      )}
    </>
  );
}
