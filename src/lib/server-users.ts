/**
 * Server user accounts over SSH: people (UID ≥ 1000) and root - sudo,
 * SSH keys, login allowed, last login. Add (with an SSH key and/or a
 * password), give/take sudo, block/unblock, delete. The account the app
 * logs in with and root are protected from changes that lock the app out.
 */
import { withAccess } from './access-guard';
import { logged } from './action-log';
import { base64Encode, runShell, shq } from './agent';
import {
  parseAuthorizedKeys,
  parseKeyLine,
  revokeKeyCommand,
  type AuthorizedKey,
} from './authorized-keys';
import { loadSecret, saveSecret } from './secrets';
import type { Server } from './servers';
import { tr } from './i18n';

/**
 * Works with shadow-utils (useradd…), BusyBox (Alpine: adduser/deluser,
 * no chage/lastlog/passwd -S) and FreeBSD (pw, master.passwd). Password
 * state and expiry come straight from the shadow file (we're root).
 */
export const USERS_COMMAND = String.raw`export LC_ALL=C
echo "me=${'$'}{SUDO_USER:-${'$'}{DOAS_USER:-$(id -un)}}"
if command -v sudo >/dev/null 2>&1; then echo esc=sudo; elif command -v doas >/dev/null 2>&1; then echo esc=doas; fi
for g in sudo wheel admin; do { getent group "$g" 2>/dev/null || grep "^$g:" /etc/group 2>/dev/null; } | grep -q . && echo "sgroup=$g"; done
{ getent group docker 2>/dev/null || grep '^docker:' /etc/group 2>/dev/null; } | grep -q . && echo dockergroup=1
# Who sshd lets in: a new user outside AllowUsers could never log in.
D=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)
"$D" -T 2>/dev/null | grep -iE '^(allowusers|allowgroups|denyusers|denygroups|passwordauthentication) ' | sed 's/^/sshd /'
if command -v lastlog >/dev/null 2>&1 || command -v lastlog2 >/dev/null 2>&1 || command -v lastlogin >/dev/null 2>&1; then echo lastlog=1; fi
NOUSERMOD=; command -v usermod >/dev/null 2>&1 || command -v pw >/dev/null 2>&1 || NOUSERMOD=1
min=$(awk '/^UID_MIN/{print $2}' /etc/login.defs 2>/dev/null); [ -n "$min" ] || min=1000
# Programs running as people: deleting the account stops them. Containers count users on their
# own, so UID 1000 inside one is not the server's first user.
if [ "$(uname)" = Linux ]; then
  ps -eo pid=,uid=,comm= 2>/dev/null | awk -v min="$min" '$2 >= min && $2 < 60000' | while read -r p pu c; do
    grep -Eq 'docker|containerd|kubepods|libpod|lxc|crio' "/proc/$p/cgroup" 2>/dev/null && continue
    [ "$(readlink "/proc/$p/ns/pid" 2>/dev/null)" = "$(readlink /proc/self/ns/pid 2>/dev/null)" ] || continue
    echo "$pu $c"
  done
else ps -axo jid=,uid=,comm= 2>/dev/null | awk '$1 == 0 { $1 = ""; print }'; fi | awk '$1 ~ /^[0-9]+$/ && $1 > 0 { u = $1; $1 = ""; sub(/^ /, ""); c[u "\t" $0]++ } END { for (k in c) print "P\t" k "\t" c[k] }'
# sudoers files that name users directly (cloud-init puts its user in sudoers.d this way).
SF=$(ls /etc/sudoers /usr/local/etc/sudoers /etc/sudoers.d/* /usr/local/etc/sudoers.d/* 2>/dev/null)
{ getent passwd 2>/dev/null || cat /etc/passwd; } | awk -F: -v min="$min" '$3==0 || ($3>=min && $3<60000)' | while IFS=: read -r u x uid gid gecos home shell; do
  x=
  if [ -r /etc/shadow ]; then
    x=$(awk -F: -v u="$u" -v nm="$NOUSERMOD" '$1 == u { s = "P"; if ($2 == "") s = "NP"; else if ($2 ~ /^[!*]/) s = "L"; e = ($8 == "" ? "never" : $8 * 86400); if (nm != "" && $2 ~ /^!/) e = 1; print s " " e; exit }' /etc/shadow)
  elif [ -r /etc/master.passwd ]; then
    x=$(awk -F: -v u="$u" '$1 == u { s = "P"; e = ($7 == "" || $7 == "0" ? "never" : $7); if ($2 == "") s = "NP"; else if ($2 ~ /^\*LOCKED\*/) { s = "L"; e = 1 } else if ($2 ~ /^\*/) s = "L"; print s " " e; exit }' /etc/master.passwd)
  fi
  st=${'$'}{x%% *}; ex=${'$'}{x#* }; [ -n "$x" ] || { st=?; ex=; }
  keys=0; [ -r "$home/.ssh/authorized_keys" ] && keys=$(grep -cE '^[^#]*(ssh-|ecdsa-|sk-)[a-z0-9@.-]+[[:space:]]+AAAA' "$home/.ssh/authorized_keys" 2>/dev/null)
  grp=$(id -nG "$u" 2>/dev/null | tr ' ' ',')
  if command -v lastlog >/dev/null 2>&1; then last=$(lastlog -u "$u" 2>/dev/null | awk 'NR==2 && !/Never logged in|\*\*/{ $1=""; print }' | sed 's/^ *//')
  elif command -v lastlog2 >/dev/null 2>&1; then last=$(lastlog2 -u "$u" 2>/dev/null | awk 'NR==2 && !/Never logged in|\*\*/{ $1=""; print }' | sed 's/^ *//')
  elif command -v lastlogin >/dev/null 2>&1; then last=$(lastlogin "$u" 2>/dev/null | awk 'NR==1{ $1=""; print }' | sed 's/^ *//')
  else last=; fi
  sf=; for f in $SF; do grep -Eq "^[[:space:]]*$u[[:space:]]" "$f" 2>/dev/null && sf="$sf$f,"; done
  printf 'U\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$u" "$uid" "$shell" "$home" "$st" "$keys" "$grp" "$ex" "$last" "$(echo "$gecos" | cut -d, -f1 | tr '\t' ' ')" "$sf"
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
  /** Blocked: expired account (usermod -e), pw lock (FreeBSD), locked on BusyBox. */
  expired: boolean;
  canLogin: boolean;
  lastLogin: string;
  fullName: string;
  isMe: boolean;
  /** The server records last logins (lastlog / lastlog2 / lastlogin). */
  lastLoginKnown: boolean;
  /** sudoers files with a rule for this user by name (not through a group). */
  sudoFiles: string[];
  /** In the docker group: can become root through a container, no sudo needed. */
  docker: boolean;
  /** Programs running as this user, without login shells and session helpers. */
  programs: string[];
  /** sshd refuses this user (AllowUsers, DenyUsers…). */
  sshDenied: boolean;
};

export type UsersInfo = {
  me: string;
  sudoGroup: string | null;
  /** How admins become root here: sudo or doas. */
  escalation: 'sudo' | 'doas' | null;
  dockerGroup: boolean;
  sshd: SshdAccess;
  users: ServerUser[];
};

export type SshdAccess = {
  allowUsers: string[];
  allowGroups: string[];
  denyUsers: string[];
  denyGroups: string[];
  /** null: sshd didn't say. */
  passwords: boolean | null;
};

/** sshd patterns: `*`, `?`, and user@host, where the host part depends on the client. */
function matches(patterns: string[], names: string[]) {
  return patterns.some((p) => {
    const re = new RegExp(
      `^${p
        .replace(/@.*$/, '')
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.')}$`,
    );
    return names.some((n) => re.test(n));
  });
}

/** Would sshd refuse a user with these groups, whatever the key or password? */
export function sshRefuses(a: SshdAccess, name: string, groups: string[]) {
  return (
    matches(
      // deny user@host blocks only that host
      a.denyUsers.filter((p) => !p.includes('@')),
      [name],
    ) ||
    (a.allowUsers.length > 0 && !matches(a.allowUsers, [name])) ||
    matches(a.denyGroups, groups) ||
    (a.allowGroups.length > 0 && !matches(a.allowGroups, groups))
  );
}

/** Part of any login, not something the user runs. */
const SESSION =
  /^(-?(ba|z|da|a|fi|k|c|tc)?sh|sshd.*|sftp-server|systemd|\(?sd-pam\)?|dbus-.*|login|su|sudo|gpg-agent|ssh-agent|tmux.*|screen|ps|awk)$/i;

const DB_PROGRAM =
  /^(postgres|postmaster|mysqld|mariadbd|mongod|redis-server|valkey-server|clickhouse|influxd|memcached)/i;
/** A database running as this user: its account is not to be deleted or killed. */
export const databaseOf = (u: ServerUser) => u.programs.find((x) => DB_PROGRAM.test(x)) ?? null;

const NOLOGIN = /(nologin|\/false)$/;
const SUDOERS_FILE = /^\/(usr\/local\/)?etc\/sudoers(\.d\/[A-Za-z0-9._-]+)?$/;

/**
 * Drops the user's own lines from these sudoers files, then checks the whole
 * config with visudo; any error puts every file back.
 */
function dropSudoersLines(name: string, files: string[]) {
  const fs = files.filter((f) => SUDOERS_FILE.test(f));
  if (!fs.length || !NAME_RE.test(name)) return '';
  const list = fs.map(shq).join(' ');
  return [
    `for f in ${list}; do [ -f "$f" ] || continue; cp -p "$f" "$f.sm-bak"; grep -vE '^[[:space:]]*${name}[[:space:]]' "$f.sm-bak" > "$f.sm-new" || true; cat "$f.sm-new" > "$f"; rm -f "$f.sm-new"; done`,
    `if command -v visudo >/dev/null 2>&1 && ! visudo -c >/dev/null 2>&1; then for f in ${list}; do [ -f "$f.sm-bak" ] && mv -f "$f.sm-bak" "$f"; done; echo "sudoers check failed, nothing changed" >&2; exit 1; fi`,
    `for f in ${list}; do rm -f "$f.sm-bak"; done`,
  ].join('\n');
}

export function parseUsers(stdout: string, now = Date.now()): UsersInfo {
  if (!stdout.includes('__USERS_OK__'))
    throw new Error(
      tr('Сервер не вернул список пользователей', 'The server returned no user list'),
    );
  const me = stdout.match(/^me=(.*)$/m)?.[1].trim() ?? '';
  const groups = [...stdout.matchAll(/^sgroup=(\S+)/gm)].map((m) => m[1]);
  const sudoGroup = groups[0] ?? null;
  const esc = stdout.match(/^esc=(\w+)/m)?.[1];
  const escalation = esc === 'sudo' || esc === 'doas' ? esc : null;
  const lastLoginKnown = /^lastlog=1/m.test(stdout);
  const access: SshdAccess = {
    allowUsers: [],
    allowGroups: [],
    denyUsers: [],
    denyGroups: [],
    passwords: null,
  };
  for (const [, key, value] of stdout.matchAll(/^sshd (\w+) (.+?)\r?$/gm)) {
    const list = value.split(/\s+/).filter(Boolean);
    const k = key.toLowerCase();
    if (k === 'allowusers') access.allowUsers.push(...list);
    else if (k === 'allowgroups') access.allowGroups.push(...list);
    else if (k === 'denyusers') access.denyUsers.push(...list);
    else if (k === 'denygroups') access.denyGroups.push(...list);
    else if (k === 'passwordauthentication') access.passwords = value.trim() === 'yes';
  }
  const programs = new Map<number, string[]>();
  for (const [, uid, comm] of stdout.matchAll(/^P\t(\d+)\t(.+?)\t\d+\r?$/gm)) {
    const c = comm.split('/').pop()!.trim();
    if (!c || SESSION.test(c)) continue;
    programs.set(Number(uid), [...(programs.get(Number(uid)) ?? []), c].sort());
  }
  const users: ServerUser[] = [];
  for (const raw of stdout.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.startsWith('U\t')) continue;
    const [, name, uid, shell, home, st, keys, grp, ex, last, gecos, sf] = line.split('\t');
    const sudoFiles = (sf ?? '').split(',').filter((f) => SUDOERS_FILE.test(f));
    const g = (grp ?? '').split(',').filter(Boolean);
    // Seconds since the epoch (from the shadow file); older format: a date.
    const expDate =
      !ex || ex === 'never' ? NaN : /^\d+$/.test(ex) ? Number(ex) * 1000 : Date.parse(ex);
    const expired = !Number.isNaN(expDate) && expDate <= now;
    users.push({
      name,
      uid: Number(uid),
      shell,
      home,
      passwordState: st,
      keys: Number(keys) || 0,
      groups: g,
      sudo: Number(uid) === 0 || g.some((x) => groups.includes(x)) || sudoFiles.length > 0,
      sudoFiles,
      expired,
      canLogin: !NOLOGIN.test(shell) && !expired,
      lastLogin: (last ?? '').trim(),
      fullName: (gecos ?? '').trim(),
      isMe: name === me,
      lastLoginKnown,
      docker: g.includes('docker'),
      programs: programs.get(Number(uid)) ?? [],
      sshDenied: sshRefuses(access, name, g),
    });
  }
  users.sort((a, b) => Number(b.isMe) - Number(a.isMe) || a.uid - b.uid);
  return {
    me,
    sudoGroup,
    escalation,
    dockerGroup: /^dockergroup=1/m.test(stdout),
    sshd: access,
    users,
  };
}

/**
 * "Mon Dec 16 10:20:01 +0000 2024" from lastlog (FreeBSD lastlogin: no
 * zone, taken as the phone's) → a Date, or null.
 */
export function lastLoginDate(s: string) {
  const m = s.match(/(\w{3}) (\w{3})\s+(\d+) (\d\d:\d\d:\d\d)(?: ([+-]\d{4}))? (\d{4})$/);
  if (!m) return null;
  const d = Date.parse(`${m[2]} ${m[3]} ${m[6]} ${m[4]}${m[5] ? ` GMT${m[5]}` : ''}`);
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

/**
 * Shell helpers that hide the differences between shadow-utils, BusyBox
 * and FreeBSD's pw; sudoers.d and doas.conf where this system keeps them.
 */
const HELPERS = [
  'addtogroup() { if command -v pw >/dev/null 2>&1; then pw groupmod "$2" -m "$1"; elif command -v usermod >/dev/null 2>&1; then usermod -aG "$2" "$1"; else addgroup "$1" "$2"; fi; }',
  'delfromgroup() { if command -v pw >/dev/null 2>&1; then pw groupmod "$2" -d "$1"; elif command -v gpasswd >/dev/null 2>&1; then gpasswd -d "$1" "$2" >/dev/null; elif command -v delgroup >/dev/null 2>&1; then delgroup "$1" "$2"; else deluser "$1" "$2"; fi; }',
  'homeof() { { getent passwd "$1" 2>/dev/null || grep "^$1:" /etc/passwd; } | head -1 | cut -d: -f6; }',
  'b64d() { if command -v base64 >/dev/null 2>&1; then base64 -d; elif command -v b64decode >/dev/null 2>&1; then b64decode -r; else openssl base64 -d -A; fi; }',
  'setpw() { if command -v pw >/dev/null 2>&1; then printf \'%s\\n\' "$2" | pw usermod "$1" -h 0; else printf \'%s:%s\\n\' "$1" "$2" | chpasswd; fi; }',
  'SUDOD=/etc/sudoers.d; if [ -d /usr/local/etc/sudoers.d ]; then SUDOD=/usr/local/etc/sudoers.d; fi',
  'DOASC=/etc/doas.conf; if [ -f /usr/local/etc/doas.conf ]; then DOASC=/usr/local/etc/doas.conf; fi',
  // Stops a user's processes: killu SIGNAL user [program]. Never those of containers: they
  // often run with UID 1000 of their own, which is the server's first user from outside.
  'killu() { if [ "$(uname)" != Linux ]; then pkill "-$1" -j none -u "$2" ${3:+-x "$3"} 2>/dev/null; return 0; fi',
  '  kid=$(id -u "$2" 2>/dev/null); [ -n "$kid" ] && [ "$kid" -gt 0 ] || return 0; kns=$(readlink /proc/self/ns/pid)',
  '  for d in /proc/[0-9]*; do',
  '    [ "$(awk \'/^Uid:/ { print $2; exit }\' "$d/status" 2>/dev/null)" = "$kid" ] || continue',
  '    if [ -n "$3" ] && [ "$(cat "$d/comm" 2>/dev/null)" != "$3" ]; then continue; fi',
  '    if grep -Eq \'docker|containerd|kubepods|libpod|lxc|crio\' "$d/cgroup" 2>/dev/null; then continue; fi',
  '    [ "$(readlink "$d/ns/pid" 2>/dev/null)" = "$kns" ] || continue',
  '    kill "-$1" "${d#/proc/}" 2>/dev/null; done; return 0; }',
  // Our per-user lines in doas.conf end with this marker.
  'undoas() { if [ -f "$DOASC" ] && grep -q "# servermonitor:$1\\$" "$DOASC"; then grep -v "# servermonitor:$1\\$" "$DOASC" > "$DOASC.sm-tmp"; cat "$DOASC.sm-tmp" > "$DOASC"; rm -f "$DOASC.sm-tmp"; fi; rm -f "/etc/doas.d/90-servermonitor-$1.conf" "$SUDOD/90-servermonitor-$1"; }',
].join('\n');

async function sh(server: Server, script: string, fallback: string) {
  const r = await runShell(server, `${HELPERS}\n${script}\necho __OK__`, { root: true });
  if (!r.stdout.includes('__OK__')) throw fail(r, fallback);
  return r.stdout;
}

/**
 * Makes group membership actually grant admin rights: a %group sudoers
 * rule (FreeBSD and Arch ship it commented out) or a doas «permit :group».
 */
function grantGroupRule(info: UsersInfo) {
  const g = info.sudoGroup!;
  if (info.escalation === 'doas')
    return [
      `if ! cat "$DOASC" /etc/doas.d/*.conf 2>/dev/null | grep -Eq '^[[:space:]]*permit[[:space:]].*:${g}([[:space:]]|$)'; then`,
      `  if [ -d /etc/doas.d ]; then F=/etc/doas.d/90-servermonitor-${g}.conf; else F="$DOASC"; fi`,
      '  [ -f "$F" ] && cp -p "$F" "$F.sm-bak"',
      `  echo 'permit persist :${g}' >> "$F"`,
      '  if command -v doas >/dev/null 2>&1 && ! doas -C "$F" >/dev/null 2>&1; then if [ -f "$F.sm-bak" ]; then mv -f "$F.sm-bak" "$F"; else rm -f "$F"; fi; echo "doas.conf check failed" >&2; exit 1; fi',
      '  rm -f "$F.sm-bak"',
      'fi',
    ].join('\n');
  return [
    `if ! cat /etc/sudoers /usr/local/etc/sudoers "$SUDOD"/* 2>/dev/null | grep -Eq '^[[:space:]]*%${g}[[:space:]]'; then`,
    `  F="$SUDOD/90-servermonitor-group-${g}"`,
    '  mkdir -p "$SUDOD"',
    `  printf '%s\\n' '%${g} ALL=(ALL:ALL) ALL' > "$F.tmp"`,
    '  chmod 440 "$F.tmp"',
    '  if visudo -cf "$F.tmp" >/dev/null; then mv -f "$F.tmp" "$F"; else rm -f "$F.tmp"; echo "sudoers check failed" >&2; exit 1; fi',
    'fi',
  ].join('\n');
}

/** Admin rights without a password (only for users without one). */
function nopasswdRule(info: UsersInfo, name: string) {
  if (info.escalation === 'doas')
    return [
      `if [ -d /etc/doas.d ]; then echo 'permit nopass ${name}' > /etc/doas.d/90-servermonitor-${name}.conf; else echo 'permit nopass ${name} # servermonitor:${name}' >> "$DOASC"; fi`,
    ].join('\n');
  return [
    `F="$SUDOD/90-servermonitor-${name}"`,
    'mkdir -p "$SUDOD"',
    `printf '%s ALL=(ALL) NOPASSWD:ALL\\n' ${shq(name)} > "$F.tmp"`,
    'chmod 440 "$F.tmp"',
    'if visudo -cf "$F.tmp" >/dev/null; then mv -f "$F.tmp" "$F"; else rm -f "$F.tmp"; echo "sudoers check failed" >&2; exit 1; fi',
  ].join('\n');
}

export type NewUser = {
  name: string;
  sudo: boolean;
  docker?: boolean;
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
    'SH=/bin/sh; if [ -x /bin/bash ]; then SH=/bin/bash; elif [ -x /usr/local/bin/bash ]; then SH=/usr/local/bin/bash; fi',
    `if command -v pw >/dev/null 2>&1; then pw useradd -n ${n} -m -s "$SH"`,
    `elif command -v useradd >/dev/null 2>&1; then useradd -m -s "$SH" ${n}`,
    `else adduser -D -s "$SH" ${n}; fi`,
    // A home folder left by a deleted user of the same name: owned by a UID nobody has now.
    `H=$(homeof ${n}); if [ -d "$H" ]; then ou=$(ls -ldn "$H" | awk '{print $3}'); if [ "$ou" != "$(id -u ${n})" ] && ! awk -F: -v u="$ou" '$3 == u { f = 1 } END { exit !f }' /etc/passwd; then chown -R ${n}:"$(id -gn ${n})" "$H"; fi; fi`,
  ];
  if (u.password) lines.push(`setpw ${n} "$(printf %s ${shq(base64Encode(u.password))} | b64d)"`);
  else
    lines.push(
      // Key-only: "*" (no password). BusyBox adduser leaves "!", which sshd
      // without PAM treats as a locked account and refuses even keys.
      `if command -v pw >/dev/null 2>&1; then :`,
      `elif command -v usermod >/dev/null 2>&1; then usermod -p '*' ${n} 2>/dev/null || true`,
      `else (umask 077; awk -F: -v OFS=: -v u=${n} '$1 == u && $2 ~ /^!/ { $2 = "*" } 1' /etc/shadow > /etc/shadow.sm-tmp) && cat /etc/shadow.sm-tmp > /etc/shadow; rm -f /etc/shadow.sm-tmp; fi`,
    );
  if (keys.length)
    lines.push(
      `H=$(homeof ${n})`,
      'install -d -m 700 "$H/.ssh"',
      `printf %s ${shq(base64Encode(keys.join('\n') + '\n'))} | b64d > "$H/.ssh/authorized_keys"`,
      'chmod 600 "$H/.ssh/authorized_keys"',
      `chown -R ${n}:"$(id -gn ${n})" "$H/.ssh"`,
      'if command -v restorecon >/dev/null 2>&1; then restorecon -R "$H/.ssh" || true; fi',
    );
  if (u.sudo) {
    lines.push(`addtogroup ${n} ${info.sudoGroup}`, grantGroupRule(info));
    if (!u.password && u.nopasswd !== false) lines.push(nopasswdRule(info, u.name));
  }
  if (u.docker) lines.push(`addtogroup ${n} docker`);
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

/** Logs in by key only: sudo has no password to check. */
export const needsNopasswd = (u: ServerUser) => u.passwordState !== 'P' && NAME_RE.test(u.name);

export function setDocker(server: Server, u: ServerUser, on: boolean) {
  const n = shq(u.name);
  return logged(
    server,
    `${u.name}: ${on ? tr('доступ к Docker выдан', 'Docker access granted') : tr('доступ к Docker убран', 'Docker access removed')}`,
    () =>
      sh(
        server,
        `set -e\n${on ? 'addtogroup' : 'delfromgroup'} ${n} docker`,
        tr('Не получилось', 'That didn’t work'),
      ),
  );
}

/** Killing a database can damage its data. */
function guardDatabase(u: ServerUser) {
  const db = databaseOf(u);
  if (db)
    throw new Error(
      tr(
        `Под ${u.name} работает база данных (${db}). Сначала остановите её или перенесите под другого пользователя`,
        `A database (${db}) runs as ${u.name}. Stop it or move it to another user first`,
      ),
    );
}

export function setSudo(server: Server, info: UsersInfo, u: ServerUser, on: boolean) {
  if (!on) guard(info, u, tr('забрать sudo', 'remove sudo from'));
  if (on && !info.sudoGroup)
    throw new Error(
      tr('На сервере нет группы sudo или wheel', 'The server has no sudo or wheel group'),
    );
  const n = shq(u.name);
  const script = on
    ? [
        'set -e',
        `addtogroup ${n} ${info.sudoGroup}`,
        grantGroupRule(info),
        // sudo asks for the user's own password: without one it would never let them through.
        ...(needsNopasswd(u) ? [nopasswdRule(info, u.name)] : []),
      ].join('\n')
    : [
        'set -e',
        ...u.groups
          .filter((g) => ['sudo', 'wheel', 'admin'].includes(g))
          .map((g) => `delfromgroup ${n} ${g}`),
        `undoas ${n}`,
        dropSudoersLines(u.name, u.sudoFiles),
      ].join('\n');
  return logged(
    server,
    `${u.name}: sudo ${on ? tr('выдан', 'granted') : tr('убран', 'removed')}`,
    () => sh(server, script, tr('Не получилось', 'That didn’t work')),
  );
}

/**
 * Blocks every login (password and keys): account expiry with
 * shadow-utils, `pw lock` on FreeBSD, a locked password on BusyBox
 * (OpenSSH there runs without PAM and refuses locked accounts). Unblock reverts.
 */
export function setBlocked(
  server: Server,
  info: UsersInfo,
  u: ServerUser,
  blocked: boolean,
  /** Also stop the programs running as this user, not only the open sessions. */
  stopPrograms = false,
) {
  if (blocked) guard(info, u, tr('заблокировать', 'block'));
  if (blocked && stopPrograms) guardDatabase(u);
  const n = shq(u.name);
  const script = blocked
    ? [
        'set -e',
        `if command -v pw >/dev/null 2>&1; then pw lock ${n} 2>/dev/null || true`,
        `elif command -v usermod >/dev/null 2>&1; then usermod -e 1 ${n}`,
        `else passwd -l ${n} >/dev/null; fi`,
        stopPrograms
          ? `killu KILL ${n}`
          : `for c in sshd sshd-session sftp-server; do killu KILL ${n} "$c"; done`,
      ].join('\n')
    : [
        'set -e',
        `if command -v pw >/dev/null 2>&1; then pw unlock ${n} 2>/dev/null || true`,
        `elif command -v usermod >/dev/null 2>&1; then usermod -e '' ${n} 2>/dev/null || chage -E -1 ${n}`,
        `else passwd -u ${n} >/dev/null; fi`,
      ].join('\n');
  return logged(
    server,
    `${u.name} ${blocked ? tr('заблокирован', 'blocked') : tr('разблокирован', 'unblocked')}`,
    () => sh(server, script, tr('Не получилось', 'That didn’t work')),
  );
}

export function setPassword(server: Server, u: ServerUser, password: string) {
  if (!password) throw new Error(tr('Пустой пароль', 'Empty password'));
  const change = () =>
    sh(
      server,
      `set -e\nsetpw ${shq(u.name)} "$(printf %s ${shq(base64Encode(password))} | b64d)"`,
      tr('Пароль не принят', 'Password not accepted'),
    );
  return logged(
    server,
    tr(`${u.name}: пароль изменён`, `${u.name}: password changed`),
    async () => {
      if (u.name !== server.username) return change();
      // The app logs in (or runs sudo) with this password: it has to know the new one.
      const old = await loadSecret(server.id);
      const known = !!old?.password;
      return withAccess(
        server,
        async () => {
          const r = await change();
          if (known) await saveSecret(server.id, { ...old, password });
          return r;
        },
        { onUndo: async () => known && saveSecret(server.id, old) },
      );
    },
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
        `H=$(homeof ${n})`,
        '[ -n "$H" ]',
        'install -d -m 700 "$H/.ssh"',
        'f="$H/.ssh/authorized_keys"',
        'if [ -s "$f" ] && [ -n "$(tail -c 1 "$f")" ]; then echo >> "$f"; fi',
        `grep -qF -- ${shq(` ${parseKeyLine(key)!.blob}`)} "$f" 2>/dev/null || printf '%s\\n' ${shq(key.trim())} >> "$f"`,
        'chmod 600 "$f"',
        `chown -R ${n}:"$(id -gn ${n})" "$H/.ssh"`,
        'if command -v restorecon >/dev/null 2>&1; then restorecon -R "$H/.ssh" || true; fi',
      ].join('\n'),
      tr('Ключ не добавлен', 'Key not added'),
    ),
  );
}

export type UserDetail = { keys: AuthorizedKey[]; homeBytes: number | null };

/** The user's keys and how much their folder takes. */
export function userDetailCommand(name: string) {
  return [
    HELPERS,
    `H=$(homeof ${shq(name)})`,
    'echo __KEYS__; cat "$H/.ssh/authorized_keys" 2>/dev/null; echo',
    'T=; command -v timeout >/dev/null 2>&1 && T="timeout 8"',
    'S=$($T du -skx "$H" 2>/dev/null) && echo "size=${S%%[!0-9]*}"',
    'echo __DETAIL_OK__',
  ].join('\n');
}

export function parseUserDetail(stdout: string): UserDetail {
  if (!stdout.includes('__DETAIL_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server did not answer'));
  const size = stdout.match(/^size=(\d+)/m);
  return {
    keys: parseAuthorizedKeys(stdout.split('__KEYS__')[1]?.replace(/\r/g, '') ?? ''),
    homeBytes: size ? Number(size[1]) * 1024 : null,
  };
}

export function removeUserKey(server: Server, u: ServerUser, key: AuthorizedKey) {
  if (u.isMe)
    throw new Error(
      tr(
        'Свои ключи отзывают на экране «SSH-ключи»: там видно, каким входит приложение',
        'Revoke your own keys on the SSH keys screen: it shows which one the app uses',
      ),
    );
  return logged(
    server,
    tr(`${u.name}: SSH-ключ отозван`, `${u.name}: SSH key revoked`),
    () =>
      sh(
        server,
        [
          `HOME=$(homeof ${shq(u.name)}); [ -n "$HOME" ] || exit 1`,
          revokeKeyCommand(key.blob),
        ].join('\n'),
        tr('Ключ не отозван', 'Key not revoked'),
      ),
    key.comment || key.fingerprint,
  );
}

/**
 * Stops the script before anything is touched when the home folder isn't simply this
 * user's own: outside /home, shared, a mount, with a database or a container's data in it.
 */
function homeGuard(n: string) {
  const no = (ru: string, en: string) =>
    `{ echo "${tr(`Папка не удалена: ${ru}. Пользователь остался, его можно удалить без папки`, `The folder was not deleted: ${en}. The user is still there and can be deleted without it`)}" >&2; exit 1; }`;
  return [
    `H=$(homeof ${n}); H=${'$'}{H%/}`,
    'if [ -e "$H" ]; then',
    `  case "$H" in *..*) false;; /home/?*|/usr/home/?*|/export/home/?*) true;; *) false;; esac || ${no('она не в /home', 'it is not under /home')}`,
    `  [ ! -L "$H" ] || ${no('это ссылка', 'it is a link')}`,
    `  ! awk -F: -v u=${n} -v h="$H" '$1 != u && ($6 == h || index($6, h "/") == 1) { f = 1 } END { exit !f }' /etc/passwd || ${no('ей пользуется другой пользователь', 'another user has it as home')}`,
    `  ! { mount 2>/dev/null | awk -v h="$H" '{ for (i = 1; i <= NF; i++) if ($i == h || index($i, h "/") == 1) f = 1 } END { exit !f }'; } || ${no('в ней подключён диск', 'a disk is mounted in it')}`,
    `  [ -z "$(find "$H" -maxdepth 6 \\( -name PG_VERSION -o -name ibdata1 -o -name WiredTiger -o -name dump.rdb -o -name appendonlydir \\) 2>/dev/null | head -n 1)" ] || ${no('в ней данные базы', 'it has database files in it')}`,
    '  if command -v docker >/dev/null 2>&1; then',
    `    ! { docker ps -aq 2>/dev/null | xargs docker inspect -f '{{range .Mounts}}{{println .Source}}{{end}}' 2>/dev/null | awk -v h="$H" '$0 == h || index($0, h "/") == 1 { f = 1 } END { exit !f }'; } || ${no('её используют контейнеры Docker', 'Docker containers use it')}`,
    '  fi',
    'fi',
  ].join('\n');
}

export function deleteUser(server: Server, info: UsersInfo, u: ServerUser, removeHome: boolean) {
  guard(info, u, tr('удалить', 'delete'));
  guardDatabase(u);
  const n = shq(u.name);
  const title = tr(
    `Пользователь ${u.name} удалён${removeHome ? ' с папкой' : ''}`,
    `User ${u.name} deleted${removeHome ? ' with home folder' : ''}`,
  );
  return logged(server, title, () =>
    sh(
      server,
      [
        ...(removeHome ? [homeGuard(n)] : []),
        // Programs get a chance to finish writing before they are killed.
        `killu TERM ${n}; sleep 2; killu KILL ${n}; sleep 1`,
        // Their cron jobs would go to the next user with this name.
        `command -v crontab >/dev/null 2>&1 && crontab -u ${n} -r 2>/dev/null`,
        `command -v loginctl >/dev/null 2>&1 && loginctl disable-linger ${n} 2>/dev/null`,
        `undoas ${n}`,
        'set -e',
        // Otherwise a future user with the same name would inherit these rights.
        dropSudoersLines(u.name, u.sudoFiles),
        `if command -v pw >/dev/null 2>&1; then pw userdel -n ${n}${removeHome ? ' -r' : ''}`,
        `elif command -v userdel >/dev/null 2>&1; then userdel ${removeHome ? '-r ' : ''}${n} 2>&1 | grep -v 'mail spool' >&2 || true`,
        `else deluser ${removeHome ? '--remove-home ' : ''}${n}; fi`,
        `if grep -q ${shq(`^${u.name}:`)} /etc/passwd; then echo "${tr('Пользователь не удалён', 'The user was not deleted')}" >&2; exit 1; fi`,
      ].join('\n'),
      tr('Не удалось удалить', 'Couldn’t delete'),
    ),
  );
}
