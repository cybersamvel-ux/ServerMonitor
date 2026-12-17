/**
 * Backups watched by the agent (0.2.9+): each is an alert rule
 * "backup_age" whose target is "file:/path" (newest mtime of a file or of a
 * folder's entries) or "unit:name.service" (last successful run). The app
 * also suggests candidates it finds on the server.
 */
import { base64Encode, runAgent } from './agent';
import { logged } from './action-log';
import { newRuleId, type AlertRule } from './alerts';
import type { Server } from './servers';

export type BackupStatus = {
  id: string;
  name: string;
  target: string;
  enabled: boolean;
  hours: number;
  /** unix sec; 0 = never. */
  last: number;
  detail?: string;
};

export type Candidate = { target: string; name: string; why: string };

export const DETECT_COMMAND = String.raw`export LC_ALL=C
# systemd services and timers that look like backups
systemctl list-unit-files --type=service --type=timer --no-legend --plain 2>/dev/null | awk '{print $1}' | grep -Ei 'backup|restic|borg|duplicity|kopia|rsnapshot|pgbackrest|bacula|rclone|autorestic|borgmatic' | grep -v '@' | sed 's/^/U /'
# restic and borg repositories, backup folders
for base in /backup /backups /srv /mnt /var/backups /home /opt /data; do
  [ -d "$base" ] || continue
  find "$base" -maxdepth 4 \( -name snapshots -path '*/snapshots' -o -name README \) 2>/dev/null | head -n 50 | while read -r f; do
    d=$(dirname "$f")
    if [ "$(basename "$f")" = snapshots ] && [ -f "$d/config" ]; then echo "R restic $d/snapshots"; fi
    if [ "$(basename "$f")" = README ] && grep -q 'Borg Backup repository' "$f" 2>/dev/null; then echo "R borg $d"; fi
  done
done
for d in /backup /backups /var/backups/mysql /var/backups/postgresql /var/backups/db /srv/backup /srv/backups; do [ -d "$d" ] && echo "F $d"; done
# cron lines mentioning a backup tool
cat /etc/crontab /etc/cron.d/* 2>/dev/null | grep -vE '^\s*#' | grep -Ei 'restic|borg|backup|duplicity|rclone|mysqldump|pg_dump' | head -n 10 | sed 's/^/C /'
for u in $(cut -d: -f1 /etc/passwd); do crontab -l -u "$u" 2>/dev/null | grep -vE '^\s*#' | grep -Ei 'restic|borg|backup|duplicity|rclone|mysqldump|pg_dump' | head -n 5 | sed "s/^/C /"; done
echo __DETECT_OK__`;

export function parseCandidates(
  stdout: string,
  existing: string[],
): { found: Candidate[]; cron: string[] } {
  const found: Candidate[] = [];
  const cron: string[] = [];
  const add = (c: Candidate) => {
    if (!existing.includes(c.target) && !found.some((f) => f.target === c.target)) found.push(c);
  };
  for (const line of stdout.split('\n')) {
    const [tag, ...rest] = line.split(' ');
    const v = rest.join(' ').trim();
    if (!v) continue;
    if (tag === 'U') {
      // A timer starts a service of the same name: watch the service's result.
      const svc = v.replace(/\.timer$/, '.service');
      add({ target: `unit:${svc}`, name: svc.replace(/\.service$/, ''), why: 'сервис systemd' });
    } else if (tag === 'R') {
      const [kind, ...p] = rest;
      const path = p.join(' ');
      add({
        target: `file:${path}`,
        name: `${kind} ${path.replace(/\/snapshots$/, '')}`,
        why: kind === 'restic' ? 'репозиторий restic' : 'репозиторий Borg',
      });
    } else if (tag === 'F') add({ target: `file:${v}`, name: v, why: 'папка бэкапов' });
    else if (tag === 'C') cron.push(v);
  }
  return { found, cron };
}

export function backupStatus(server: Server) {
  return runAgent<{ now: number; backups: BackupStatus[] }>(server, ['backups', 'status'], {
    root: true,
  });
}

async function updateRules(server: Server, change: (rules: AlertRule[]) => AlertRule[]) {
  const cur = await runAgent<{ rules: AlertRule[] }>(server, ['alerts', 'get'], { root: true });
  const rules = change(cur.rules);
  await runAgent(server, ['alerts', 'set', base64Encode(JSON.stringify({ rules }))], {
    root: true,
  });
}

export function addBackup(server: Server, name: string, target: string, hours: number) {
  if (!/^(file:\/.+|unit:[\w@.:-]+)$/.test(target))
    throw new Error('Укажите путь (начинается с /) или сервис');
  return logged(server, `Бэкап под присмотром: ${name}`, () =>
    updateRules(server, (rules) => [
      ...rules,
      {
        id: newRuleId(),
        name: name.trim().slice(0, 100) || target,
        enabled: true,
        metric: 'backup_age',
        op: '>',
        threshold: hours,
        forSeconds: 0,
        target,
      },
    ]),
  );
}

export function changeBackup(
  server: Server,
  id: string,
  patch: Partial<Pick<AlertRule, 'enabled' | 'threshold' | 'name'>>,
) {
  return logged(server, 'Бэкап: изменены настройки', () =>
    updateRules(server, (rules) => rules.map((r) => (r.id === id ? { ...r, ...patch } : r))),
  );
}

export function removeBackup(server: Server, id: string) {
  return logged(server, 'Бэкап снят с присмотра', () =>
    updateRules(server, (rules) => rules.filter((r) => r.id !== id)),
  );
}

export function ageText(sec: number) {
  const h = Math.floor(sec / 3600);
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))} мин`;
  if (h < 72) return `${h} ч`;
  return `${Math.round(h / 24)} дн.`;
}
