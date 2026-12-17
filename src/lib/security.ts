/**
 * Security audit over plain SSH (no agent release needed): sshd settings,
 * firewall, fail2ban, automatic updates, accounts, reboot, time sync.
 * Every fix is small, checked and, for sshd, rolled back if the app can't
 * log in afterwards.
 */
import { runShell, shq } from './agent';
import { loadSecret } from './secrets';
import { getServer, type Server } from './servers';
import { connectTo } from './ssh/connection-manager';

// ---------- the audit ----------

export const AUDIT_COMMAND = [
  'export LC_ALL=C',
  '( [ -r /etc/os-release ] && . /etc/os-release; echo "os=${ID:-} ${ID_LIKE:-}" )',
  'S=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)',
  'if [ -x "$S" ]; then',
  '  if out=$("$S" -T 2>&1); then',
  '    printf \'%s\\n\' "$out" | awk \'tolower($1) ~ /^(permitrootlogin|passwordauthentication|pubkeyauthentication|kbdinteractiveauthentication|challengeresponseauthentication|usepam|permitemptypasswords|port)$/ {print "sshd_" tolower($1) "=" tolower($2)}\'',
  '  else echo "sshd_error=$(printf %s "$out" | head -1)"; fi',
  'else echo sshd_error=none; fi',
  'grep -Eiq "^[[:space:]]*Include[[:space:]].*sshd_config\\.d" /etc/ssh/sshd_config 2>/dev/null && echo sshd_dropin=1',
  '[ -f /etc/ssh/sshd_config.d/00-servermonitor.conf ] && echo sm_conf=1',
  'if command -v ufw >/dev/null 2>&1; then echo "ufw=$(ufw status 2>/dev/null | head -1 | awk \'{print tolower($2)}\')"; fi',
  'if command -v systemctl >/dev/null 2>&1; then echo "firewalld=$(systemctl is-active firewalld 2>/dev/null)"; echo "f2b=$(systemctl is-active fail2ban 2>/dev/null)"; fi',
  'command -v fail2ban-client >/dev/null 2>&1 && echo f2b_installed=1',
  'if command -v nft >/dev/null 2>&1; then echo "nft_drop=$(nft list ruleset 2>/dev/null | grep -Ec \'hook input.*policy drop\')"; fi',
  'if command -v iptables >/dev/null 2>&1; then echo "ipt_rules=$(iptables -S INPUT 2>/dev/null | grep -c \'^-A INPUT\')"; echo "ipt_policy=$(iptables -S INPUT 2>/dev/null | awk \'/^-P INPUT/{print $3}\')"; fi',
  'if command -v apt-get >/dev/null 2>&1; then',
  '  echo pm=apt',
  "  dpkg-query -W -f='${Status}' unattended-upgrades 2>/dev/null | grep -q 'ok installed' && echo uu_installed=1",
  "  echo \"uu=$(apt-config dump 2>/dev/null | awk -F'\"' '/^APT::Periodic::Unattended-Upgrade /{print $2}')\"",
  'elif command -v dnf >/dev/null 2>&1; then',
  '  echo pm=dnf',
  '  for t in dnf-automatic.timer dnf-automatic-install.timer dnf5-automatic.timer; do [ "$(systemctl is-enabled $t 2>/dev/null)" = enabled ] && echo "dnfauto=$t"; done',
  'fi',
  '[ -r /etc/shadow ] && echo "empty_pw=$(awk -F: \'($2==""){printf "%s ", $1}\' /etc/shadow)"',
  'echo "uid0=$(awk -F: \'($3==0 && $1!="root"){printf "%s ", $1}\' /etc/passwd)"',
  '[ -f /var/run/reboot-required ] && echo reboot=1',
  'if command -v needs-restarting >/dev/null 2>&1; then needs-restarting -r >/dev/null 2>&1; [ $? -eq 1 ] && echo reboot=1; fi',
  'if command -v timedatectl >/dev/null 2>&1; then echo "ntp_sync=$(timedatectl show -p NTPSynchronized --value 2>/dev/null)"; echo "ntp=$(timedatectl show -p NTP --value 2>/dev/null)"; fi',
  'echo __AUDIT_OK__',
].join('\n');

type Raw = Record<string, string[]>;

export function parseRaw(stdout: string): Raw {
  const raw: Raw = {};
  for (const line of stdout.split('\n')) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim();
    if (!/^[a-z0-9_]+$/.test(k)) continue;
    (raw[k] ??= []).push(line.slice(i + 1).trim());
  }
  return raw;
}

export type CheckStatus = 'ok' | 'bad' | 'unknown';
export type Severity = 'critical' | 'warning' | 'info';

export type FixKind =
  'root-login' | 'password-login' | 'auto-updates' | 'lock-empty' | 'ntp' | 'open-network';

export type Check = {
  id: string;
  title: string;
  status: CheckStatus;
  severity: Severity;
  /** One line under the title: what is the case now. */
  detail: string;
  /** Why it matters / what the fix does. */
  advice?: string;
  fix?: FixKind;
  /** Extra data for the fix (user names). */
  users?: string[];
};

export type Audit = {
  checks: Check[];
  /** Our own sshd drop-in exists: offer to remove it. */
  ownSshdConf: boolean;
  dropinSupported: boolean;
  pm: 'apt' | 'dnf' | null;
  /** sshd keyword for keyboard-interactive auth on this OpenSSH. */
  kbdKeyword: 'KbdInteractiveAuthentication' | 'ChallengeResponseAuthentication';
};

const one = (raw: Raw, k: string) => raw[k]?.[0] ?? '';
const words = (s: string) => s.split(/\s+/).filter(Boolean);

export function parseAudit(stdout: string): Audit {
  if (!stdout.includes('__AUDIT_OK__')) throw new Error('Сервер не вернул результат проверки');
  const raw = parseRaw(stdout);
  const checks: Check[] = [];
  const sshdOk = !raw.sshd_error && !!raw.sshd_permitrootlogin;

  // SSH: root
  const root = one(raw, 'sshd_permitrootlogin');
  checks.push(
    !sshdOk
      ? {
          id: 'root',
          title: 'Вход под root',
          status: 'unknown',
          severity: 'critical',
          detail: 'Не удалось прочитать настройки sshd',
        }
      : root === 'yes'
        ? {
            id: 'root',
            title: 'Вход под root по паролю разрешён',
            status: 'bad',
            severity: 'critical',
            detail: 'Подобрать пароль root — главная цель ботов',
            advice:
              'Исправление: root сможет входить только по SSH-ключу (PermitRootLogin prohibit-password). Обычные пользователи не затрагиваются.',
            fix: 'root-login',
          }
        : {
            id: 'root',
            title: 'Вход под root',
            status: 'ok',
            severity: 'critical',
            detail: root === 'no' ? 'запрещён' : 'только по ключу',
          },
  );

  // SSH: passwords
  const kbdKey = raw.sshd_kbdinteractiveauthentication
    ? 'kbdinteractiveauthentication'
    : 'challengeresponseauthentication';
  const pwd =
    one(raw, 'sshd_passwordauthentication') === 'yes' ||
    (one(raw, `sshd_${kbdKey}`) === 'yes' && one(raw, 'sshd_usepam') === 'yes');
  checks.push(
    !sshdOk
      ? {
          id: 'password',
          title: 'Вход по паролю',
          status: 'unknown',
          severity: 'warning',
          detail: 'Не удалось прочитать настройки sshd',
        }
      : pwd
        ? {
            id: 'password',
            title: 'Вход по паролю включён',
            status: 'bad',
            severity: 'warning',
            detail: 'Пароль можно подбирать; ключ подобрать нельзя',
            advice:
              'Исправление выключит вход по паролю для всех пользователей SSH. Доступно, когда приложение само входит на сервер по ключу. sudo продолжит работать с паролем.',
            fix: 'password-login',
          }
        : {
            id: 'password',
            title: 'Вход по паролю',
            status: 'ok',
            severity: 'warning',
            detail: 'выключен, только по ключам',
          },
  );
  if (one(raw, 'sshd_permitemptypasswords') === 'yes') {
    checks.push({
      id: 'empty-ssh',
      title: 'SSH пускает с пустым паролем',
      status: 'bad',
      severity: 'critical',
      detail: 'PermitEmptyPasswords yes',
      advice: 'Исправляется вместе с выключением входа по паролю.',
      fix: 'password-login',
    });
  }

  // Firewall
  const fw =
    one(raw, 'ufw') === 'active'
      ? 'ufw'
      : one(raw, 'firewalld') === 'active'
        ? 'firewalld'
        : Number(one(raw, 'nft_drop')) > 0
          ? 'nftables'
          : Number(one(raw, 'ipt_rules')) > 0 || /DROP|REJECT/.test(one(raw, 'ipt_policy'))
            ? 'iptables'
            : null;
  checks.push(
    fw
      ? {
          id: 'firewall',
          title: 'Файрвол',
          status: 'ok',
          severity: 'warning',
          detail: `включён (${fw})`,
        }
      : {
          id: 'firewall',
          title: 'Файрвол не включён',
          status: 'bad',
          severity: 'warning',
          detail: 'Наружу доступен любой порт, который кто-то слушает',
          advice:
            'Установить и включить ufw можно на экране «Порты и файрвол» — SSH останется открытым.',
          fix: 'open-network',
        },
  );

  // fail2ban
  const f2b = one(raw, 'f2b') === 'active';
  checks.push(
    f2b
      ? {
          id: 'fail2ban',
          title: 'Защита от подбора (fail2ban)',
          status: 'ok',
          severity: 'info',
          detail: 'работает',
        }
      : {
          id: 'fail2ban',
          title: raw.f2b_installed
            ? 'fail2ban установлен, но не запущен'
            : 'Нет защиты от подбора паролей',
          status: sshdOk && !pwd ? 'ok' : 'bad',
          severity: sshdOk && !pwd ? 'info' : 'warning',
          detail:
            sshdOk && !pwd
              ? 'fail2ban нет, но вход по паролю выключен — подбирать нечего'
              : 'Боты могут бесконечно перебирать пароли',
          advice:
            'fail2ban блокирует IP после нескольких неудачных входов. Настраивается на экране «Порты и файрвол».',
          fix: sshdOk && !pwd ? undefined : 'open-network',
        },
  );

  // Automatic security updates
  const pm = one(raw, 'pm') === 'apt' ? 'apt' : one(raw, 'pm') === 'dnf' ? 'dnf' : null;
  const autoOn =
    pm === 'apt'
      ? !!raw.uu_installed && one(raw, 'uu') === '1'
      : pm === 'dnf'
        ? !!raw.dnfauto
        : null;
  checks.push(
    autoOn == null
      ? {
          id: 'updates',
          title: 'Автообновления безопасности',
          status: 'unknown',
          severity: 'warning',
          detail: 'Неизвестный менеджер пакетов',
        }
      : autoOn
        ? {
            id: 'updates',
            title: 'Автообновления безопасности',
            status: 'ok',
            severity: 'warning',
            detail:
              pm === 'apt' ? 'включены (unattended-upgrades)' : `включены (${one(raw, 'dnfauto')})`,
          }
        : {
            id: 'updates',
            title: 'Автообновления безопасности выключены',
            status: 'bad',
            severity: 'warning',
            detail: 'Исправления уязвимостей ставятся только вручную',
            advice:
              pm === 'apt'
                ? 'Исправление установит unattended-upgrades: раз в день он сам ставит только обновления безопасности.'
                : 'Исправление установит dnf-automatic и включит ежедневную установку только обновлений безопасности.',
            fix: 'auto-updates',
          },
  );

  // Accounts
  const empty = words(one(raw, 'empty_pw'));
  const uid0 = words(one(raw, 'uid0'));
  if (raw.empty_pw) {
    checks.push(
      empty.length
        ? {
            id: 'empty-pw',
            title: 'Пользователи без пароля',
            status: 'bad',
            severity: 'critical',
            detail: empty.join(', '),
            advice:
              'Исправление заблокирует пароль этих пользователей (passwd -l). Их SSH-ключи продолжат работать.',
            fix: 'lock-empty',
            users: empty,
          }
        : {
            id: 'empty-pw',
            title: 'Пустые пароли',
            status: 'ok',
            severity: 'critical',
            detail: 'нет',
          },
    );
  }
  if (uid0.length) {
    checks.push({
      id: 'uid0',
      title: 'Ещё пользователи с правами root (UID 0)',
      status: 'bad',
      severity: 'critical',
      detail: uid0.join(', '),
      advice:
        'Обычно так бывает только у root. Если вы их не создавали — это признак взлома. Проверьте /etc/passwd вручную.',
    });
  }

  // Reboot
  checks.push(
    raw.reboot
      ? {
          id: 'reboot',
          title: 'Нужна перезагрузка',
          status: 'bad',
          severity: 'info',
          detail: 'Обновлённое ядро или библиотеки ещё не используются',
          advice: 'Пока сервер не перезагружен, исправления части уязвимостей не действуют.',
        }
      : {
          id: 'reboot',
          title: 'Перезагрузка',
          status: 'ok',
          severity: 'info',
          detail: 'не требуется',
        },
  );

  // Time
  const sync = one(raw, 'ntp_sync');
  if (sync) {
    checks.push(
      sync === 'yes'
        ? {
            id: 'ntp',
            title: 'Синхронизация времени',
            status: 'ok',
            severity: 'info',
            detail: 'работает',
          }
        : {
            id: 'ntp',
            title: 'Время не синхронизируется',
            status: 'bad',
            severity: 'info',
            detail:
              one(raw, 'ntp') === 'yes' ? 'NTP включён, но синхронизации нет' : 'NTP выключен',
            advice:
              'Неверное время ломает сертификаты, логи и коды 2FA. Исправление включит NTP (timedatectl set-ntp true).',
            fix: one(raw, 'ntp') === 'yes' ? undefined : 'ntp',
          },
    );
  }

  return {
    checks,
    ownSshdConf: !!raw.sm_conf,
    dropinSupported: !!raw.sshd_dropin,
    pm,
    kbdKeyword:
      kbdKey === 'kbdinteractiveauthentication'
        ? 'KbdInteractiveAuthentication'
        : 'ChallengeResponseAuthentication',
  };
}

const WEIGHT: Record<Severity, number> = { critical: 3, warning: 2, info: 1 };

/** 0–100 by weight of the passed checks; null when nothing is known. */
export function auditScore(checks: Check[]) {
  const known = checks.filter((c) => c.status !== 'unknown');
  const total = known.reduce((s, c) => s + WEIGHT[c.severity], 0);
  if (!total) return null;
  const ok = known.filter((c) => c.status === 'ok').reduce((s, c) => s + WEIGHT[c.severity], 0);
  return Math.round((ok / total) * 100);
}

// ---------- fixes ----------

const CONF = '/etc/ssh/sshd_config.d/00-servermonitor.conf';
const RELOAD_SSHD =
  'systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || service ssh reload 2>/dev/null || service sshd reload 2>/dev/null || { [ -f /run/sshd.pid ] && kill -HUP "$(cat /run/sshd.pid)"; } || true';
const RESTORE = `restore() { if [ -f "$f.servermonitor-prev" ]; then mv -f "$f.servermonitor-prev" "$f"; else rm -f "$f"; fi; rm -f "$f.servermonitor-new"; }`;

type SshdSetting = { key: string; value: string; accept: string };

const SSHD_KEYS = new Set([
  'PermitRootLogin',
  'PasswordAuthentication',
  'KbdInteractiveAuthentication',
  'ChallengeResponseAuthentication',
  'PermitEmptyPasswords',
]);

/**
 * Writes settings into our own drop-in (read first, so it wins over the
 * main file and cloud-init's), validates with `sshd -t`, confirms the
 * effective values with `sshd -T`, then reloads. Any failure restores the
 * previous file.
 */
export function sshdApplyCommand(settings: SshdSetting[]) {
  for (const s of settings) {
    if (!SSHD_KEYS.has(s.key) || !/^[a-z-]+$/.test(s.value) || !/^[a-z|-]+$/.test(s.accept))
      throw new Error('Недопустимая настройка');
  }
  const keys = settings.map((s) => s.key).join('|');
  const lines = settings.map((s) => shq(`${s.key} ${s.value}`)).join(' ');
  const checks = settings
    .map(
      (s) =>
        `printf '%s\\n' "$eff" | grep -qxE ${shq(`${s.key.toLowerCase()} (${s.accept})`)} || { restore; echo "__OVERRIDDEN__ ${s.key}"; exit 0; }`,
    )
    .join('\n');
  return [
    'set -e',
    'export LC_ALL=C',
    `f=${CONF}`,
    'S=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)',
    'grep -Eiq "^[[:space:]]*Include[[:space:]].*sshd_config\\.d" /etc/ssh/sshd_config || { echo __NO_DROPIN__; exit 0; }',
    'mkdir -p /etc/ssh/sshd_config.d',
    'rm -f "$f.servermonitor-prev" "$f.servermonitor-new"',
    'if [ -f "$f" ]; then cp -p "$f" "$f.servermonitor-prev"; else touch "$f.servermonitor-new"; fi',
    RESTORE,
    't=$(mktemp)',
    `{ echo "# ServerMonitor: SSH security settings"; if [ -f "$f" ]; then grep -viE '^[[:space:]]*(#|(${keys})[[:space:]])' "$f" || true; fi; printf '%s\\n' ${lines}; } > "$t"`,
    'cat "$t" > "$f"; rm -f "$t"; chmod 644 "$f"',
    'if ! e=$("$S" -t 2>&1); then restore; echo "__INVALID__ $e"; exit 0; fi',
    'eff=$("$S" -T 2>/dev/null | tr "A-Z" "a-z")',
    checks,
    RELOAD_SSHD,
    'echo __APPLIED__',
  ].join('\n');
}

const SSHD_ROLLBACK = [`f=${CONF}`, RESTORE, 'restore', RELOAD_SSHD, 'echo __OK__'].join('\n');
const SSHD_CLEANUP = `f=${CONF}; rm -f "$f.servermonitor-prev" "$f.servermonitor-new"; echo __OK__`;
/** Removes the app's sshd settings entirely: back to the server's own config. */
export const SSHD_RESET = [
  `rm -f ${CONF} ${CONF}.servermonitor-prev ${CONF}.servermonitor-new`,
  RELOAD_SSHD,
  'echo __OK__',
].join('\n');

/** A brand-new connection with the saved login: proves the app still gets in. */
async function verifyLogin(server: Server) {
  const conn = await connectTo(server, await loadSecret(server.id));
  try {
    const r = await conn.exec('echo __LOGIN_OK__');
    if (!r.stdout.includes('__LOGIN_OK__')) throw new Error('Сервер не ответил');
  } finally {
    await conn.disconnect().catch(() => {});
  }
}

const tail = (r: { stdout: string; stderr: string }) =>
  (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n');

async function applySshd(server: Server, settings: SshdSetting[]) {
  const r = await runShell(server, sshdApplyCommand(settings), { root: true });
  const out = r.stdout;
  if (out.includes('__NO_DROPIN__'))
    throw new Error(
      'Эта версия sshd не читает /etc/ssh/sshd_config.d, поэтому приложение не меняет настройки — исправьте /etc/ssh/sshd_config вручную.',
    );
  const invalid = out.match(/__INVALID__ (.*)/);
  if (invalid) throw new Error(`sshd отклонил настройку, всё возвращено как было: ${invalid[1]}`);
  const over = out.match(/__OVERRIDDEN__ (\w+)/);
  if (over)
    throw new Error(
      `${over[1]} задан в другом месте конфигурации (например, в блоке Match), изменение не подействовало. Всё возвращено как было.`,
    );
  if (!out.includes('__APPLIED__')) throw new Error(tail(r) || 'Не удалось применить настройку');
  try {
    await verifyLogin(getServer(server.id) ?? server);
  } catch (e) {
    await runShell(server, SSHD_ROLLBACK, { root: true }).catch(() => {});
    throw new Error(
      `После изменения приложение не смогло войти заново (${e instanceof Error ? e.message : String(e)}), поэтому настройки возвращены как было.`,
    );
  }
  await runShell(server, SSHD_CLEANUP, { root: true }).catch(() => {});
}

const AUTO_UPDATES_APT = [
  'set -e',
  'export DEBIAN_FRONTEND=noninteractive',
  "if ! dpkg-query -W -f='${Status}' unattended-upgrades 2>/dev/null | grep -q 'ok installed'; then",
  '  apt-get install -y -q unattended-upgrades >/dev/null 2>&1 || { apt-get update -q >/dev/null 2>&1; apt-get install -y -q unattended-upgrades >/dev/null; }',
  'fi',
  `printf '%s\\n' 'APT::Periodic::Update-Package-Lists "1";' 'APT::Periodic::Unattended-Upgrade "1";' > /etc/apt/apt.conf.d/20auto-upgrades`,
  'systemctl enable --now unattended-upgrades >/dev/null 2>&1 || true',
  'echo __OK__',
].join('\n');

const AUTO_UPDATES_DNF = [
  'set -e',
  'dnf install -y -q dnf-automatic >/dev/null',
  'c=/etc/dnf/automatic.conf',
  '[ -f "$c" ] || { echo "Нет файла $c" >&2; exit 1; }',
  'sed -i -E \'s/^[[:space:]]*upgrade_type[[:space:]]*=.*/upgrade_type = security/; s/^[[:space:]]*apply_updates[[:space:]]*=.*/apply_updates = yes/\' "$c"',
  'systemctl enable --now dnf-automatic.timer >/dev/null',
  'echo __OK__',
].join('\n');

async function runFix(server: Server, command: string) {
  const r = await runShell(server, command, { root: true });
  if (!r.stdout.includes('__OK__')) throw new Error(tail(r) || 'Команда не выполнилась');
}

/** Why a fix can't run for this server right now, or null. */
export function fixBlocker(server: Server, check: Check, audit: Audit): string | null {
  if (check.fix === 'root-login' || check.fix === 'password-login') {
    if (!audit.dropinSupported)
      return 'Эта версия sshd не читает /etc/ssh/sshd_config.d — настройку нужно менять вручную.';
    if (server.authType !== 'key') {
      if (check.fix === 'password-login')
        return 'Приложение само входит на этот сервер по паролю. Сначала перейдите на вход по SSH-ключу: экран сервера → «Добавить SSH-ключ на сервер».';
      if (server.username === 'root')
        return 'Приложение входит под root по паролю. Сначала перейдите на вход по SSH-ключу: экран сервера → «Добавить SSH-ключ на сервер».';
    }
  }
  if (check.fix === 'auto-updates' && !audit.pm) return 'Неизвестный менеджер пакетов.';
  return null;
}

export async function applyFix(server: Server, check: Check, audit: Audit) {
  switch (check.fix) {
    case 'root-login':
      return applySshd(server, [
        {
          key: 'PermitRootLogin',
          value: 'prohibit-password',
          accept: 'prohibit-password|without-password',
        },
      ]);
    case 'password-login':
      return applySshd(server, [
        { key: 'PasswordAuthentication', value: 'no', accept: 'no' },
        { key: audit.kbdKeyword, value: 'no', accept: 'no' },
        { key: 'PermitEmptyPasswords', value: 'no', accept: 'no' },
      ]);
    case 'auto-updates':
      return runFix(server, audit.pm === 'dnf' ? AUTO_UPDATES_DNF : AUTO_UPDATES_APT);
    case 'lock-empty': {
      const users = (check.users ?? []).filter((u) => /^[a-z_][a-z0-9_.-]*\$?$/i.test(u));
      if (!users.length) return;
      return runFix(
        server,
        `set -e\nfor u in ${users.map(shq).join(' ')}; do passwd -l "$u" >/dev/null; done\necho __OK__`,
      );
    }
    case 'ntp':
      return runFix(server, 'timedatectl set-ntp true && echo __OK__');
    default:
      return;
  }
}

export async function resetSshdSettings(server: Server) {
  await runFix(server, SSHD_RESET);
}
