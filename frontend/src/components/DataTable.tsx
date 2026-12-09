import { ReactNode, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Filter, Search, X } from 'lucide-react';

/**
 * Tabla de listados con búsqueda, filtros por columna y orden (clic en el encabezado: ascendente → descendente → sin orden).
 * Trabaja sobre las filas que ya trajo la pantalla (no pide nada al servidor).
 *
 * Cada columna puede dar:
 *  - value: el valor con el que se ordena, se busca y se filtra (número, texto o fecha ISO). Sin value, la columna no se ordena ni filtra.
 *  - render: cómo se muestra (por defecto, el value).
 *  - filter: 'text' (contiene, por defecto), 'select' (lista con los valores que aparecen) o false.
 */
export interface Column<T> {
  key: string;
  label: ReactNode;
  value?: (row: T) => string | number | null | undefined;
  render?: (row: T) => ReactNode;
  sortable?: boolean;
  filter?: 'text' | 'select' | false;
  numeric?: boolean;
  className?: string;
  /** Texto del encabezado para el filtro y los títulos, si label no es texto. */
  title?: string;
}

type Dir = 'asc' | 'desc';

const norm = (v: unknown) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Compara dos valores: números como números, el resto como texto (con números dentro ordenados bien: "v2" < "v10"). Vacíos al final. */
export function compareValues(a: unknown, b: unknown): number {
  const ea = a === null || a === undefined || a === '';
  const eb = b === null || b === undefined || b === '';
  if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), 'es', { numeric: true, sensitivity: 'base' });
}

export default function DataTable<T>({ rows, columns, rowKey, onRowClick, rowClassName, searchPlaceholder, initialSort, toolbar, empty, compact }: {
  rows: T[];
  columns: Column<T>[];
  rowKey: (row: T, i: number) => string;
  onRowClick?: (row: T) => void;
  rowClassName?: (row: T) => string | undefined;
  searchPlaceholder?: string;
  initialSort?: { key: string; dir: Dir };
  toolbar?: ReactNode;
  empty?: ReactNode;
  compact?: boolean;
}) {
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<{ key: string; dir: Dir } | null>(initialSort ?? null);
  const [showFilters, setShowFilters] = useState(false);
  const [filters, setFilters] = useState<Record<string, string>>({});

  const byKey = useMemo(() => new Map(columns.map((c) => [c.key, c])), [columns]);
  const filterable = columns.filter((c) => c.value && c.filter !== false);
  const options = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const c of filterable) {
      if (c.filter !== 'select') continue;
      out[c.key] = [...new Set(rows.map((r) => String(c.value!(r) ?? '')).filter(Boolean))].sort((a, b) => compareValues(a, b));
    }
    return out;
  }, [rows, columns]); // eslint-disable-line react-hooks/exhaustive-deps

  const visible = useMemo(() => {
    const s = norm(search.trim());
    const active = Object.entries(filters).filter(([, v]) => v !== '');
    let out = rows.filter((r) => {
      if (s && !columns.some((c) => c.value && norm(c.value(r)).includes(s))) return false;
      for (const [key, v] of active) {
        const c = byKey.get(key);
        if (!c?.value) continue;
        const val = c.value(r);
        if (c.filter === 'select' ? String(val ?? '') !== v : !norm(val).includes(norm(v))) return false;
      }
      return true;
    });
    const sc = sort && byKey.get(sort.key);
    if (sc?.value) {
      const f = sc.value;
      out = [...out].sort((a, b) => (sort!.dir === 'asc' ? 1 : -1) * compareValues(f(a), f(b)));
    }
    return out;
  }, [rows, columns, byKey, search, filters, sort]);

  const nFilters = Object.values(filters).filter((v) => v !== '').length;
  const toggleSort = (c: Column<T>) => {
    if (!c.value || c.sortable === false) return;
    setSort((s) => (s?.key !== c.key ? { key: c.key, dir: 'asc' } : s.dir === 'asc' ? { key: c.key, dir: 'desc' } : null));
  };
  const clear = () => { setFilters({}); setSearch(''); };

  return (
    <div className="dt">
      <div className="dt-toolbar">
        <div className="dt-search"><Search size={14} /><input className="input" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={searchPlaceholder ?? 'Buscar'} /></div>
        {!!filterable.length && (
          <button className={`btn sm ${showFilters || nFilters ? 'primary' : 'outline'}`} onClick={() => setShowFilters(!showFilters)}>
            <Filter size={13} />Filtros{nFilters ? ` (${nFilters})` : ''}
          </button>
        )}
        {(nFilters > 0 || search) && <button className="btn sm ghost" onClick={clear}><X size={13} />Limpiar</button>}
        <span className="muted small">{visible.length === rows.length ? `${rows.length} ${rows.length === 1 ? 'fila' : 'filas'}` : `${visible.length} de ${rows.length}`}</span>
        {toolbar && <div className="right row" style={{ gap: 8 }}>{toolbar}</div>}
      </div>
      <div className="table-wrap"><table className={`table ${compact ? 'compact' : ''}`}>
        <thead>
          <tr>{columns.map((c) => {
            const sortable = !!c.value && c.sortable !== false;
            const active = sort?.key === c.key;
            return (
              <th key={c.key} className={`${sortable ? 'sortable' : ''} ${c.numeric ? 'num' : ''} ${c.className ?? ''}`} onClick={() => toggleSort(c)}
                title={sortable ? `Ordenar por ${c.title ?? (typeof c.label === 'string' ? c.label : c.key)}` : undefined}
                aria-sort={active ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
                <span className="th-in">{c.label}{sortable && (active ? (sort!.dir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />) : <ArrowUpDown size={11} className="idle" />)}</span>
              </th>
            );
          })}</tr>
          {showFilters && (
            <tr className="dt-filters">{columns.map((c) => (
              <th key={c.key}>
                {c.value && c.filter !== false && (c.filter === 'select' ? (
                  <select className="input" value={filters[c.key] ?? ''} onChange={(e) => setFilters({ ...filters, [c.key]: e.target.value })}>
                    <option value="">Todos</option>
                    {(options[c.key] ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
                  </select>
                ) : (
                  <input className="input" value={filters[c.key] ?? ''} placeholder="Contiene…" onChange={(e) => setFilters({ ...filters, [c.key]: e.target.value })} />
                ))}
              </th>
            ))}</tr>
          )}
        </thead>
        <tbody>
          {visible.map((r, i) => (
            <tr key={rowKey(r, i)} className={`${onRowClick ? 'click' : ''} ${rowClassName?.(r) ?? ''}`} onClick={onRowClick ? () => onRowClick(r) : undefined}>
              {columns.map((c) => <td key={c.key} className={`${c.numeric ? 'num' : ''} ${c.className ?? ''}`}>{c.render ? c.render(r) : String(c.value?.(r) ?? '—')}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {!visible.length && <div className="dt-empty">{rows.length ? 'Ninguna fila coincide con la búsqueda o los filtros.' : empty ?? 'Sin datos.'}</div>}
      </div>
    </div>
  );
}
