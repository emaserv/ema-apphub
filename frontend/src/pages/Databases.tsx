import { useNavigate } from 'react-router';
import { Database } from 'lucide-react';
import { api, ENV_LABEL, fmtDate } from '../api/client';
import DataTable from '../components/DataTable';
import { Empty, Spinner, StatusBadge, useData } from '../components/ui';

export default function Databases() {
  const { data } = useData<any[]>(() => api('/databases'), [], 15000);
  const nav = useNavigate();
  return (
    <>
      <div className="page-head"><div><span className="eyebrow">PostgreSQL</span><h1>Bases de datos</h1>
        <p>Una base aislada por ambiente de aplicación. Arquitectura preparada para MySQL, MariaDB, MongoDB y Redis.</p></div></div>
      {!data ? <Spinner /> : !data.length ? <div className="card"><Empty icon={<Database size={36} />} title="No hay bases de datos">Créelas desde la pestaña “Base de datos” de cada aplicación.</Empty></div> : (
        <DataTable rows={data} rowKey={(d) => d.id} onRowClick={(d) => nav(`/aplicaciones/${d.application_id}?tab=database&env=${d.environment}`)} searchPlaceholder="Buscar aplicación, base, host…"
          columns={[
            { key: 'app', label: 'Aplicación', value: (d) => d.application_name, render: (d) => <b>{d.application_name}</b> },
            { key: 'env', label: 'Ambiente', value: (d) => ENV_LABEL[d.environment] ?? d.environment, filter: 'select', render: (d) => <span className="badge sky">{ENV_LABEL[d.environment]}</span> },
            { key: 'engine', label: 'Motor', value: (d) => `PostgreSQL ${d.engine_version}`, filter: 'select' },
            { key: 'host', label: 'Host', value: (d) => `${d.host}:${d.port}`, render: (d) => <span className="mono small">{d.host}:{d.port}</span> },
            { key: 'db', label: 'Database', value: (d) => d.database_name, render: (d) => <span className="mono">{d.database_name}</span> },
            { key: 'owner', label: 'Propietario', value: (d) => d.owner, render: (d) => <span className="mono small">{d.owner}</span> },
            { key: 'users', label: 'Usuarios', value: (d) => Number(d.users_count), numeric: true, filter: false },
            { key: 'backup', label: 'Último backup', value: (d) => d.last_backup ?? '', filter: false, render: (d) => <span className="small">{fmtDate(d.last_backup)}</span> },
            { key: 'status', label: 'Estado', value: (d) => d.status, filter: 'select', render: (d) => <StatusBadge status={d.status} /> },
          ]} />
      )}
    </>
  );
}
