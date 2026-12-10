import { useNavigate } from 'react-router';
import { GitBranch } from 'lucide-react';
import { api, ENV_LABEL, fmtDate } from '../api/client';
import DataTable from '../components/DataTable';
import { Empty, Spinner, useData } from '../components/ui';

const PROVIDER: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket', git: 'Git privado' };

export default function GitPage() {
  const { data } = useData<any[]>(() => api('/repositories'), []);
  const nav = useNavigate();
  return (
    <>
      <div className="page-head"><div><span className="eyebrow">Integraciones</span><h1>Git</h1><p>Repositorios vinculados a aplicaciones (GitHub, GitLab, Bitbucket y servidores privados por token o SSH).</p></div></div>
      {!data ? <Spinner /> : !data.length ? <div className="card"><Empty icon={<GitBranch size={36} />} title="No hay repositorios vinculados">Cree una aplicación desde Git o configure el repositorio en la pestaña Git de una aplicación.</Empty></div> : (
        <DataTable rows={data} rowKey={(r) => r.id} onRowClick={(r) => nav(`/aplicaciones/${r.application_id}?tab=git`)} searchPlaceholder="Buscar aplicación o repositorio…"
          columns={[
            { key: 'app', label: 'Aplicación', value: (r) => r.application_name, render: (r) => <b>{r.application_name}</b> },
            { key: 'provider', label: 'Proveedor', value: (r) => PROVIDER[r.provider] ?? r.provider, filter: 'select' },
            { key: 'url', label: 'Repositorio', value: (r) => r.url, render: (r) => <span className="mono small">{r.url}</span> },
            { key: 'ref', label: 'Referencia', value: (r) => (r.commit_sha ? `commit ${r.commit_sha.slice(0, 8)}` : r.tag ? `tag ${r.tag}` : r.branch ?? 'HEAD'), render: (r) => <span className="mono small">{r.commit_sha ? `commit ${r.commit_sha.slice(0, 8)}` : r.tag ? `tag ${r.tag}` : r.branch ?? 'HEAD'}</span> },
            { key: 'auth', label: 'Autenticación', value: (r) => r.auth_type, filter: 'select', render: (r) => <span className="badge">{r.auth_type}</span> },
            { key: 'sync', label: 'Último commit', value: (r) => r.last_sync_at ?? '', filter: false, render: (r) => <span className="small">{r.last_commit?.slice(0, 8) ?? '—'}<div className="muted">{fmtDate(r.last_sync_at)}</div></span> },
            { key: 'auto', label: 'Auto-deploy', value: (r) => (r.auto_deploy_environment ? ENV_LABEL[r.auto_deploy_environment] : ''), filter: 'select', render: (r) => (r.auto_deploy_environment ? <span className="badge sky">{ENV_LABEL[r.auto_deploy_environment]}</span> : '—') },
          ]} />
      )}
    </>
  );
}
