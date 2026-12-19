/** Addresses fail2ban never bans, however many wrong passwords come from them. */
import { logged } from './action-log';
import { runShell } from './agent';
import { parseStatus, setWhitelistCommand, statusCommand, unbanCommand, validIp } from './fail2ban';
import { tr } from './i18n';
import { inAnySubnet, inSubnet } from './ip';
import type { Login } from './logins';
import { ensurePlatform } from './platform';
import type { Server } from './servers';

export type Suggestion = { ip: string; users: string[]; count: number; last: number; me: boolean };

/** Addresses worth excluding: the phone's own and everyone who has logged in. */
export function suggestTrusted(list: string[], logins: Login[], me: string): Suggestion[] {
  const all = new Map<string, Suggestion>();
  const get = (ip: string) => {
    let s = all.get(ip);
    if (!s) all.set(ip, (s = { ip, users: [], count: 0, last: 0, me: ip === me }));
    return s;
  };
  if (validIp(me)) get(me);
  for (const l of logins) {
    if (!validIp(l.ip)) continue;
    const s = get(l.ip);
    if (!s.users.includes(l.user)) s.users.push(l.user);
    s.count += l.count;
    s.last = Math.max(s.last, l.last);
  }
  return [...all.values()]
    .filter((s) => !inAnySubnet(s.ip, list) && !/^127\.|^::1$/.test(s.ip))
    .sort((a, b) => Number(b.me) - Number(a.me) || b.last - a.last || b.count - a.count);
}

/** What sshd's jail really ignores: its own section may override the common list. */
const EFFECTIVE = `fail2ban-client get sshd ignoreip 2>/dev/null | sed -n 's/^[|\`]- */E /p'`;

export function effectiveFor(stdout: string, ip: string): boolean {
  const list = [...stdout.matchAll(/^E (\S+)/gm)].map((m) => m[1]);
  if (!list.length) return true; // off, or too old to tell
  return list.includes(ip) || inAnySubnet(ip.split('/')[0], list);
}

async function change(server: Server, next: (list: string[]) => string[]) {
  const p = (await ensurePlatform(server)) ?? undefined;
  const f = parseStatus(await runShell(server, statusCommand(p), { root: true }));
  if (!f.installed) throw new Error(tr('fail2ban не установлен', 'fail2ban is not installed'));
  return { f, command: setWhitelistCommand(next(f.whitelist), p) };
}

const failed = (r: { stdout: string; stderr: string }) =>
  (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n') ||
  tr('Команда не выполнилась', 'The command failed');

export function trustIp(server: Server, ip: string) {
  return logged(server, tr(`Не банить ${ip}`, `Never ban ${ip}`), async () => {
    if (!validIp(ip)) throw new Error(tr('Некорректный адрес', 'Invalid address'));
    if (/\/0$/.test(ip))
      throw new Error(
        tr('Так исключаются все адреса сразу.', 'This would exclude every address there is.'),
      );
    const { f, command } = await change(server, (l) => (l.includes(ip) ? l : [...l, ip]));
    // Banned already: let it in now, not when the ban runs out.
    const banned = f.installed ? f.jails.flatMap((j) => j.banned) : [];
    const free = [...new Set(banned)].filter((b) => inSubnet(b, ip)).slice(0, 50);
    const r = await runShell(
      server,
      [
        command,
        ...free.map((b) => `{ ${unbanCommand(b)}; } >/dev/null 2>&1 || true`),
        EFFECTIVE,
      ].join('\n'),
      { root: true },
    );
    if (r.exitCode !== 0) throw new Error(failed(r));
    if (!effectiveFor(r.stdout, ip))
      throw new Error(
        tr(
          'Адрес записан, но у проверки SSH на этом сервере свой список исключений (ignoreip в разделе [sshd]). Добавьте адрес туда.',
          'The address is saved, but the SSH jail here has its own list (ignoreip in [sshd]). Add the address there.',
        ),
      );
  });
}

export function untrustIp(server: Server, ip: string) {
  return logged(server, tr(`Исключение убрано: ${ip}`, `Exception removed: ${ip}`), async () => {
    const { command } = await change(server, (l) => l.filter((x) => x !== ip));
    const r = await runShell(server, command, { root: true });
    if (r.exitCode !== 0) throw new Error(failed(r));
  });
}
