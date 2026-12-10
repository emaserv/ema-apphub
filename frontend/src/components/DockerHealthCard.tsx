import { useNavigate } from 'react-router';
import { AlertTriangle, CheckCircle2, Container, HeartPulse } from 'lucide-react';
import { api, fmtBytes } from '../api/client';
import { useData } from './ui';

/** Tablero: salud general de Docker (motor, contenedores por estado, problemas y espacio). Datos de GET /docker/health. */
export default function DockerHealthCard() {
  const { data: h, error } = useData<any>(() => api('/docker/health'), [], 30000);
  const nav = useNavigate();
  if (error) return null;
  if (!h) return <div className="card"><div className="card-title"><h3 className="row"><HeartPulse size={17} />Salud de Docker</h3></div><span className="muted small">Consultando…</span></div>;
  if (!h.online) {
    return (
      <div className="card stack" style={{ marginBottom: 16 }}>
        <div className="card-title"><h3 className="row"><HeartPulse size={17} />Salud de Docker</h3><span className="badge err">Sin conexión</span></div>
        <div className="alert err"><AlertTriangle size={16} /><span>No hay conexión con el daemon Docker: no se pueden desplegar ni operar aplicaciones. {h.error}</span></div>
      </div>
    );
  }
  const c = h.containers;
  const bad = c.unhealthy + c.restarting + c.failed;
  const status = bad ? (c.restarting || c.unhealthy ? 'err' : 'warn') : 'ok';
  const d = h.disk;
  const item = (l: string, v: React.ReactNode, detail?: React.ReactNode, cls = '') => (
    <div className="dh-item"><div className="l">{l}</div><div className={`v ${cls}`}>{v}</div>{detail && <div className="d">{detail}</div>}</div>
  );

  return (
    <div className="card stack" style={{ marginBottom: 16 }}>
      <div className="card-title">
        <div><h3 className="row"><HeartPulse size={17} />Salud de Docker</h3>
          <p className="muted small" style={{ margin: '4px 0 0' }}>Docker {h.engine.version} · {h.engine.os} · {h.engine.cpus} CPU · {fmtBytes(h.engine.memTotal)} RAM · respuesta {h.latencyMs} ms</p></div>
        {status === 'ok'
          ? <span className="badge ok"><CheckCircle2 size={12} />Todo en orden</span>
          : <span className={`badge ${status}`}><AlertTriangle size={12} />{bad} {bad === 1 ? 'contenedor con problemas' : 'contenedores con problemas'}</span>}
      </div>
      <div className="dh-grid">
        {item('En ejecución', <>{c.running}<span className="muted" style={{ fontSize: 15 }}>/{c.total}</span></>, `${h.managed.running}/${h.managed.total} de AppHub`, 'ok')}
        {item('Detenidos', c.stopped, c.paused ? `${c.paused} en pausa` : c.created ? `${c.created} creados sin iniciar` : 'Incluye los de otros programas')}
        {item('Health check fallando', c.unhealthy, c.starting ? `${c.starting} arrancando` : 'Contenedores "unhealthy"', c.unhealthy ? 'err' : '')}
        {item('Reiniciándose', c.restarting, 'Se caen y Docker los relanza', c.restarting ? 'err' : '')}
        {item('Terminaron con error', c.failed, 'Código de salida distinto de 0', c.failed ? 'warn' : '')}
        {d && item('Imágenes', fmtBytes(d.images.bytes), `${d.images.count} imágenes · ${d.images.unused} sin uso (${fmtBytes(d.images.unusedBytes)})`)}
        {d && item('Volúmenes', fmtBytes(d.volumes.bytes), `${d.volumes.count} volúmenes${d.volumes.unused ? ` · ${d.volumes.unused} sin uso` : ''}`)}
        {d && item('Caché de build', fmtBytes(d.buildCacheBytes), `Capas escritas por contenedores: ${fmtBytes(d.containersBytes)}`)}
      </div>
      {h.problems.length > 0 && (
        <div className="table-wrap"><table className="table compact">
          <thead><tr><th>Contenedor</th><th>Aplicación</th><th>Problema</th><th>Estado de Docker</th></tr></thead>
          <tbody>{h.problems.map((p: any) => (
            <tr key={p.name} className={p.managed ? 'click' : ''} onClick={p.managed ? () => nav('/docker') : undefined}>
              <td className="mono small"><b>{p.name}</b></td>
              <td className="small">{p.app ? `${p.app} · ${p.environment}${p.service === 'db' ? ' (base)' : ''}` : <span className="muted">fuera de AppHub</span>}</td>
              <td><span className={`badge ${p.state === 'running' || p.state === 'restarting' ? 'err' : 'warn'}`}>{p.reason}</span></td>
              <td className="muted small">{p.status}</td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
      {h.engine.warnings.length > 0 && (
        <div className="alert warn"><span><b>Advertencias del motor:</b> {h.engine.warnings.join(' · ')}</span></div>
      )}
      <div className="row"><button className="btn sm outline" onClick={() => nav('/docker')}><Container size={13} />Ver contenedores e imágenes</button></div>
    </div>
  );
}
