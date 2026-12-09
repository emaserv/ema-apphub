import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { LayoutGrid, List, Plus, Search } from 'lucide-react';
import { api, ENV_LABEL, fmtDate } from '../api/client';
import { useAuth } from '../auth';
import AppCard from '../components/AppCard';
import DataTable from '../components/DataTable';
import DownloadPromptButton from '../components/DownloadPromptButton';
import { Empty, Spinner, StatusBadge, useData } from '../components/ui';

const TITLES: Record<string, string> = { running: 'Ejecutando', stopped: 'Detenidas', error: 'Con error' };
const stateOf = (a: any) => (a.state === 'error' && a.main_environment?.status === 'running' ? 'unhealthy' : a.state);

export default function Applications() {
  const [params] = useSearchParams();
  const status = params.get('estado') || '';
  const [search, setSearch] = useState('');
  const [view, setView] = useState<'cards' | 'table'>(() => (localStorage.getItem('apps.view') as any) || 'table');
  const { data, loading, reload } = useData(() => api<any[]>('/applications', { query: { status, search, stats: view === 'cards' ? 1 : undefined } }), [status, search, view], 20000);
  const nav = useNavigate();
  const { can } = useAuth();
  const setV = (v: 'cards' | 'table') => { setView(v); localStorage.setItem('apps.view', v); };

  return (
    <>
      <div className="page-head">
        <div><span className="eyebrow">Repositorio</span><h1>Aplicaciones {status && <span className="muted" style={{ fontSize: 18 }}>· {TITLES[status]}</span>}</h1>
          <p>Registro centralizado de aplicaciones, versiones y despliegues.</p></div>
        <div className="row">
          <div className="row" style={{ position: 'relative' }}>
            <Search size={15} style={{ position: 'absolute', left: 10, color: '#8a8fa8' }} />
            <input className="input" style={{ paddingLeft: 32, width: 260 }} placeholder="Buscar por nombre, id o tecnología" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <div className="seg">
            <button className={view === 'table' ? 'active' : ''} onClick={() => setV('table')}><List size={14} /></button>
            <button className={view === 'cards' ? 'active' : ''} onClick={() => setV('cards')}><LayoutGrid size={14} /></button>
          </div>
          {can('apps.create') && <DownloadPromptButton />}
          {can('apps.create') && <button className="btn primary" onClick={() => nav('/aplicaciones/nueva')}><Plus size={16} />Nueva aplicación</button>}
        </div>
      </div>

      {loading && !data ? <Spinner /> : !data?.length ? (
        <div className="card"><Empty title="No hay aplicaciones para mostrar">{can('apps.create') && !status && <button className="btn primary" onClick={() => nav('/aplicaciones/nueva')}>+ Nueva aplicación</button>}</Empty></div>
      ) : view === 'cards' ? (
        <div className="grid cards">{data.map((a) => <AppCard key={a.id} app={a} onChange={reload} />)}</div>
      ) : (
        <DataTable rows={data} rowKey={(a) => a.id} onRowClick={(a) => nav(`/aplicaciones/${a.id}`)} initialSort={{ key: 'name', dir: 'asc' }} searchPlaceholder="Filtrar en la lista…"
          columns={[
            { key: 'name', label: 'Aplicación', value: (a) => a.name, render: (a) => <><b>{a.name}</b><div className="muted small mono">{a.slug}</div></> },
            { key: 'tech', label: 'Tecnología', value: (a) => a.framework_label || a.technology_label, filter: 'select' },
            { key: 'version', label: 'Versión', value: (a) => a.current_version ?? '', render: (a) => (a.current_version ? <span className="badge">v{a.current_version}</span> : '—') },
            { key: 'state', label: 'Estado', value: (a) => stateOf(a), filter: 'select', render: (a) => <StatusBadge status={stateOf(a)} /> },
            { key: 'envs', label: 'Ambientes', value: (a) => a.environments.map((e: any) => ENV_LABEL[e.name]).join(', '), sortable: false,
              render: (a) => <div className="row" style={{ gap: 4 }}>{a.environments.map((e: any) => <span key={e.id} className="badge sky" title={e.status}>{ENV_LABEL[e.name]}</span>)}</div> },
            { key: 'port', label: 'Puerto', value: (a) => a.main_environment?.external_port ?? null, numeric: true, filter: false, render: (a) => <span className="mono">{a.main_environment?.external_port ?? '—'}</span> },
            { key: 'url', label: 'URL', value: (a) => a.main_environment?.url ?? '',
              render: (a) => <span className="small">{a.main_environment?.url ? <a href={a.main_environment.url} target="_blank" rel="noopener" onClick={(e) => e.stopPropagation()}>{a.main_environment.url.replace(/^https?:\/\//, '')}</a> : '—'}</span> },
            { key: 'updated', label: 'Actualizada', value: (a) => a.updated_at, filter: false, render: (a) => <span className="small muted nowrap">{fmtDate(a.updated_at)}</span> },
            { key: 'author', label: 'Autor', value: (a) => a.author_name ?? '', filter: 'select', render: (a) => <span className="small">{a.author_name ?? '—'}</span> },
          ]} />
      )}
    </>
  );
}
