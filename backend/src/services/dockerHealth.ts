import { docker } from './docker';

/**
 * Salud general de Docker para el tablero: estado del motor, contenedores por estado (incluidos los que no son de AppHub),
 * los que tienen problemas y el espacio que ocupan imágenes, volúmenes y caché de build.
 */

export interface ContainerLite { Names?: string[]; State: string; Status: string; Labels?: Record<string, string> }

export interface Problem { name: string; state: string; status: string; reason: string; app?: string; environment?: string; service?: string; managed: boolean }

/** Clasifica contenedores (función pura: la usan los tests). */
export function summarizeContainers(list: ContainerLite[]) {
  const c = { total: list.length, running: 0, paused: 0, stopped: 0, restarting: 0, unhealthy: 0, starting: 0, failed: 0, created: 0 };
  const problems: Problem[] = [];
  for (const x of list) {
    const status = x.Status ?? '';
    const labels = x.Labels ?? {};
    let reason: string | null = null;
    if (x.State === 'running') {
      c.running++;
      if (/\(unhealthy\)/.test(status)) { c.unhealthy++; reason = 'Health check fallando'; }
      else if (/\(health: starting\)/.test(status)) c.starting++;
    } else if (x.State === 'paused') c.paused++;
    else if (x.State === 'restarting') { c.restarting++; reason = 'Se reinicia en bucle'; }
    else if (x.State === 'created') c.created++;
    else if (x.State === 'dead') { c.stopped++; c.failed++; reason = 'Contenedor muerto (dead)'; }
    else {
      c.stopped++;
      const code = /Exited \((\d+)\)/.exec(status)?.[1];
      // 137 = detenido con kill (docker stop que no respondió / falta de memoria); 0 = terminó bien o se detuvo a propósito
      if (code && code !== '0' && code !== '143') { c.failed++; reason = code === '137' ? 'Terminó por falta de memoria o forzado (137)' : `Terminó con error (código ${code})`; }
    }
    if (reason) {
      problems.push({
        name: x.Names?.[0]?.replace(/^\//, '') ?? '?', state: x.State, status, reason,
        app: labels['ema.app'], environment: labels['ema.env'], service: labels['ema.service'], managed: labels['ema.managed'] === 'true',
      });
    }
  }
  return { counts: c, problems };
}

/** Espacio en disco de Docker (docker system df). Es lento con muchas imágenes: se guarda 60 s. */
let dfCache: { at: number; value: any } | null = null;
async function diskUsage() {
  if (dfCache && Date.now() - dfCache.at < 60_000) return dfCache.value;
  const df: any = await Promise.race([docker.df(), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 15_000))]);
  const images = (df.Images ?? []) as any[];
  const volumes = (df.Volumes ?? []) as any[];
  const value = {
    images: { count: images.length, bytes: sum(images.map((i) => i.Size)), unused: images.filter((i) => !i.Containers).length,
      unusedBytes: sum(images.filter((i) => !i.Containers).map((i) => i.Size)) },
    volumes: { count: volumes.length, bytes: sum(volumes.map((v) => (v.UsageData?.Size ?? 0) > 0 ? v.UsageData.Size : 0)),
      unused: volumes.filter((v) => v.UsageData?.RefCount === 0).length },
    containersBytes: sum(((df.Containers ?? []) as any[]).map((c) => c.SizeRw ?? 0)),
    buildCacheBytes: sum(((df.BuildCache ?? []) as any[]).map((b) => b.Size ?? 0)),
  };
  dfCache = { at: Date.now(), value };
  return value;
}
const sum = (xs: (number | undefined | null)[]) => xs.reduce<number>((s, x) => s + (Number(x) > 0 ? Number(x) : 0), 0);

/**
 * `slugs`: aplicaciones que ve el usuario (null = todas). Los contenedores con problemas que no son de sus aplicaciones
 * no se listan (sí cuentan en los totales del motor, que no dicen de quién son).
 */
export async function dockerHealth(slugs: Set<string> | null) {
  const t0 = Date.now();
  try { await docker.ping(); } catch (e: any) {
    return { online: false, error: e?.message ?? 'Sin conexión con el daemon Docker' };
  }
  const latencyMs = Date.now() - t0;
  const [info, list, disk] = await Promise.all([
    docker.info() as Promise<any>,
    docker.listContainers({ all: true }) as Promise<ContainerLite[]>,
    diskUsage().catch(() => null),
  ]);
  const { counts, problems } = summarizeContainers(list);
  const managed = list.filter((x) => x.Labels?.['ema.managed'] === 'true');
  return {
    online: true, latencyMs,
    engine: {
      version: info.ServerVersion, os: info.OperatingSystem, kernel: info.KernelVersion, arch: info.Architecture,
      cpus: info.NCPU, memTotal: info.MemTotal, storageDriver: info.Driver, rootDir: info.DockerRootDir,
      warnings: (info.Warnings ?? []).filter(Boolean).slice(0, 10) as string[],
    },
    containers: counts,
    managed: { total: managed.length, running: managed.filter((x) => x.State === 'running').length },
    problems: problems.filter((p) => !slugs || (p.managed && p.app && slugs.has(p.app))).slice(0, 20),
    disk,
  };
}
