/**
 * Docker Hub from the phone: search images, list tags (with architectures),
 * and read an image's exposed ports, volumes and default env on the server
 * (after pulling it) to pre-fill the run form.
 */
import { runShell, shq } from './agent';
import { tr } from './i18n';
import { runJob, type JobProgress } from './jobs';
import type { PortMap, VolumeMap } from './docker-run';
import type { Server } from './servers';

const HUB = 'https://hub.docker.com/v2';

export type HubRepo = {
  /** "nginx" for official images, "owner/name" otherwise. */
  name: string;
  description: string;
  stars: number;
  /** As Docker Hub shows it: "1B+", "500K+". */
  pulls: string;
  official: boolean;
  verified: boolean;
};

export type HubTag = {
  name: string;
  updated: number;
  /** Compressed size for the first image, bytes. */
  size: number;
  /** "amd64", "arm64", "arm/v7"… */
  arches: string[];
};

async function getJson<T>(url: string): Promise<T> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    if (r.status === 429)
      throw new Error(
        tr(
          'Docker Hub просит подождать — повторите через минуту',
          'Docker Hub asks to wait — try again in a minute',
        ),
      );
    if (!r.ok) throw new Error(`Docker Hub: HTTP ${r.status}`);
    return (await r.json()) as T;
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError')
      throw new Error(tr('Docker Hub не ответил', 'Docker Hub did not respond'));
    throw e;
  } finally {
    clearTimeout(t);
  }
}

export type HubFilter = 'all' | 'official' | 'verified';

export const HUB_PAGE = 30;
/** Docker Hub serves the first 1000 results of a search. */
export const HUB_MAX = 1000;

/**
 * Docker Hub search as on the website: popular images when the query is
 * empty, page by page (offset `from`).
 */
export async function searchHub(
  query: string,
  from = 0,
  filter: HubFilter = 'all',
): Promise<{ repos: HubRepo[]; total: number; more: boolean; next: number }> {
  const badge =
    filter === 'official'
      ? '&badges=official'
      : filter === 'verified'
        ? '&badges=verified_publisher'
        : '';
  const repos: HubRepo[] = [];
  let total = 0;
  let next = from;
  let more = next < HUB_MAX;
  // Docker Hub mixes in non-image entries (hardened images, extensions): keep
  // fetching until there is a screenful of images.
  for (let i = 0; i < 4 && more && repos.length < 20; i++) {
    const size = Math.min(HUB_PAGE, HUB_MAX - next);
    const data = await getJson<{
      total: number;
      results: {
        id: string;
        type: string;
        badge?: string;
        short_description?: string;
        star_count?: number;
        pull_count?: string;
      }[];
    }>(
      `https://hub.docker.com/api/search/v4?query=${encodeURIComponent(query.trim())}&from=${next}&size=${size}&sort=pull_count&order=desc${badge}`,
    );
    const results = data.results ?? [];
    total = data.total ?? 0;
    next += size;
    more = results.length === size && next < Math.min(total, HUB_MAX);
    for (const r of results)
      if (r.type === 'image')
        repos.push({
          name: r.id.replace(/^library\//, ''),
          description: r.short_description ?? '',
          stars: r.star_count ?? 0,
          pulls: r.pull_count ?? '',
          official: r.badge === 'official',
          verified: r.badge === 'verified_publisher',
        });
  }
  return { repos, total, more, next };
}

const repoPath = (name: string) => (name.includes('/') ? name : `library/${name}`);

/** Newest tags first, optionally filtered by name. */
export async function hubTags(name: string, filter = ''): Promise<HubTag[]> {
  const data = await getJson<{
    results: {
      name: string;
      last_updated: string;
      full_size?: number;
      images?: { architecture: string; variant?: string | null; os: string; size?: number }[];
    }[];
  }>(
    `${HUB}/repositories/${repoPath(name)}/tags?page_size=50&ordering=last_updated${filter.trim() ? `&name=${encodeURIComponent(filter.trim())}` : ''}`,
  );
  return data.results.map((t) => ({
    name: t.name,
    updated: Date.parse(t.last_updated) || 0,
    size: t.full_size ?? t.images?.[0]?.size ?? 0,
    arches: [
      ...new Set(
        (t.images ?? [])
          .filter((i) => i.os === 'linux' || i.os === 'windows')
          .map((i) => (i.variant ? `${i.architecture}/${i.variant}` : i.architecture)),
      ),
    ],
  }));
}

/** Docker's arch names for the server's (`uname -m`-style) arch. */
export function dockerArch(arch?: string) {
  switch (arch) {
    case 'amd64':
    case 'x86_64':
      return ['amd64'];
    case 'arm64':
    case 'aarch64':
      return ['arm64', 'arm64/v8'];
    case 'armv7':
    case 'armv7l':
      return ['arm/v7', 'arm'];
    case 'armv6':
    case 'armv6l':
      return ['arm/v6'];
    case '386':
    case 'i686':
      return ['386'];
    default:
      return [];
  }
}

/** The tag has an image for this server (unknown arch or tag info → true). */
export function fitsServer(tag: HubTag, arch?: string) {
  const want = dockerArch(arch);
  if (!want.length || !tag.arches.length) return true;
  return tag.arches.some((a) => want.includes(a) || want.includes(a.split('/')[0]));
}

export const hubPage = (name: string) =>
  name.includes('/') ? `https://hub.docker.com/r/${name}` : `https://hub.docker.com/_/${name}`;

export function formatCount(n: number) {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
  return String(n);
}

// ---------- defaults from the image ----------

export type ImageDefaults = {
  ports: PortMap[];
  volumes: VolumeMap[];
  env: { key: string; value: string }[];
  user?: string;
};

/** Pulls the image (with progress) and reads ExposedPorts, Volumes and Env from its config. */
export async function imageDefaults(
  server: Server,
  image: string,
  containerName: string,
  onProgress?: (p: JobProgress) => void,
): Promise<ImageDefaults> {
  const img = image.trim();
  if (!/^[a-z0-9][a-z0-9._\-/:@]*$/i.test(img))
    throw new Error(tr('Укажите образ', 'Enter an image'));
  const job = await runJob(
    server,
    tr(`Загрузка ${img}`, `Pull ${img}`),
    `echo "==> ${tr('Загрузка образа', 'Pulling the image')}"\ndocker pull ${shq(img)} 2>&1 | grep -vE ': (Waiting|Downloading|Extracting|Verifying|Pull complete|Download complete|Already exists)' || docker image inspect ${shq(img)} >/dev/null 2>&1 || exit 1`,
    onProgress,
    { maxMinutes: 20 },
  );
  if (job.rc !== 0)
    throw new Error(
      job.lines
        .filter((l) => !l.startsWith('==> '))
        .slice(-4)
        .join('\n') || tr('Образ не скачался', 'The image did not download'),
    );
  const r = await runShell(server, `docker image inspect ${shq(img)} 2>&1`, { root: true });
  let cfg: {
    ExposedPorts?: Record<string, object>;
    Volumes?: Record<string, object>;
    Env?: string[];
    User?: string;
  };
  try {
    cfg = (JSON.parse(r.stdout) as { Config?: typeof cfg }[])[0]?.Config ?? {};
  } catch {
    throw new Error(
      r.stdout.trim().split('\n').slice(-2).join('\n') ||
        tr('Не удалось прочитать образ', 'Could not read the image'),
    );
  }
  const base = (containerName || img.split('/').pop()!.split(':')[0]).replace(
    /[^a-zA-Z0-9_.-]/g,
    '-',
  );
  const ports: PortMap[] = Object.keys(cfg.ExposedPorts ?? {}).map((k) => {
    const [port, proto] = k.split('/');
    return { host: port, container: port, proto: proto === 'udp' ? 'udp' : 'tcp', ip: '' };
  });
  const vols = Object.keys(cfg.Volumes ?? {});
  const volumes: VolumeMap[] = vols.map((target) => ({
    source: `${base}${
      vols.length > 1
        ? `-${target
            .replace(/^\/+/, '')
            .replace(/[^a-zA-Z0-9]+/g, '-')
            .replace(/-+$/, '')}`
        : '-data'
    }`,
    target,
    ro: false,
  }));
  // Env the image sets for itself (PATH, versions) is noise; keep only obvious settings.
  const env = (cfg.Env ?? [])
    .map((e) => {
      const i = e.indexOf('=');
      return { key: e.slice(0, i), value: e.slice(i + 1) };
    })
    .filter(
      (e) =>
        e.key &&
        !/^(PATH|HOME|LANG|LC_|TERM|HOSTNAME|GPG_KEY|PYTHON_|NODE_VERSION|YARN_VERSION|GOLANG_VERSION|JAVA_|.*_VERSION$|.*_SHA256$|.*_URL$|.*_DOWNLOAD)/.test(
          e.key,
        ),
    );
  return { ports, volumes, env, user: cfg.User || undefined };
}
