/**
 * Security audit over plain SSH (no agent release needed): sshd settings,
 * firewall, fail2ban, automatic updates, accounts, reboot, time sync.
 * Every fix is small, checked and, for sshd, rolled back if the app can't
 * log in afterwards.
 */
import { osSupport, supportText } from './os-eol';
import { runShell, shq } from './agent';
import { loadSecret } from './secrets';
import { getServer, type Server } from './servers';
import { connectTo } from './ssh/connection-manager';
import { logged } from './action-log';
import { tr } from './i18n';
import { UFW_PROFILES } from './firewall';
import { MY_ADDRESS_COMMAND, parseMyAddress } from './blocked';
import {
  installCommand,
  parseStatus,
  setWhitelistCommand,
  startCommand,
  statusCommand,
} from './fail2ban';
import { ensurePlatform } from './platform';

// ---------- the audit ----------

export const AUDIT_COMMAND = [
  'export LC_ALL=C',
  '( [ -r /etc/os-release ] && . /etc/os-release; echo "os=${ID:-} ${ID_LIKE:-}"; echo "osver=${ID:-} ${VERSION_ID:-}" )',
  'S=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)',
  'if [ -x "$S" ]; then',
  '  if out=$("$S" -T 2>&1); then',
  '    printf \'%s\\n\' "$out" | awk \'tolower($1) ~ /^(permitrootlogin|passwordauthentication|pubkeyauthentication|kbdinteractiveauthentication|challengeresponseauthentication|usepam|permitemptypasswords|port)$/ {print "sshd_" tolower($1) "=" tolower($2)}\'',
  '  else echo "sshd_error=$(printf %s "$out" | head -1)"; fi',
  'else echo sshd_error=none; fi',
  `{ [ -f /etc/ssh/sshd_config.d/00-servermonitor.conf ] || grep -qxF '# ServerMonitor: SSH security settings' /etc/ssh/sshd_config 2>/dev/null; } && echo sm_conf=1`,
  'if command -v ufw >/dev/null 2>&1; then echo "ufw=$(ufw status 2>/dev/null | head -1 | awk \'{print tolower($2)}\')"; fi',
  'if command -v systemctl >/dev/null 2>&1; then echo "firewalld=$(systemctl is-active firewalld 2>/dev/null)"; echo "f2b=$(systemctl is-active fail2ban 2>/dev/null)"; fi',
  'command -v fail2ban-client >/dev/null 2>&1 && echo f2b_installed=1',
  // A firewall = incoming traffic denied by default: an input policy of drop, or a catch-all
  // drop/reject rule. fail2ban, Docker and Kubernetes add INPUT rules too — those don't count.
  'if command -v nft >/dev/null 2>&1; then echo "nft_drop=$(nft list ruleset 2>/dev/null | awk \'/hook input/ { inp = 1; if (/policy drop/) n++ } /^[[:space:]]*}/ { inp = 0 } inp && /^[[:space:]]*(counter( packets [0-9]+ bytes [0-9]+)?[[:space:]]+)?(drop|reject)([[:space:]]|$)/ { n++ } END { print n + 0 }\')"; fi',
  'if command -v iptables >/dev/null 2>&1; then echo "ipt_rules=$(iptables -S INPUT 2>/dev/null | grep -Ec \'^-A INPUT( -i [^ ]+)? -j (DROP|REJECT)\')"; echo "ipt_policy=$(iptables -S INPUT 2>/dev/null | awk \'/^-P INPUT/{print $3}\')"; fi',
  'if command -v apt-get >/dev/null 2>&1; then',
  '  echo pm=apt',
  "  dpkg-query -W -f='${Status}' unattended-upgrades 2>/dev/null | grep -q 'ok installed' && echo uu_installed=1",
  "  echo \"uu=$(apt-config dump 2>/dev/null | awk -F'\"' '/^APT::Periodic::Unattended-Upgrade /{print $2}')\"",
  'elif command -v dnf >/dev/null 2>&1; then',
  '  echo pm=dnf',
  '  for t in dnf-automatic.timer dnf-automatic-install.timer dnf5-automatic.timer; do [ "$(systemctl is-enabled $t 2>/dev/null)" = enabled ] && echo "dnfauto=$t"; done',
  'else for p in apk pacman zypper xbps-install emerge; do command -v $p >/dev/null 2>&1 && { echo "pm_other=$p"; break; }; done',
  'fi',
  '[ -r /etc/shadow ] && echo "empty_pw=$(awk -F: \'($2==""){printf "%s ", $1}\' /etc/shadow)"',
  'echo "uid0=$(awk -F: \'($3==0 && $1!="root"){printf "%s ", $1}\' /etc/passwd)"',
  '[ -f /var/run/reboot-required ] && echo reboot=1',
  'if command -v needs-restarting >/dev/null 2>&1; then needs-restarting -r >/dev/null 2>&1; [ $? -eq 1 ] && echo reboot=1; fi',
  'if command -v timedatectl >/dev/null 2>&1; then echo "ntp_sync=$(timedatectl show -p NTPSynchronized --value 2>/dev/null)"; echo "ntp=$(timedatectl show -p NTP --value 2>/dev/null)"; fi',
  // Listening sockets: proto, address, port, process (ss; BusyBox/old systems: netstat).
  'if command -v ss >/dev/null 2>&1; then ss -Hltunp 2>/dev/null | awk \'{ n = split($5, a, ":"); port = a[n]; addr = substr($5, 1, length($5) - length(port) - 1); p = "-"; if (match($0, /users:\\(\\("[^"]+"/)) p = substr($0, RSTART + 9, RLENGTH - 10); print "listen=" $1 " " addr " " port " " p }\';',
  'elif command -v netstat >/dev/null 2>&1; then netstat -ltunp 2>/dev/null | awk \'$1 ~ /^(tcp|udp)6?$/ { pr = $1; sub(/6$/, "", pr); n = split($4, a, ":"); port = a[n]; addr = substr($4, 1, length($4) - length(port) - 1); p = "-"; for (i = 6; i <= NF; i++) if ($i ~ /^[0-9]+\\//) { p = $i; sub(/^[0-9]+\\//, "", p); break } print "listen=" pr " " addr " " port " " p }\'; fi',
  // What the firewall lets in.
  'if [ "$(ufw status 2>/dev/null | head -1 | awk \'{print $2}\')" = active ]; then',
  '  ufw status verbose 2>/dev/null | awk \'/^Default:/ { print "ufw_default=" $2 }\'',
  '  ufw status 2>/dev/null | grep -E "[[:space:]]ALLOW( IN)?[[:space:]]" | sed "s/^/ufw_rule=/"',
  '  ufw status 2>/dev/null | sed -n "s/^\\(.*[^ ]\\) \\{2,\\}ALLOW.*/\\1/p" | sed "s/ (v6)$//" | sort -u | grep -v "^[0-9]" | while read -r app; do printf "ufw_app=%s|%s\\n" "$app" "$(ufw app info "$app" 2>/dev/null | sed -n "/^Ports\\{0,1\\}:/,\\$p" | tail -n +2 | tr -d " " | tr "\\n" " ")"; done',
  'fi',
  'if [ "$(systemctl is-active firewalld 2>/dev/null)" = active ] && command -v firewall-cmd >/dev/null 2>&1; then',
  '  echo "fwd_ports=$(firewall-cmd --list-ports 2>/dev/null)"',
  '  for s in $(firewall-cmd --list-services 2>/dev/null); do echo "fwd_ports=$(firewall-cmd --info-service="$s" 2>/dev/null | awk \'/^ +ports:/{ $1 = ""; print }\')"; done',
  'fi',
  // Who has sudo.
  'echo "sudo_me=${SUDO_USER:-${DOAS_USER:-$(id -un)}}"',
  // getent isn't on every BusyBox system: /etc/group then.
  // Groups: the usual ones plus every %group that sudoers grants; members incl. primary group.
  "SG=$(cat /etc/sudoers /etc/sudoers.d/* 2>/dev/null | grep -oE '^[[:space:]]*%[A-Za-z0-9_.-]+' | tr -d ' \\t%' | sort -u)",
  'for g in $(printf \'%s\\n\' sudo wheel admin $SG | sort -u); do l=$({ getent group "$g" 2>/dev/null || grep "^$g:" /etc/group 2>/dev/null; } | head -1); [ -n "$l" ] || continue; gid=$(printf %s "$l" | cut -d: -f3); pm=$(awk -F: -v g="$gid" \'$4 == g { printf "%s,", $1 }\' /etc/passwd); echo "sudo_group=$g $(printf %s "$l" | cut -d: -f4),$pm"; done',
  // doas (Alpine, some minimal systems): "permit [nopass] user|:group [as root]".
  'for f in /etc/doas.conf /etc/doas.d/*.conf /usr/local/etc/doas.conf; do [ -f "$f" ] && grep -E \'^[[:space:]]*permit[[:space:]]\' "$f" 2>/dev/null | sed "s|^|doas=$f |"; done',
  'for f in /etc/sudoers /etc/sudoers.d/*; do [ -f "$f" ] && grep -vE \'^[[:space:]]*(#|Defaults|@|[A-Z][A-Za-z_]*_Alias|$)\' "$f" 2>/dev/null | grep -E \'[[:space:]]ALL\' | sed "s|^|sudoers=$f |"; done',
  'grep -Eq "^[[:space:]]*auth[[:space:]].*pam_google_authenticator" /etc/pam.d/sshd 2>/dev/null && echo tfa=1',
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
  | 'root-login'
  | 'password-login'
  | 'auto-updates'
  | 'lock-empty'
  | 'ntp'
  | 'open-network'
  | 'fail2ban'
  | 'reboot'
  | 'sudo-review';

/** A user with sudo rights and where they come from. */
export type SudoUser = {
  user: string;
  /** Groups giving sudo (removable with gpasswd -d). */
  groups: string[];
  /** sudoers files naming the user directly (edited by hand). */
  files: string[];
  nopasswd: boolean;
  me: boolean;
};

/** A port reachable from outside. */
export type OpenPort = {
  proto: 'tcp' | 'udp';
  port: number;
  process: string;
  risk?: string;
  known: boolean;
  /** Published by Docker: ufw doesn't filter it. */
  docker: boolean;
};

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
  sudo?: SudoUser[];
  ports?: OpenPort[];
};

export type Audit = {
  checks: Check[];
  /** Our own sshd drop-in exists: offer to remove it. */
  ownSshdConf: boolean;
  pm: 'apt' | 'dnf' | null;
  /** sshd keyword for keyboard-interactive auth on this OpenSSH. */
  kbdKeyword: 'KbdInteractiveAuthentication' | 'ChallengeResponseAuthentication';
};

const one = (raw: Raw, k: string) => raw[k]?.[0] ?? '';
const words = (s: string) => s.split(/\s+/).filter(Boolean);

export function parseAudit(stdout: string): Audit {
  if (!stdout.includes('__AUDIT_OK__'))
    throw new Error(
      tr('Сервер не вернул результат проверки', 'The server returned no audit result'),
    );
  const raw = parseRaw(stdout);
  const checks: Check[] = [];
  const sshdOk = !raw.sshd_error && !!raw.sshd_permitrootlogin;

  const kbdKey = raw.sshd_kbdinteractiveauthentication
    ? 'kbdinteractiveauthentication'
    : 'challengeresponseauthentication';
  const pwd =
    one(raw, 'sshd_passwordauthentication') === 'yes' ||
    (one(raw, `sshd_${kbdKey}`) === 'yes' && one(raw, 'sshd_usepam') === 'yes');
  // Keyboard-interactive with a 2FA module asks for a code too.
  const pwdOn = pwd && !(raw.tfa && one(raw, 'sshd_passwordauthentication') !== 'yes');

  // SSH: root
  const root = one(raw, 'sshd_permitrootlogin');
  checks.push(
    !sshdOk
      ? {
          id: 'root',
          title: tr('Вход под root', 'Root login'),
          status: 'unknown',
          severity: 'critical',
          detail: tr('Не удалось прочитать настройки sshd', 'Couldn’t read sshd settings'),
        }
      : root === 'yes' && pwdOn
        ? {
            id: 'root',
            title: tr('Вход под root по паролю разрешён', 'Root can log in with a password'),
            status: 'bad',
            severity: 'critical',
            detail: tr(
              'Подобрать пароль root — главная цель ботов',
              'Guessing the root password is bots’ main goal',
            ),
            advice: tr(
              'root сможет входить только по SSH-ключу. Других пользователей это не затронет.',
              'root will only be able to log in with an SSH key. Other users aren’t affected.',
            ),
            fix: 'root-login',
          }
        : {
            id: 'root',
            title: tr('Вход под root', 'Root login'),
            status: 'ok',
            severity: 'critical',
            detail:
              root === 'no'
                ? tr('запрещён', 'disabled')
                : root === 'yes'
                  ? tr(
                      'разрешён, но пароли выключены — фактически только по ключу',
                      'allowed, but passwords are off — key only in practice',
                    )
                  : tr('только по ключу', 'key only'),
          },
  );

  // SSH: passwords
  checks.push(
    !sshdOk
      ? {
          id: 'password',
          title: tr('Вход по паролю', 'Password login'),
          status: 'unknown',
          severity: 'warning',
          detail: tr('Не удалось прочитать настройки sshd', 'Couldn’t read sshd settings'),
        }
      : pwd && raw.tfa && one(raw, 'sshd_passwordauthentication') !== 'yes'
        ? {
            id: 'password',
            title: tr('Вход по паролю', 'Password login'),
            status: 'ok',
            severity: 'warning',
            detail: tr(
              'с кодом двухфакторной защиты (у кого он настроен)',
              'with a two-factor code (for users who set it up)',
            ),
          }
        : pwd
          ? {
              id: 'password',
              title: tr('Вход по паролю включён', 'Password login is on'),
              status: 'bad',
              severity: 'warning',
              detail: tr(
                'Пароль можно подбирать; ключ подобрать нельзя',
                'Passwords can be guessed; keys can’t',
              ),
              advice: tr(
                'По SSH можно будет войти только по ключу, это касается всех пользователей. Пароль для sudo продолжит работать.',
                'Only keys will work for SSH, for every user. The sudo password keeps working.',
              ),
              fix: 'password-login',
            }
          : {
              id: 'password',
              title: tr('Вход по паролю', 'Password login'),
              status: 'ok',
              severity: 'warning',
              detail: tr('выключен, только по ключам', 'off, keys only'),
            },
  );
  if (one(raw, 'sshd_permitemptypasswords') === 'yes') {
    checks.push({
      id: 'empty-ssh',
      title: tr('SSH пускает с пустым паролем', 'SSH allows empty passwords'),
      status: 'bad',
      severity: 'critical',
      detail: 'PermitEmptyPasswords yes',
      advice: tr(
        'Исправляется вместе с выключением входа по паролю.',
        'Fixed together with turning off password login.',
      ),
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
          title: tr('Файрвол', 'Firewall'),
          status: 'ok',
          severity: 'warning',
          detail: tr(`включён (${fw})`, `on (${fw})`),
        }
      : {
          id: 'firewall',
          title: tr('Файрвол не включён', 'Firewall is off'),
          status: 'bad',
          severity: 'warning',
          detail: tr(
            'Наружу доступен любой порт, который кто-то слушает',
            'Any listening port is reachable from the internet',
          ),
          advice: tr(
            'Установить и включить ufw можно на экране «Порты и файрвол» — SSH останется открытым.',
            'You can install and turn on ufw on the Ports & firewall screen — SSH stays open.',
          ),
          fix: 'open-network',
        },
  );

  // fail2ban
  const f2b = one(raw, 'f2b') === 'active';
  checks.push(
    f2b
      ? {
          id: 'fail2ban',
          title: tr('Защита от подбора (fail2ban)', 'Brute-force protection (fail2ban)'),
          status: 'ok',
          severity: 'info',
          detail: tr('работает', 'running'),
        }
      : {
          id: 'fail2ban',
          title:
            sshdOk && !pwd
              ? tr('Защита от подбора паролей', 'Brute-force protection')
              : raw.f2b_installed
                ? tr('fail2ban установлен, но не запущен', 'fail2ban is installed but not running')
                : tr('Нет защиты от подбора паролей', 'No brute-force protection'),
          status: sshdOk && !pwd ? 'ok' : 'bad',
          severity: sshdOk && !pwd ? 'info' : 'warning',
          detail:
            sshdOk && !pwd
              ? tr(
                  'fail2ban нет, но вход по паролю выключен — подбирать нечего',
                  'No fail2ban, but password login is off — nothing to guess',
                )
              : tr(
                  'Боты могут бесконечно перебирать пароли',
                  'Bots can keep guessing passwords forever',
                ),
          advice: tr(
            'fail2ban блокирует адрес на час после 5 неверных паролей. Ваш текущий адрес попадёт в белый список. Установка занимает до минуты.',
            'fail2ban bans an address for an hour after 5 wrong passwords. Your current address goes to the whitelist. Installing takes up to a minute.',
          ),
          fix: sshdOk && !pwd ? undefined : 'fail2ban',
        },
  );

  // Automatic security updates
  const pm = one(raw, 'pm') === 'apt' ? 'apt' : one(raw, 'pm') === 'dnf' ? 'dnf' : null;
  const otherPm = one(raw, 'pm_other');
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
          title: tr('Автообновления безопасности', 'Automatic security updates'),
          status: 'unknown',
          severity: 'warning',
          detail: otherPm
            ? tr(
                `Для ${otherPm} приложение это не проверяет — обновляйте систему регулярно`,
                `The app doesn’t check this for ${otherPm} — update the system regularly`,
              )
            : tr('Неизвестный менеджер пакетов', 'Unknown package manager'),
        }
      : autoOn
        ? {
            id: 'updates',
            title: tr('Автообновления безопасности', 'Automatic security updates'),
            status: 'ok',
            severity: 'warning',
            detail:
              pm === 'apt'
                ? tr('включены (unattended-upgrades)', 'on (unattended-upgrades)')
                : tr(`включены (${one(raw, 'dnfauto')})`, `on (${one(raw, 'dnfauto')})`),
          }
        : {
            id: 'updates',
            title: tr(
              'Автообновления безопасности выключены',
              'Automatic security updates are off',
            ),
            status: 'bad',
            severity: 'warning',
            detail: tr(
              'Исправления уязвимостей ставятся только вручную',
              'Security fixes are installed only by hand',
            ),
            advice:
              pm === 'apt'
                ? tr(
                    'Раз в день сервер будет сам ставить обновления безопасности, остальные не тронет (unattended-upgrades).',
                    'Once a day the server installs security updates by itself and leaves the rest alone (unattended-upgrades).',
                  )
                : tr(
                    'Раз в день сервер будет сам ставить обновления безопасности, остальные не тронет (dnf-automatic).',
                    'Once a day the server installs security updates by itself and leaves the rest alone (dnf-automatic).',
                  ),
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
            title: tr('Пользователи без пароля', 'Users without a password'),
            status: 'bad',
            severity: 'critical',
            detail: empty.join(', '),
            advice: tr(
              'Войти с пустым паролем станет нельзя. SSH-ключи этих пользователей продолжат работать.',
              'Logging in with an empty password stops working. These users’ SSH keys keep working.',
            ),
            fix: 'lock-empty',
            users: empty,
          }
        : {
            id: 'empty-pw',
            title: tr('Пустые пароли', 'Empty passwords'),
            status: 'ok',
            severity: 'critical',
            detail: tr('нет', 'none'),
          },
    );
  }
  if (uid0.length) {
    checks.push({
      id: 'uid0',
      title: tr('Ещё пользователи с правами root (UID 0)', 'Other users with root rights (UID 0)'),
      status: 'bad',
      severity: 'critical',
      detail: uid0.join(', '),
      advice: tr(
        'Обычно так бывает только у root. Если вы их не создавали — это признак взлома. Проверьте /etc/passwd вручную.',
        'Normally only root has this. If you didn’t create them, it’s a sign of a break-in. Check /etc/passwd by hand.',
      ),
    });
  }

  // Sudo
  if (raw.sudo_me) checks.push(sudoCheck(raw));

  // Open ports
  if (raw.listen) checks.push(portsCheck(raw, fw));

  // OS still supported
  const [osId = '', osVer = ''] = (one(raw, 'osver') ?? '').split(' ');
  const support = osSupport(osId, osVer);
  if (support)
    checks.push(
      support.state === 'ok'
        ? {
            id: 'eol',
            title: tr('Версия ОС на поддержке', 'OS version is supported'),
            status: 'ok',
            severity: 'warning',
            detail: `${support.name}: ${supportText(support).toLowerCase()}`,
          }
        : {
            id: 'eol',
            title:
              support.state === 'ended'
                ? tr(
                    `${support.name} больше не поддерживается`,
                    `${support.name} is no longer supported`,
                  )
                : tr(
                    `Поддержка ${support.name} скоро закончится`,
                    `${support.name} support ends soon`,
                  ),
            status: 'bad',
            severity: support.state === 'ended' ? 'critical' : 'warning',
            detail: `${supportText(support)}${support.note ? ` (${support.note})` : ''}`,
            advice: tr(
              `Без поддержки новые уязвимости не исправляются.${support.next ? ` Обновитесь до ${support.next}` : ' Обновитесь до новой версии'} — лучше на новом сервере с переносом данных.`,
              `Without support, new vulnerabilities don’t get fixed.${support.next ? ` Upgrade to ${support.next}` : ' Upgrade to a newer version'} — ideally on a new server, moving your data over.`,
            ),
          },
    );

  // Reboot
  checks.push(
    raw.reboot
      ? {
          id: 'reboot',
          title: tr('Нужна перезагрузка', 'Reboot required'),
          status: 'bad',
          severity: 'info',
          detail: tr(
            'Обновлённое ядро или библиотеки ещё не используются',
            'The updated kernel or libraries aren’t in use yet',
          ),
          advice: tr(
            'Пока сервер не перезагружен, исправления части уязвимостей не действуют.',
            'Until the server reboots, some security fixes don’t take effect.',
          ),
          fix: 'reboot',
        }
      : {
          id: 'reboot',
          title: tr('Перезагрузка', 'Reboot'),
          status: 'ok',
          severity: 'info',
          detail: tr('не требуется', 'not required'),
        },
  );

  // Time
  const sync = one(raw, 'ntp_sync');
  if (sync) {
    checks.push(
      sync === 'yes'
        ? {
            id: 'ntp',
            title: tr('Синхронизация времени', 'Time sync'),
            status: 'ok',
            severity: 'info',
            detail: tr('работает', 'working'),
          }
        : {
            id: 'ntp',
            title: tr('Время не синхронизируется', 'Time isn’t synced'),
            status: 'bad',
            severity: 'info',
            detail:
              one(raw, 'ntp') === 'yes'
                ? tr('NTP включён, но синхронизации нет', 'NTP is on but not synced')
                : tr('NTP выключен', 'NTP is off'),
            advice: tr(
              'Из-за неверного времени не работают сертификаты и коды 2FA. Сервер начнёт сверять часы по NTP.',
              'A wrong clock breaks certificates and 2FA codes. The server starts setting its clock over NTP.',
            ),
            fix: one(raw, 'ntp') === 'yes' ? undefined : 'ntp',
          },
    );
  }

  return {
    checks,
    ownSshdConf: !!raw.sm_conf,
    pm,
    kbdKeyword:
      kbdKey === 'kbdinteractiveauthentication'
        ? 'KbdInteractiveAuthentication'
        : 'ChallengeResponseAuthentication',
  };
}

// ---------- sudo ----------

const USER_RE = /^[a-z_][a-z0-9_.-]*\$?$/i;

export function parseSudo(raw: Raw): SudoUser[] {
  const me = one(raw, 'sudo_me');
  const map = new Map<string, SudoUser>();
  const get = (u: string) => {
    let x = map.get(u);
    if (!x) map.set(u, (x = { user: u, groups: [], files: [], nopasswd: false, me: u === me }));
    return x;
  };
  const groupMembers = new Map<string, string[]>();
  for (const line of raw.sudo_group ?? []) {
    const [g, list = ''] = line.split(' ');
    groupMembers.set(g, list.split(',').filter(Boolean));
  }
  // Groups only count when sudoers actually grants them.
  const granted = new Set<string>();
  const nopassGroups = new Set<string>();
  for (const line of raw.sudoers ?? []) {
    const m = line.match(/^(\S+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const [, file, who, rest] = m;
    const nopass = /NOPASSWD/.test(rest);
    // A User_List: "alice,bob ALL=(ALL) ALL"; a group is "%wheel".
    for (const w of who.split(',')) {
      if (w.startsWith('%')) {
        granted.add(w.slice(1));
        if (nopass) nopassGroups.add(w.slice(1));
        continue;
      }
      if (w === 'root' || !USER_RE.test(w)) continue;
      const u = get(w);
      if (!u.files.includes(file)) u.files.push(file);
      if (nopass) u.nopasswd = true;
    }
  }
  // doas rules: "permit [nopass|persist|keepenv|setenv {…}] user|:group [as root] [cmd …]".
  for (const line of raw.doas ?? []) {
    const m = line.match(/^(\S+)\s+permit\s+(.*)$/);
    if (!m) continue;
    const [, file, rest] = m;
    const tokens = rest
      .replace(/\{[^}]*\}/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    let i = 0;
    let nopass = false;
    while (i < tokens.length && /^(nopass|nolog|persist|keepenv|setenv)$/.test(tokens[i])) {
      if (tokens[i] === 'nopass') nopass = true;
      i++;
    }
    const who = tokens[i];
    if (!who) continue;
    if (tokens[i + 1] === 'as' && tokens[i + 2] && tokens[i + 2] !== 'root') continue;
    if (who.startsWith(':')) {
      granted.add(who.slice(1));
      if (nopass) nopassGroups.add(who.slice(1));
      continue;
    }
    if (who === 'root' || !USER_RE.test(who)) continue;
    const u = get(who);
    if (!u.files.includes(file)) u.files.push(file);
    if (nopass) u.nopasswd = true;
  }
  // No sudoers readable: assume the usual %sudo / %wheel / %admin rules.
  const groups = granted.size ? [...granted] : ['sudo', 'wheel', 'admin'];
  for (const g of groups) {
    for (const name of groupMembers.get(g) ?? []) {
      if (name === 'root' || !USER_RE.test(name)) continue;
      const u = get(name);
      if (!u.groups.includes(g)) u.groups.push(g);
      if (nopassGroups.has(g)) u.nopasswd = true;
    }
  }
  return [...map.values()].sort(
    (a, b) => Number(b.me) - Number(a.me) || a.user.localeCompare(b.user),
  );
}

function sudoCheck(raw: Raw): Check {
  const users = parseSudo(raw);
  const others = users.filter((u) => !u.me);
  const nopass = others.filter((u) => u.nopasswd);
  const list = users
    .map(
      (u) =>
        `${u.user}${u.me ? tr(' (вы)', ' (you)') : ''}${u.nopasswd ? tr(' — без пароля', ' — no password') : ''}`,
    )
    .join(', ');
  if (!others.length)
    return {
      id: 'sudo',
      title: tr('Права sudo', 'sudo rights'),
      status: 'ok',
      severity: 'info',
      detail: users.length
        ? tr(`только ${users[0].user} (вы)`, `only ${users[0].user} (you)`)
        : tr('только root', 'root only'),
      sudo: users,
    };
  return {
    id: 'sudo',
    title: tr(
      `Права sudo ещё у ${others.length} ${others.length === 1 ? 'пользователя' : 'пользователей'}`,
      `${others.length} more ${others.length === 1 ? 'user has' : 'users have'} sudo rights`,
    ),
    status: 'bad',
    severity: nopass.length ? 'warning' : 'info',
    detail: list,
    advice: tr(
      `${nopass.length ? 'Без пароля sudo — значит, кто войдёт под этим пользователем, сразу получит root. ' : ''}Убедитесь, что все они нужны. Лишних можно убрать из sudo — сами пользователи, их файлы и ключи останутся.`,
      `${nopass.length ? 'Passwordless sudo means whoever logs in as that user gets root right away. ' : ''}Make sure they all need it. You can remove extra ones from sudo — the users, their files and keys stay.`,
    ),
    fix: 'sudo-review',
    sudo: users,
  };
}

async function removeFromSudoRaw(server: Server, u: SudoUser) {
  if (u.me)
    throw new Error(
      tr(
        'Нельзя убрать из sudo пользователя, под которым входит приложение',
        'Can’t remove the user the app logs in as from sudo',
      ),
    );
  if (!USER_RE.test(u.user) || !u.groups.length)
    throw new Error(
      tr('Этого пользователя нужно убрать вручную', 'This user has to be removed by hand'),
    );
  const groups = u.groups.filter((g) => /^[a-z_][a-z0-9_-]*$/.test(g));
  await runFix(
    server,
    `set -e\nfor g in ${groups.map(shq).join(' ')}; do gpasswd -d ${shq(u.user)} "$g" >/dev/null 2>&1 || deluser ${shq(u.user)} "$g" >/dev/null 2>&1 || pw groupmod "$g" -d ${shq(u.user)} >/dev/null; done\necho __OK__`,
  );
}

// ---------- open ports ----------

/** Things that must never face the internet. */
const RISKY: { ports?: number[]; procs?: RegExp; label: string }[] = [
  {
    ports: [2375, 2376],
    procs: /^dockerd$/,
    label: tr(
      'Docker API — полный root-доступ к серверу',
      'Docker API — full root access to the server',
    ),
  },
  { ports: [3306, 33060], procs: /^(mysqld|mariadbd)$/, label: 'MySQL / MariaDB' },
  { ports: [5432], procs: /^postgres/, label: 'PostgreSQL' },
  { ports: [6379, 6380], procs: /^redis/, label: 'Redis' },
  { ports: [27017, 27018], procs: /^mongo/, label: 'MongoDB' },
  { ports: [11211], procs: /^memcached$/, label: 'Memcached' },
  { ports: [9200, 9300], label: 'Elasticsearch' },
  { ports: [5984], label: 'CouchDB' },
  { ports: [8086], procs: /^influxd$/, label: 'InfluxDB' },
  { ports: [2379, 2380], procs: /^etcd$/, label: 'etcd' },
  { ports: [10250], procs: /^kubelet$/, label: 'kubelet' },
  { ports: [5672, 15672], procs: /^beam/, label: 'RabbitMQ' },
  { ports: [111], procs: /^rpcbind$/, label: 'rpcbind' },
  { ports: [139, 445], procs: /^smbd$/, label: 'Samba' },
  { ports: [5900, 5901], procs: /vnc/i, label: 'VNC' },
  { ports: [3389], procs: /^xrdp$/, label: 'RDP' },
  { ports: [631], procs: /^cupsd$/, label: 'CUPS' },
];

/** Usual internet-facing daemons. */
const KNOWN =
  /^(sshd|sshd-session|nginx|apache2|httpd|caddy|traefik|haproxy|lighttpd|envoy|openvpn|named|unbound|dnsmasq|pdns_server|master|dovecot|exim4?|smtpd|postfix|chronyd|ntpd|systemd-resolve|systemd-network|dhclient|avahi-daemon|turnserver|xray|v2ray|sing-box|hysteria|x-ui|3x-ui|ocserv|wg-quick|smagent|nebula|tailscaled|zerotier-one|cloudflared)$/;
const WEB_PORTS = new Set([22, 80, 443, 8443]);

function isLocalAddr(a: string) {
  const x = a.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  return (
    /^127\./.test(x) ||
    x === '::1' ||
    /^10\./.test(x) ||
    /^192\.168\./.test(x) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(x) ||
    /^(fd|fe80)/i.test(x) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(x) // CGNAT / Tailscale
  );
}

/** "22/tcp", "80,443/tcp", "8000:8100/tcp", "53" → matcher. */
function portSpecs(spec: string): ((port: number, proto: string) => boolean)[] {
  const out: ((port: number, proto: string) => boolean)[] = [];
  for (const part of spec.split(/[\s|]+/).filter(Boolean)) {
    const [ports, proto] = part.split('/');
    for (const p of ports.split(',')) {
      const [a, b] = p.split(/[:-]/).map(Number);
      if (!a) continue;
      const hi = b || a;
      out.push((port, pr) => port >= a && port <= hi && (!proto || proto === pr));
    }
  }
  return out;
}

export function parseOpenPorts(raw: Raw, fw: string | null) {
  const seen = new Map<string, OpenPort>();
  for (const line of raw.listen ?? []) {
    const [proto, addr, portS, proc = '-'] = line.split(' ');
    const port = Number(portS);
    if (!port || (proto !== 'tcp' && proto !== 'udp') || isLocalAddr(addr)) continue;
    const key = `${proto}/${port}`;
    if (seen.has(key)) continue;
    const process = proc === '-' ? '' : proc;
    // By process name; by port only when the process is unknown or a Docker proxy.
    const risk = RISKY.find(
      (r) =>
        !!r.procs?.test(process) ||
        ((!r.procs || !process || process === 'docker-proxy') && !!r.ports?.includes(port)),
    );
    seen.set(key, {
      proto,
      port,
      process,
      risk: risk?.label,
      known:
        !risk &&
        (KNOWN.test(process) ||
          (process === 'docker-proxy' && WEB_PORTS.has(port)) ||
          (!process && proto === 'udp')),
      docker: process === 'docker-proxy',
    });
  }
  let allowed: ((port: number, proto: string) => boolean) | null = null;
  if (fw === 'ufw') {
    if (one(raw, 'ufw_default') === 'allow') allowed = () => true;
    else {
      const apps = new Map<string, string>();
      for (const l of raw.ufw_app ?? []) {
        const [name, ports = ''] = l.split('|');
        // Profile lines were once joined with commas: "137,138/udp,139,445/tcp,".
        const spec = ports
          .replace(/(\/(?:tcp|udp)),/g, '$1 ')
          .replace(/,\s*$/, '')
          .trim();
        apps.set(name, spec || UFW_PROFILES[name] || '');
      }
      const specs: ((port: number, proto: string) => boolean)[] = [];
      for (const l of raw.ufw_rule ?? []) {
        const m = l.match(/^(.+?)\s{2,}ALLOW(?: IN)?\s{2,}(.+?)\s*$/);
        if (!m) continue;
        const target = m[1].replace(/ \(v6\)$/, '');
        const from = m[2];
        if (!/^Anywhere/.test(from)) continue; // limited to some addresses
        if (/^Anywhere/.test(target)) {
          specs.push(() => true);
          continue;
        }
        // "80/tcp on eth0": the interface doesn't change which port is open.
        specs.push(...portSpecs(apps.get(target) || target.split(' ')[0]));
      }
      allowed = (port, proto) => specs.some((f) => f(port, proto));
    }
  } else if (fw === 'firewalld') {
    const specs = portSpecs((raw.fwd_ports ?? []).join(' '));
    allowed = (port, proto) => specs.some((f) => f(port, proto));
  }
  const all = [...seen.values()].sort((a, b) => a.port - b.port);
  // Docker publishes around ufw/firewalld; nftables/iptables rules we can't read reliably.
  const open = all.filter((p) => p.docker || !allowed || allowed(p.port, p.proto));
  return { open, filtered: !!allowed };
}

const portName = (p: OpenPort) =>
  `${p.port}${p.proto === 'udp' ? '/udp' : ''}${p.process ? ` (${p.docker ? 'Docker' : p.process})` : ''}`;

function portsCheck(raw: Raw, fw: string | null): Check {
  const { open, filtered } = parseOpenPorts(raw, fw);
  const risky = open.filter((p) => p.risk);
  const unknown = open.filter((p) => !p.risk && !p.known);
  const maybe =
    fw && !filtered
      ? tr(' (если файрвол их не закрывает)', ' (unless the firewall blocks them)')
      : '';
  const dockerNote = open.some((p) => p.docker && (p.risk || !p.known))
    ? tr(
        ' Порты Docker ufw не закрывает: уберите публикацию (ports:) или укажите 127.0.0.1:порт:порт.',
        ' ufw doesn’t block Docker ports: remove the publishing (ports:) or use 127.0.0.1:port:port.',
      )
    : '';
  if (risky.length)
    return {
      id: 'ports',
      title: `${tr('Открыто в интернет', 'Open to the internet')}: ${[...new Set(risky.map((p) => p.risk!.split(' — ')[0]))].join(', ')}`,
      status: 'bad',
      severity: 'critical',
      detail: `${tr('Порты', 'Ports')} ${risky.map(portName).join(', ')}${maybe}${unknown.length ? `. ${tr('Ещё открыты', 'Also open')}: ${unknown.map(portName).join(', ')}` : ''}`,
      advice: `${risky.map((p) => p.risk).find((r) => r?.includes(' — ')) ?? tr('Такие сервисы часто доступны без пароля или с паролем по умолчанию — их взламывают в первую очередь.', 'Such services often work without a password or with a default one — they get hacked first.')} ${tr('Закройте порт в файрволе или настройте программу слушать только 127.0.0.1.', 'Close the port in the firewall or make the program listen on 127.0.0.1 only.')}${dockerNote}`,
      fix: 'open-network',
      ports: open,
    };
  if (unknown.length)
    return {
      id: 'ports',
      title: tr('Открыты незнакомые порты', 'Unfamiliar ports are open'),
      status: 'bad',
      severity: 'info',
      detail: `${unknown.map(portName).join(', ')}${maybe}`,
      advice: `${tr('Убедитесь, что так и задумано. Если программа нужна только самому серверу, закройте порт в файрволе.', 'Make sure that’s intended. If only the server itself needs the program, close the port in the firewall.')}${dockerNote}`,
      fix: 'open-network',
      ports: open,
    };
  return {
    id: 'ports',
    title: tr('Открытые порты', 'Open ports'),
    status: 'ok',
    severity: 'warning',
    detail: open.length
      ? `${tr('только известные', 'known only')}: ${open.map(portName).join(', ')}`
      : tr('наружу ничего не слушает', 'nothing listens on the internet'),
    ports: open,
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
/** Reloads sshd under any init: systemd, OpenRC, SysV, runit, FreeBSD rc, or by pid. */
export const RELOAD_SSHD =
  'systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || rc-service sshd reload 2>/dev/null || service ssh reload 2>/dev/null || service sshd reload 2>/dev/null || sv hup sshd 2>/dev/null || { for pf in /run/sshd.pid /var/run/sshd.pid; do [ -f $pf ] && kill -HUP "$(cat $pf)" && break; done; } || true';
const MAIN = '/etc/ssh/sshd_config';
const BLOCK = '# ServerMonitor: SSH security settings';
const BLOCK_END = '# ServerMonitor: SSH security settings end';
const RESTORE = [
  'restore() {',
  '  if [ -f "$m.servermonitor-prev" ]; then cat "$m.servermonitor-prev" > "$m"; rm -f "$m.servermonitor-prev"; fi',
  '  if [ -f "$f.servermonitor-prev" ]; then mv -f "$f.servermonitor-prev" "$f"; elif [ -f "$f.servermonitor-new" ]; then rm -f "$f"; fi',
  '  rm -f "$f.servermonitor-new"',
  '}',
].join('\n');
/** sshd_config without our block. */
const WITHOUT_BLOCK = `awk -v a='${BLOCK}' -v b='${BLOCK_END}' '$0 == a { skip = 1; next } skip && $0 == b { skip = 0; next } !skip'`;

export type SshdSetting = { key: string; value: string; accept: string };

const SSHD_KEYS = new Set([
  'PermitRootLogin',
  'PasswordAuthentication',
  'KbdInteractiveAuthentication',
  'ChallengeResponseAuthentication',
  'PermitEmptyPasswords',
  'UsePAM',
]);

/**
 * Writes settings where they win: sshd takes the first value it meets. That is our own file
 * in sshd_config.d when the main config includes the folder before setting any of these
 * itself, else (old configs kept through upgrades, hosters' images) a marked block at the top
 * of sshd_config. Validates with `sshd -t`, confirms the effective values with `sshd -T`,
 * then reloads. Any failure restores the previous files.
 */
export function sshdApplyCommand(settings: SshdSetting[]) {
  for (const s of settings) {
    if (!SSHD_KEYS.has(s.key) || !/^[a-z-]+$/.test(s.value) || !/^[a-z|-]+$/.test(s.accept))
      throw new Error(tr('Недопустимая настройка', 'Invalid setting'));
  }
  const keys = settings.map((s) => s.key).join('|');
  const lines = settings.map((s) => shq(`${s.key} ${s.value}`)).join(' ');
  const checks = settings
    .map(
      (s) =>
        `printf '%s\\n' "$eff" | grep -qxE ${shq(`${s.key.toLowerCase()} (${s.accept})`)} || { restore; echo "__OVERRIDDEN__ ${s.key}"; exit 0; }`,
    )
    .join('\n');
  // Earlier settings of ours stay, except the ones being set.
  const keep = `grep -viE '^[[:space:]]*(#|(${keys})[[:space:]]|$)' || true`;
  return [
    'set -e',
    'export LC_ALL=C',
    `f=${CONF}; m=${MAIN}`,
    'S=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)',
    '[ -f "$m" ] || { echo __NO_CONFIG__; exit 0; }',
    `first=$(awk '{ k = tolower($1) } k == "include" && /sshd_config\\.d/ { print "dropin"; exit } k ~ /^(match|${[...SSHD_KEYS].map((k) => k.toLowerCase()).join('|')})$/ { exit }' "$m")`,
    'rm -f "$f.servermonitor-prev" "$f.servermonitor-new" "$m.servermonitor-prev"',
    RESTORE,
    't=$(mktemp)',
    'if [ "$first" = dropin ]; then',
    '  mkdir -p /etc/ssh/sshd_config.d',
    '  if [ -f "$f" ]; then cp -p "$f" "$f.servermonitor-prev"; else touch "$f.servermonitor-new"; fi',
    `  { echo '${BLOCK}'; if [ -f "$f" ]; then cat "$f" | ${keep}; fi; printf '%s\\n' ${lines}; } > "$t"`,
    '  cat "$t" > "$f"; chmod 644 "$f"',
    'else',
    '  cp -p "$m" "$m.servermonitor-prev"',
    `  { echo '${BLOCK}'; awk -v a='${BLOCK}' -v b='${BLOCK_END}' '$0 == a { on = 1; next } $0 == b { on = 0 } on' "$m" | ${keep}; printf '%s\\n' ${lines}; echo '${BLOCK_END}'; ${WITHOUT_BLOCK} "$m"; } > "$t"`,
    // cat keeps the owner, the mode and the SELinux label.
    '  cat "$t" > "$m"',
    'fi',
    'rm -f "$t"',
    'if ! e=$("$S" -t 2>&1); then restore; echo "__INVALID__ $e"; exit 0; fi',
    'eff=$("$S" -T 2>/dev/null | tr "A-Z" "a-z")',
    checks,
    RELOAD_SSHD,
    'echo __APPLIED__',
  ].join('\n');
}

const SSHD_ROLLBACK = [`f=${CONF}; m=${MAIN}`, RESTORE, 'restore', RELOAD_SSHD, 'echo __OK__'].join(
  '\n',
);
const SSHD_CLEANUP = `f=${CONF}; m=${MAIN}; rm -f "$f.servermonitor-prev" "$f.servermonitor-new" "$m.servermonitor-prev"; echo __OK__`;
/** Removes the app's sshd settings entirely: back to the server's own config. */
export const SSHD_RESET = [
  `rm -f ${CONF} ${CONF}.servermonitor-prev ${CONF}.servermonitor-new ${MAIN}.servermonitor-prev`,
  `if grep -qxF '${BLOCK}' ${MAIN} 2>/dev/null; then t=$(mktemp) && ${WITHOUT_BLOCK} ${MAIN} > "$t" && [ -s "$t" ] && cat "$t" > ${MAIN}; rm -f "$t"; fi`,
  RELOAD_SSHD,
  'echo __OK__',
].join('\n');

/** A brand-new connection with the saved login: proves the app still gets in. */
export async function verifyLogin(server: Server) {
  const conn = await connectTo(server, await loadSecret(server.id));
  try {
    const r = await conn.exec('echo __LOGIN_OK__');
    if (!r.stdout.includes('__LOGIN_OK__'))
      throw new Error(tr('Сервер не ответил', 'The server didn’t respond'));
  } finally {
    await conn.disconnect().catch(() => {});
  }
}

const tail = (r: { stdout: string; stderr: string }) =>
  (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n');

export async function applySshd(server: Server, settings: SshdSetting[]) {
  const r = await runShell(server, sshdApplyCommand(settings), { root: true });
  const out = r.stdout;
  if (out.includes('__NO_CONFIG__'))
    throw new Error(
      tr('На сервере нет файла /etc/ssh/sshd_config.', 'There is no /etc/ssh/sshd_config.'),
    );
  const invalid = out.match(/__INVALID__ (.*)/);
  if (invalid)
    throw new Error(
      tr(
        `sshd отклонил настройку, всё возвращено как было: ${invalid[1]}`,
        `sshd rejected the setting, everything was rolled back: ${invalid[1]}`,
      ),
    );
  const over = out.match(/__OVERRIDDEN__ (\w+)/);
  if (over)
    throw new Error(
      tr(
        `${over[1]} задан в другом месте конфигурации (например, в блоке Match), изменение не подействовало. Всё возвращено как было.`,
        `${over[1]} is set elsewhere in the config (for example, in a Match block), so the change had no effect. Everything was rolled back.`,
      ),
    );
  if (!out.includes('__APPLIED__'))
    throw new Error(tail(r) || tr('Не удалось применить настройку', 'Couldn’t apply the setting'));
  try {
    await verifyLogin(getServer(server.id) ?? server);
  } catch (e) {
    await runShell(server, SSHD_ROLLBACK, { root: true }).catch(() => {});
    throw new Error(
      tr(
        `После изменения приложение не смогло войти заново (${e instanceof Error ? e.message : String(e)}), поэтому настройки возвращены как было.`,
        `After the change the app couldn’t log in again (${e instanceof Error ? e.message : String(e)}), so the settings were rolled back.`,
      ),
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
  'c=/etc/dnf/automatic.conf',
  // dnf5 (Fedora 41+): the plugin has no config file of its own in /etc — write one.
  'if dnf --version 2>/dev/null | grep -qi dnf5; then',
  '  dnf install -y -q dnf5-plugin-automatic >/dev/null',
  '  [ -f "$c" ] || printf \'%s\\n\' "[commands]" "upgrade_type = security" "apply_updates = yes" > "$c"',
  '  T=dnf5-automatic.timer',
  'else',
  '  dnf install -y -q dnf-automatic >/dev/null',
  '  T=dnf-automatic.timer',
  'fi',
  `[ -f "$c" ] || { echo "${tr('Нет файла', 'No file')} $c" >&2; exit 1; }`,
  'grep -qE \'^[[:space:]]*upgrade_type\' "$c" || sed -i \'/^\\[commands\\]/a upgrade_type = security\' "$c"',
  'grep -qE \'^[[:space:]]*apply_updates\' "$c" || sed -i \'/^\\[commands\\]/a apply_updates = yes\' "$c"',
  'sed -i -E \'s/^[[:space:]]*upgrade_type[[:space:]]*=.*/upgrade_type = security/; s/^[[:space:]]*apply_updates[[:space:]]*=.*/apply_updates = yes/\' "$c"',
  'systemctl enable --now "$T" >/dev/null',
  'echo __OK__',
].join('\n');

async function runFix(server: Server, command: string) {
  const r = await runShell(server, command, { root: true });
  if (!r.stdout.includes('__OK__'))
    throw new Error(tail(r) || tr('Команда не выполнилась', 'The command failed'));
}

/** Why a fix can't run for this server right now, or null. */
export function fixBlocker(server: Server, check: Check, audit: Audit): string | null {
  if (check.fix === 'root-login' || check.fix === 'password-login') {
    if (server.authType !== 'key') {
      if (check.fix === 'password-login')
        return tr(
          'Приложение само входит на этот сервер по паролю. Сначала добавьте на него SSH-ключ: кнопка вверху этого экрана.',
          'The app itself logs in to this server with a password. Add an SSH key to it first: the button is at the top of this screen.',
        );
      if (server.username === 'root')
        return tr(
          'Приложение входит под root по паролю. Сначала добавьте на него SSH-ключ: кнопка вверху этого экрана.',
          'The app logs in as root with a password. Add an SSH key to it first: the button is at the top of this screen.',
        );
    }
  }
  if (check.fix === 'auto-updates' && !audit.pm)
    return tr('Неизвестный менеджер пакетов.', 'Unknown package manager.');
  return null;
}

/** Installs or starts fail2ban; the app's own address is whitelisted before it runs. */
async function turnOnFail2ban(server: Server) {
  const p = (await ensurePlatform(server)) ?? undefined;
  const me = parseMyAddress((await runShell(server, MY_ADDRESS_COMMAND)).stdout);
  const f = parseStatus(await runShell(server, statusCommand(p), { root: true }));
  const command = f.installed
    ? [
        ...(me && !f.whitelist.includes(me) ? [setWhitelistCommand([...f.whitelist, me], p)] : []),
        startCommand(p),
      ].join('\n')
    : installCommand(me ? [me] : [], server.port, p);
  const r = await runShell(server, command, { root: true });
  if (r.exitCode !== 0)
    throw new Error(tail(r) || tr('fail2ban не запустился', 'fail2ban did not start'));
}

async function applyFixRaw(server: Server, check: Check, audit: Audit) {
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
    case 'fail2ban':
      return turnOnFail2ban(server);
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

async function resetSshdSettingsRaw(server: Server) {
  await runFix(server, SSHD_RESET);
}

// ---------- journalled entry points ----------

const FIX_TITLE: Record<string, string> = {
  'root-login': tr('Запрещён вход root по паролю', 'Root password login disabled'),
  'password-login': tr('Выключен вход по паролю', 'Password login turned off'),
  'auto-updates': tr(
    'Включены автообновления безопасности',
    'Automatic security updates turned on',
  ),
  'lock-empty': tr('Заблокированы пустые пароли', 'Empty passwords locked'),
  ntp: tr('Включена синхронизация времени', 'Time sync turned on'),
  fail2ban: tr('Включён fail2ban', 'fail2ban turned on'),
};

export function applyFix(server: Server, check: Check, audit: Audit) {
  return logged(server, FIX_TITLE[check.fix ?? ''] ?? check.title, () =>
    applyFixRaw(server, check, audit),
  );
}

export function enableFail2ban(server: Server) {
  return logged(server, FIX_TITLE.fail2ban, () => turnOnFail2ban(server));
}

export function resetSshdSettings(server: Server) {
  return logged(
    server,
    tr('Сброс настроек SSH от приложения', 'Reset the app’s SSH settings'),
    () => resetSshdSettingsRaw(server),
  );
}

export function removeFromSudo(server: Server, u: SudoUser) {
  return logged(server, tr(`${u.user} убран из sudo`, `${u.user} removed from sudo`), () =>
    removeFromSudoRaw(server, u),
  );
}
