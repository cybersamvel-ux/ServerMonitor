/**
 * Server user accounts over SSH: people (UID ≥ 1000) and root - sudo,
 * SSH keys, login allowed, last login. Add (with an SSH key and/or a
 * password), give/take sudo, block/unblock, delete. The account the app
 * logs in with and root are protected from changes that lock the app out.
 */
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import { parseKeyLine } from './authorized-keys';
import type { Server } from './servers';
import { tr } from './i18n';

export const USERS_COMMAND = String.raw`export LC_ALL=C
echo "me=${'$'}{SUDO_USER:-$(id -un)}"
for g in sudo wheel admin; do getent group "$g" >/dev/null 2>&1 && echo "sgroup=$g"; done
min=$(awk '/^UID_MIN/{print $2}' /etc/login.defs 2>/dev/null); [ -n "$min" ] || min=1000
getent passwd | awk -F: -v min="$min" '$3==0 || ($3>=min && $3<60000)' | while IFS=: read -r u x uid gid gecos home shell; do
  st=$(passwd -S "$u" 2>/dev/null | awk '{print $2}')
  ex=$(chage -l "$u" 2>/dev/null | awk -F': ' '/^Account expires/{print $2}')
  keys=0; [ -r "$home/.ssh/authorized_keys" ] && keys=$(grep -cE '^[[:space:]]*(ssh-|ecdsa-|sk-)' "$home/.ssh/authorized_keys" 2>/dev/null)
  grp=$(id -nG "$u" 2>/dev/null | tr ' ' ',')
  last=$(lastlog -u "$u" 2>/dev/null | awk 'NR==2 && !/Never logged in|\*\*/{ $1=""; print }' | sed 's/^ *//')
  printf 'U\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$u" "$uid" "$shell" "$home" "${'$'}{st:-?}" "$keys" "$grp" "$ex" "$last" "$(echo "$gecos" | cut -d, -f1)"
done
echo __USERS_OK__`;

export type ServerUser = {
  name: string;
  uid: number;
  shell: string;
  home: string;
  /** passwd -S: P = password set, L = locked, NP = empty. */
  passwordState: string;
  keys: number;
  groups: string[];
  sudo: boolean;
  /** usermod -e in the past: no logins at all, keys included. */
  expired: boolean;
  canLogin: boolean;
  lastLogin: string;
  fullName: string;
  isMe: boolean;
};

export type UsersInfo = { me: string; sudoGroup: string | null; users: ServerUser[] };

const NOLOGIN = /(nologin|\/false)$/;

export function parseUsers(stdout: string, now = Date.now()): UsersInfo {
  if (!stdout.includes('__USERS_OK__'))
    throw new Error(
      tr('Сервер не вернул список пользователей', 'The server returned no user list'),
    );
  const me = stdout.match(/^me=(.*)$/m)?.[1].trim() ?? '';
  const groups = [...stdout.matchAll(/^sgroup=(\S+)/gm)].map((m) => m[1]);
  const sudoGroup = groups[0] ?? null;
  const users: ServerUser[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('U\t')) continue;
    const [, name, uid, shell, home, st, keys, grp, ex, last, gecos] = line.split('\t');
    const g = (grp ?? '').split(',').filter(Boolean);
    const expDate = ex && ex !== 'never' ? Date.parse(ex) : NaN;
    const expired = !Number.isNaN(expDate) && expDate <= now;
    users.push({
      name,
      uid: Number(uid),
      shell,
      home,
      passwordState: st,
      keys: Number(keys) || 0,
      groups: g,
      sudo: Number(uid) === 0 || g.some((x) => groups.includes(x)),
      expired,
      canLogin: !NOLOGIN.test(shell) && !expired,
      lastLogin: (last ?? '').trim(),
      fullName: (gecos ?? '').trim(),
      isMe: name === me,
    });
  }
  users.sort((a, b) => Number(b.isMe) - Number(a.isMe) || a.uid - b.uid);
  return { me, sudoGroup, users };
}

/** "Mon Dec 16 10:20:01 +0000 2024" from lastlog → a Date, or null. */
export function lastLoginDate(s: string) {
  const m = s.match(/(\w{3}) (\w{3})\s+(\d+) (\d\d:\d\d:\d\d) ([+-]\d{4}) (\d{4})$/);
  if (!m) return null;
  const d = Date.parse(`${m[2]} ${m[3]} ${m[6]} ${m[4]} GMT${m[5]}`);
  return Number.isNaN(d) ? null : d;
}

export const NAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

const RESERVED = new Set([
  'root',
  'daemon',
  'bin',
  'sys',
  'sync',
  'games',
  'man',
  'lp',
  'mail',
  'news',
  'uucp',
  'proxy',
  'www-data',
  'backup',
  'list',
  'irc',
  'nobody',
  'sshd',
  'systemd-network',
]);

export function nameProblem(name: string, existing: string[]) {
  if (!name) return tr('Введите имя', 'Enter a name');
  if (!NAME_RE.test(name))
    return tr(
      'Только маленькие латинские буквы, цифры, _ и -; начинается с буквы',
      'Lowercase Latin letters, digits, _ and - only; must start with a letter',
    );
  if (RESERVED.has(name))
    return tr('Это имя занято системой', 'This name is reserved by the system');
  if (existing.includes(name)) return tr('Такой пользователь уже есть', 'This user already exists');
  return null;
}

const fail = (r: { stdout: string; stderr: string }, fallback: string) =>
  new Error((r.stderr || r.stdout).trim().split('\n').slice(-2).join('\n') || fallback);

async function sh(server: Server, script: string, fallback: string) {
  const r = await runShell(server, `${script}\necho __OK__`, { root: true });
  if (!r.stdout.includes('__OK__')) throw fail(r, fallback);
  return r.stdout;
}

export type NewUser = {
  name: string;
  sudo: boolean;
  /** authorized_keys lines. */
  keys: string[];
  password?: string;
  /** sudo without a password (only when there's no password). */
  nopasswd?: boolean;
};

export function addUser(server: Server, info: UsersInfo, u: NewUser) {
  const problem = nameProblem(
    u.name,
    info.users.map((x) => x.name),
  );
  if (problem) throw new Error(problem);
  const keys = u.keys.map((k) => k.trim()).filter(Boolean);
  for (const k of keys)
    if (!parseKeyLine(k)) throw new Error(tr('Неверный публичный ключ', 'Invalid public key'));
  if (!keys.length && !u.password)
    throw new Error(
      tr(
        'Нужен SSH-ключ или пароль, иначе войти не получится',
        'Add an SSH key or a password, or nobody can log in',
      ),
    );
  if (u.sudo && !info.sudoGroup)
    throw new Error(
      tr('На сервере нет группы sudo или wheel', 'The server has no sudo or wheel group'),
    );
  const n = shq(u.name);
  const lines = [
    'set -e',
    `if command -v useradd >/dev/null 2>&1; then useradd -m -s /bin/bash ${n}; else adduser -D -s /bin/sh ${n}; fi`,
  ];
  if (u.password)
    lines.push(
      `printf '%s:%s\\n' ${n} "$(printf %s ${shq(base64Encode(u.password))} | base64 -d)" | chpasswd`,
    );
  else lines.push(`usermod -p '*' ${n} 2>/dev/null || true`);
  if (keys.length)
    lines.push(
      `H=$(getent passwd ${n} | cut -d: -f6)`,
      'install -d -m 700 "$H/.ssh"',
      `printf %s ${shq(base64Encode(keys.join('\n') + '\n'))} | base64 -d > "$H/.ssh/authorized_keys"`,
      'chmod 600 "$H/.ssh/authorized_keys"',
      `chown -R ${n}: "$H/.ssh"`,
      'command -v restorecon >/dev/null 2>&1 && restorecon -R "$H/.ssh" || true',
    );
  if (u.sudo) {
    lines.push(`usermod -aG ${info.sudoGroup} ${n}`);
    if (!u.password && u.nopasswd !== false)
      lines.push(
        `F=/etc/sudoers.d/90-servermonitor-${u.name}`,
        `printf '%s ALL=(ALL) NOPASSWD:ALL\\n' ${n} > "$F.tmp"`,
        'chmod 440 "$F.tmp"',
        'visudo -cf "$F.tmp" >/dev/null && mv -f "$F.tmp" "$F" || { rm -f "$F.tmp"; echo "sudoers check failed" >&2; exit 1; }',
      );
  }
  return logged(
    server,
    tr(
      `Пользователь ${u.name} создан${u.sudo ? ' (sudo)' : ''}`,
      `User ${u.name} created${u.sudo ? ' (sudo)' : ''}`,
    ),
    () =>
      sh(
        server,
        lines.join('\n'),
        tr('Не удалось создать пользователя', 'Couldn’t create the user'),
      ),
  );
}

function guard(info: UsersInfo, u: ServerUser, what: string) {
  if (u.isMe)
    throw new Error(
      tr(
        `Приложение входит под ${u.name} — ${what} нельзя, иначе оно потеряет доступ`,
        `The app logs in as ${u.name} — can’t ${what} this user, or the app would lose access`,
      ),
    );
  if (u.uid === 0) throw new Error(tr(`root ${what} нельзя`, `Can’t ${what} root`));
}

export function setSudo(server: Server, info: UsersInfo, u: ServerUser, on: boolean) {
  if (!on) guard(info, u, tr('забрать sudo', 'remove sudo from'));
  if (!info.sudoGroup)
    throw new Error(
      tr('На сервере нет группы sudo или wheel', 'The server has no sudo or wheel group'),
    );
  const n = shq(u.name);
  const script = on
    ? `set -e\nusermod -aG ${info.sudoGroup} ${n}`
    : [
        'set -e',
        ...u.groups
          .filter((g) => ['sudo', 'wheel', 'admin'].includes(g))
          .map((g) => `gpasswd -d ${n} ${g} >/dev/null`),
        `rm -f /etc/sudoers.d/90-servermonitor-${u.name}`,
      ].join('\n');
  return logged(
    server,
    `${u.name}: sudo ${on ? tr('выдан', 'granted') : tr('убран', 'removed')}`,
    () => sh(server, script, tr('Не получилось', 'That didn’t work')),
  );
}

/** Blocks every login (password and keys) via account expiry; unblock reverts. */
export function setBlocked(server: Server, info: UsersInfo, u: ServerUser, blocked: boolean) {
  if (blocked) guard(info, u, tr('заблокировать', 'block'));
  const n = shq(u.name);
  const script = blocked
    ? `set -e\nusermod -e 1 ${n}\npkill -KILL -u ${n} 2>/dev/null || true`
    : `set -e\nusermod -e '' ${n} 2>/dev/null || chage -E -1 ${n}`;
  return logged(
    server,
    `${u.name} ${blocked ? tr('заблокирован', 'blocked') : tr('разблокирован', 'unblocked')}`,
    () => sh(server, script, tr('Не получилось', 'That didn’t work')),
  );
}

export function setPassword(server: Server, u: ServerUser, password: string) {
  if (!password) throw new Error(tr('Пустой пароль', 'Empty password'));
  return logged(server, tr(`${u.name}: пароль изменён`, `${u.name}: password changed`), () =>
    sh(
      server,
      `set -e\nprintf '%s:%s\\n' ${shq(u.name)} "$(printf %s ${shq(base64Encode(password))} | base64 -d)" | chpasswd`,
      tr('Пароль не принят', 'Password not accepted'),
    ),
  );
}

export function addUserKey(server: Server, u: ServerUser, key: string) {
  if (!parseKeyLine(key.trim()))
    throw new Error(tr('Неверный публичный ключ', 'Invalid public key'));
  const n = shq(u.name);
  return logged(server, tr(`${u.name}: добавлен SSH-ключ`, `${u.name}: SSH key added`), () =>
    sh(
      server,
      [
        'set -e',
        `H=$(getent passwd ${n} | cut -d: -f6)`,
        'install -d -m 700 "$H/.ssh"',
        `printf '%s\\n' ${shq(key.trim())} >> "$H/.ssh/authorized_keys"`,
        'chmod 600 "$H/.ssh/authorized_keys"',
        `chown -R ${n}: "$H/.ssh"`,
      ].join('\n'),
      tr('Ключ не добавлен', 'Key not added'),
    ),
  );
}

export function deleteUser(server: Server, info: UsersInfo, u: ServerUser, removeHome: boolean) {
  guard(info, u, tr('удалить', 'delete'));
  const n = shq(u.name);
  const title = tr(
    `Пользователь ${u.name} удалён${removeHome ? ' с папкой' : ''}`,
    `User ${u.name} deleted${removeHome ? ' with home folder' : ''}`,
  );
  return logged(server, title, () =>
    sh(
      server,
      [
        `pkill -KILL -u ${n} 2>/dev/null; sleep 1`,
        `rm -f /etc/sudoers.d/90-servermonitor-${u.name}`,
        'set -e',
        `if command -v userdel >/dev/null 2>&1; then userdel ${removeHome ? '-r ' : ''}${n} 2>&1 | grep -v 'mail spool' >&2 || true; else deluser ${removeHome ? '--remove-home ' : ''}${n}; fi`,
        `! getent passwd ${n} >/dev/null`,
      ].join('\n'),
      tr('Не удалось удалить', 'Couldn’t delete'),
    ),
  );
}
