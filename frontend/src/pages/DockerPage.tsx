import { useState } from 'react';
import { Play, RotateCw, Square, Trash2, Eraser } from 'lucide-react';
import { api, fmtBytes, fmtDate } from '../api/client';
import { useAuth } from '../auth';
import DataTable from '../components/DataTable';
import { Confirm, Spinner, StatusBadge, Tabs, useAction, useData, useToast } from '../components/ui';

export default function DockerPage() {
  const [tab, setTab] = useState<'containers' | 'images'>('containers');
  const { data: info } = useData(() => api('/docker/info'), []);
  const { data: containers, reload } = useData<any[]>(() => api('/docker/containers', { query: { stats: 1 } }), [], 10000);
  const { data: images, reload: reloadImgs } = useData<any[]>(() => api('/docker/images'), [tab]);
  const { can } = useAuth();
  const { run, busy } = useAction();
  const toast = useToast();
  const [rm, setRm] = useState<any>(null);
  const act = (c: any, a: string) => run(async () => { await api(`/docker/containers/${c.name}/${a}`, { body: {} }); reload(); }, `${a}: ${c.name}`);
  const cleanup = () => run(async () => {
    const r = await api('/docker/images/prune', { body: {} });
    reloadImgs();
    const freed = (r.freedBytes ?? 0) + (r.danglingBytes ?? 0);
    toast(r.images?.length || freed
      ? `Limpieza lista: ${r.images?.length ?? 0} imágenes de versiones viejas, ${fmtBytes(freed)} liberados${r.buildCache ? ` (+ ${r.buildCache} de caché de build)` : ''}`
      : 'No había imágenes viejas para borrar');
  });

  return (
    <>
      <div className="page-head"><div><span className="eyebrow">Runtime</span><h1>Docker</h1><p>Contenedores e imágenes administrados por la plataforma (label <code>ema.managed=true</code>).</p></div></div>
      {info && (
        <div className="grid c4" style={{ marginBottom: 16 }}>
          <div className="card stat"><span className="l">Docker Engine</span><span className="v" style={{ fontSize: 22 }}>{info.serverVersion}</span><span className="muted small">{info.os}</span></div>
          <div className="card stat"><span className="l">Contenedores (host)</span><span className="v">{info.running}<span className="muted" style={{ fontSize: 16 }}>/{info.containers}</span></span></div>
          <div className="card stat"><span className="l">Imágenes</span><span className="v">{info.managedImages}<span className="muted" style={{ fontSize: 16 }}>/{info.images}</span></span></div>
          <div className="card stat"><span className="l">Recursos</span><span className="v" style={{ fontSize: 22 }}>{info.cpus} CPU</span><span className="muted small">{fmtBytes(info.memTotal)} RAM</span></div>
        </div>
      )}
      <Tabs value={tab} onChange={setTab} items={[{ id: 'containers', label: 'Contenedores' }, { id: 'images', label: 'Imágenes' }]} />
      {tab === 'containers' && (!containers ? <Spinner /> : (
        <DataTable rows={containers} rowKey={(c) => c.id} searchPlaceholder="Buscar contenedor, app, imagen…" initialSort={{ key: 'name', dir: 'asc' }}
          columns={[
            { key: 'name', label: 'Contenedor', value: (c) => c.name, render: (c) => <span className="mono small"><b>{c.name}</b><div className="muted">{c.id}</div></span> },
            { key: 'app', label: 'Aplicación', value: (c) => c.app, filter: 'select', render: (c) => <span className="small">{c.app}</span> },
            { key: 'env', label: 'Ambiente', value: (c) => c.environment, filter: 'select', render: (c) => <span className="small">{c.environment}</span> },
            { key: 'service', label: 'Servicio', value: (c) => c.service, filter: 'select', render: (c) => <span className="badge">{c.service}</span> },
            { key: 'image', label: 'Imagen', value: (c) => c.image, render: (c) => <span className="mono small">{c.image}</span> },
            { key: 'ports', label: 'Puertos', value: (c) => c.ports.join(', '), render: (c) => <span className="mono small">{c.ports.join(', ') || '—'}</span> },
            { key: 'cpu', label: 'CPU', value: (c) => c.stats?.cpuPercent ?? null, numeric: true, filter: false, render: (c) => <span className="small">{c.stats ? `${c.stats.cpuPercent}%` : '—'}</span> },
            { key: 'ram', label: 'RAM', value: (c) => c.stats?.memoryBytes ?? null, numeric: true, filter: false, render: (c) => <span className="small">{c.stats ? fmtBytes(c.stats.memoryBytes) : '—'}</span> },
            { key: 'state', label: 'Estado', value: (c) => c.state, filter: 'select', render: (c) => <><StatusBadge status={c.state} /><div className="muted small">{c.status}</div></> },
            { key: 'actions', label: '', className: 'nowrap', render: (c) => can('docker.manage') && <>
              {c.state !== 'running' ? <button className="btn ghost icon" title="Iniciar" disabled={busy} onClick={() => act(c, 'start')}><Play size={15} /></button>
                : <button className="btn ghost icon" title="Detener" disabled={busy} onClick={() => act(c, 'stop')}><Square size={15} /></button>}
              <button className="btn ghost icon" title="Reiniciar" disabled={busy} onClick={() => act(c, 'restart')}><RotateCw size={15} /></button>
              <button className="btn ghost icon" title="Eliminar" onClick={() => setRm(c)}><Trash2 size={15} /></button>
            </> },
          ]} />
      ))}
      {tab === 'images' && (
        <div className="stack">
          {can('docker.manage') && (
            <div className="row">
              <button className="btn outline sm" disabled={busy} onClick={cleanup}><Eraser size={14} />Limpiar imágenes viejas</button>
              <span className="muted small">Se hace sola cada noche y después de cada deploy. Conserva las imágenes de las últimas versiones de cada app, las desplegadas y la del rollback.</span>
            </div>
          )}
          {!images ? <Spinner /> : (
            <DataTable rows={images} rowKey={(i) => i.id} searchPlaceholder="Buscar tag, aplicación…" initialSort={{ key: 'created', dir: 'desc' }}
              columns={[
                { key: 'tag', label: 'Tag', value: (i) => (i.tags ?? []).join(', '), render: (i) => <span className="mono small">{(i.tags ?? []).join(', ') || '<none>'}</span> },
                { key: 'id', label: 'ID', value: (i) => i.id, render: (i) => <span className="mono small">{i.id}</span> },
                { key: 'app', label: 'Aplicación', value: (i) => i.app ?? '', filter: 'select', render: (i) => i.app ?? '—' },
                { key: 'version', label: 'Versión', value: (i) => i.version ?? '', render: (i) => i.version ?? '—' },
                { key: 'size', label: 'Tamaño', value: (i) => i.size, numeric: true, filter: false, render: (i) => <span className="small">{fmtBytes(i.size)}</span> },
                { key: 'created', label: 'Creada', value: (i) => i.created, filter: false, render: (i) => <span className="small">{fmtDate(new Date(i.created * 1000).toISOString())}</span> },
              ]} />
          )}
        </div>
      )}
      {rm && <Confirm title={`Eliminar contenedor ${rm.name}`} danger confirmLabel="Eliminar" text="El contenedor se elimina (los volúmenes se conservan). Un nuevo deploy o 'Iniciar' lo vuelve a crear."
        onConfirm={() => act(rm, 'remove')} onClose={() => setRm(null)} />}
    </>
  );
}
