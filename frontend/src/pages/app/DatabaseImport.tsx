import { useState } from 'react';
import { ArrowRightLeft, Download, FileUp, Upload } from 'lucide-react';
import { api, ENV_LABEL, fmtBytes, fmtDate, uploadForm } from '../../api/client';
import { Field, Modal, Spinner, useData, useToast } from '../../components/ui';

/**
 * Importar datos a la base del ambiente (archivo, otra aplicación o un backup) y descargar una copia.
 * Ver backend/src/services/dbImport.ts: antes de importar se hace un backup automático y todo corre en una transacción.
 */
type Source = 'file' | 'app' | 'backup';

export function DatabaseImportCard({ app, env, onDone }: { app: any; env: any; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="card stack">
      <div className="card-title">
        <div><h3 className="row"><ArrowRightLeft size={16} />Importar y exportar datos</h3>
          <p className="muted small" style={{ margin: '4px 0 0' }}>Pase datos de otra aplicación o de un archivo a esta base, o descargue una copia para llevarla a otro lado.</p></div>
      </div>
      <div className="row">
        <button className="btn primary" onClick={() => setOpen(true)}><Upload size={14} />Importar datos…</button>
        <a className="btn outline" href={`/api/applications/${app.id}/database/export?environment=${env.name}`}><Download size={14} />Descargar copia (.dump)</a>
        <a className="btn outline" href={`/api/applications/${app.id}/database/export?environment=${env.name}&format=plain`}><Download size={14} />Descargar como SQL</a>
      </div>
      <p className="muted small" style={{ margin: 0 }}>
        El <b>.dump</b> es el formato para importar en otra base de AppHub; el <b>.sql</b> es texto legible, útil para revisar o para otras herramientas.
      </p>
      {open && <ImportModal app={app} env={env} onClose={() => setOpen(false)} onDone={() => { setOpen(false); onDone(); }} />}
    </div>
  );
}

function ImportModal({ app, env, onClose, onDone }: { app: any; env: any; onClose: () => void; onDone: () => void }) {
  const [source, setSource] = useState<Source>('app');
  const [mode, setMode] = useState<'replace' | 'append'>('replace');
  const [file, setFile] = useState<File | null>(null);
  const [srcDb, setSrcDb] = useState('');
  const [backupId, setBackupId] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const { data: sources } = useData<{ databases: any[]; backups: any[] }>(() => api(`/applications/${app.id}/database/import-sources`, { query: { environment: env.name } }), [app.id, env.name]);

  const ready = (source === 'file' ? !!file : source === 'app' ? !!srcDb : !!backupId) && (mode === 'append' || confirm === app.slug);
  const go = async () => {
    setBusy(true); setError(null); setProgress(null);
    try {
      const common = { environment: env.name, mode, confirm: mode === 'replace' ? confirm : '' };
      let r: any;
      if (source === 'file') {
        const fd = new FormData();
        for (const [k, v] of Object.entries({ ...common, source })) fd.append(k, v);
        fd.append('file', file!);
        r = await uploadForm(`/applications/${app.id}/database/import`, fd, setProgress);
      } else if (source === 'app') {
        const [sourceApplicationId, sourceEnvironment] = srcDb.split('|');
        r = await api(`/applications/${app.id}/database/import`, { body: { ...common, source, sourceApplicationId, sourceEnvironment } });
      } else {
        r = await api(`/applications/${app.id}/database/import`, { body: { ...common, source, backupId } });
      }
      toast(`Datos importados (${fmtBytes(r.sizeBytes)}). Se guardó un backup previo de la base por las dudas.`);
      onDone();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false); setProgress(null);
    }
  };

  return (
    <Modal size="lg" title={`Importar datos a ${app.name} — ${ENV_LABEL[env.name]}`} onClose={busy ? () => undefined : onClose}
      footer={<><button className="btn outline" disabled={busy} onClick={onClose}>Cancelar</button>
        <button className={`btn ${mode === 'replace' ? 'danger' : 'primary'}`} disabled={!ready || busy} onClick={go}>
          {busy ? <span className="spinner" /> : <Upload size={14} />}{busy ? (progress !== null && progress < 100 ? `Subiendo ${progress}%` : 'Importando…') : 'Importar'}
        </button></>}>
      <div className="stack" style={{ gap: 16 }}>
        <div className="seg">
          {([['app', 'Desde otra aplicación'], ['file', 'Desde un archivo'], ['backup', 'Desde un backup']] as [Source, string][]).map(([k, l]) => (
            <button key={k} className={source === k ? 'active' : ''} disabled={busy} onClick={() => setSource(k)}>{l}</button>
          ))}
        </div>

        {source === 'app' && (!sources ? <Spinner /> : !sources.databases.length
          ? <div className="alert info"><span>No hay otras bases de datos que pueda ver.</span></div>
          : <Field label="Base de origen" hint="Se copia su contenido en este momento (pg_dump). La base de origen no se modifica.">
              <select className="input" value={srcDb} onChange={(e) => setSrcDb(e.target.value)}>
                <option value="">Elegir…</option>
                {sources.databases.map((d) => <option key={`${d.application_id}|${d.environment}`} value={`${d.application_id}|${d.environment}`}>
                  {d.application_name} — {ENV_LABEL[d.environment] ?? d.environment} ({d.database_name}, PostgreSQL {d.engine_version}){d.status !== 'running' ? ' · detenida' : ''}
                </option>)}
              </select>
            </Field>)}

        {source === 'file' && (
          <Field label="Archivo" hint={<>Copia de PostgreSQL: <code>.dump</code> / <code>.backup</code> (pg_dump -Fc), <code>.tar</code> o <code>.sql</code>, también comprimidos en <code>.gz</code>. Los dueños y permisos del archivo se ignoran.</>}>
            <label className="btn outline" style={{ justifyContent: 'flex-start' }}>
              <FileUp size={14} />{file ? `${file.name} (${fmtBytes(file.size)})` : 'Elegir archivo…'}
              <input type="file" hidden accept=".dump,.backup,.sql,.tar,.gz,.pgdump" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            </label>
          </Field>
        )}

        {source === 'backup' && (!sources ? <Spinner /> : !sources.backups.length
          ? <div className="alert info"><span>No hay backups de bases de datos disponibles.</span></div>
          : <Field label="Backup" hint="Backups de base de datos de cualquier aplicación que pueda ver.">
              <select className="input" value={backupId} onChange={(e) => setBackupId(e.target.value)}>
                <option value="">Elegir…</option>
                {sources.backups.map((b) => <option key={b.id} value={b.id}>
                  {fmtDate(b.created_at)} — {b.application_name} {b.environment ? `(${ENV_LABEL[b.environment] ?? b.environment})` : ''} · {fmtBytes(b.size_bytes)}{b.notes ? ` · ${b.notes}` : ''}
                </option>)}
              </select>
            </Field>)}

        <div className="stack" style={{ gap: 8 }}>
          <b>Qué hacer con los datos actuales</b>
          <label className="row" style={{ gap: 8, cursor: 'pointer', alignItems: 'flex-start', flexWrap: 'nowrap' }}>
            <input type="radio" checked={mode === 'replace'} onChange={() => setMode('replace')} style={{ marginTop: 3 }} />
            <span><b>Reemplazar</b> — se borran todas las tablas de esta base y quedan sólo los datos importados. Es lo habitual para pasar una base de un proyecto a otro.</span>
          </label>
          <label className="row" style={{ gap: 8, cursor: 'pointer', alignItems: 'flex-start', flexWrap: 'nowrap' }}>
            <input type="radio" checked={mode === 'append'} onChange={() => setMode('append')} style={{ marginTop: 3 }} />
            <span><b>Agregar</b> — se ejecuta sobre lo que ya hay. Si una tabla o un registro ya existe, el import falla y no se cambia nada.</span>
          </label>
        </div>

        {mode === 'replace' && (
          <Field label={<span>Para confirmar escriba <code>{app.slug}</code></span>}>
            <input className="input mono" value={confirm} onChange={(e) => setConfirm(e.target.value)} disabled={busy} />
          </Field>
        )}

        <div className={`alert ${env.name === 'production' ? 'warn' : 'info'}`}><span>
          Antes de importar se hace un <b>backup automático</b> de esta base (queda en la pestaña Backups). El import corre en una sola transacción:
          si algo falla, la base queda exactamente como estaba.{env.name === 'production' ? ' Está por modificar datos de Producción.' : ''}
        </span></div>
        {error && <div className="alert err"><span>{error}</span></div>}
      </div>
    </Modal>
  );
}
