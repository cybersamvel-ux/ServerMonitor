/** Addresses fail2ban never bans, however many wrong passwords come from them. */
import { logged } from './action-log';
import { runShell } from './agent';
import {
  DEFAULT_IGNORE,
  EFFECTIVE_COMMAND,
  parseEffective,
  parseStatus,
  setWhitelistCommand,
  statusCommand,
  unbanCommand,
  validIp,
} from './fail2ban';
import { changeRules } from './fail2ban-rules';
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

/** Whether sshd's jail has taken the change (its own section may override the common list). */
export function tookEffect(stdout: string, ip: string, ignored: boolean): boolean {
  const list = parseEffective(stdout).ignore;
  return !list || list.includes(ip) === ignored;
}

/** Runs the change of jail.local; if sshd keeps a list of its own, writes ours over it. */
async function apply(server: Server, commands: string[], list: string[], ip: string, on: boolean) {
  const r = await runShell(server, [...commands, EFFECTIVE_COMMAND, 'true'].join('\n'), {
    root: true,
  });
  if (r.exitCode !== 0) throw new Error(failed(r));
  if (tookEffect(r.stdout, ip, on)) return;
  await changeRules(
    server,
    (own) => {
      const ignoreip = [...DEFAULT_IGNORE, ...list].join(' ');
      return {
        ...own,
        DEFAULT: { ...own.DEFAULT, ignoreip },
        sshd: { ...own.sshd, ignoreip },
      };
    },
    'sshd',
  );
}

async function change(server: Server, next: (list: string[]) => string[]) {
  const p = (await ensurePlatform(server)) ?? undefined;
  const f = parseStatus(await runShell(server, statusCommand(p), { root: true }));
  if (!f.installed) throw new Error(tr('fail2ban не установлен', 'fail2ban is not installed'));
  const list = next(f.whitelist);
  return { f, list, command: setWhitelistCommand(list, p) };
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
    const { f, list, command } = await change(server, (l) => (l.includes(ip) ? l : [...l, ip]));
    // Banned already: let it in now, not when the ban runs out.
    const banned = f.installed ? f.jails.flatMap((j) => j.banned) : [];
    const free = [...new Set(banned)].filter((b) => inSubnet(b, ip)).slice(0, 50);
    const unban = free.map((b) => `{ ${unbanCommand(b)}; } >/dev/null 2>&1 || true`);
    await apply(server, [command, ...unban], list, ip, true);
  });
}

export function untrustIp(server: Server, ip: string) {
  return logged(server, tr(`Исключение убрано: ${ip}`, `Exception removed: ${ip}`), async () => {
    const { command, list } = await change(server, (l) => l.filter((x) => x !== ip));
    await apply(server, [command], list, ip, false);
  });
}
