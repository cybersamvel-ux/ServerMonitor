/**
 * Two-factor SSH login (TOTP, Google Authenticator PAM module) for
 * password logins: a password alone is no longer enough, it also takes a
 * 6-digit code. Key logins - the app's own included - don't change.
 *
 * Steps: install the PAM module → the server makes a secret (kept aside)
 * → the user adds it to an authenticator and the app checks a code →
 * activate: secret in place, PAM line, sshd asks via keyboard-interactive
 * → the app logs in anew; on failure everything goes back.
 */
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { applySshd } from './security';
import type { Server } from './servers';
import { tr } from './i18n';

const PAM = '/etc/pam.d/sshd';
const LINE = 'auth required pam_google_authenticator.so nullok';
const NEW = '.google_authenticator.servermonitor-new';

const USER_RE = /^[a-z_][a-z0-9_.-]*\$?$/i;

export const TFA_STATUS_COMMAND = [
  'export LC_ALL=C',
  'U=${SUDO_USER:-$(id -un)}',
  'echo "user=$U"',
  'H=$(getent passwd "$U" | cut -d: -f6)',
  '[ -n "$H" ] && [ -f "$H/.google_authenticator" ] && echo secret=1',
  `grep -Eq "^[[:space:]]*auth[[:space:]].*pam_google_authenticator" ${PAM} 2>/dev/null && echo pam=1`,
  'for d in /lib /lib64 /usr/lib /usr/lib64; do find "$d" -name pam_google_authenticator.so 2>/dev/null | head -1; done | head -1 | sed "s/^/module=/"',
  'S=$(command -v sshd 2>/dev/null || echo /usr/sbin/sshd)',
  '"$S" -T 2>/dev/null | awk \'tolower($1) ~ /^(passwordauthentication|kbdinteractiveauthentication|challengeresponseauthentication|usepam|authenticationmethods)$/ { print "sshd_" tolower($1) "=" tolower($2) }\'',
  'if command -v apt-get >/dev/null 2>&1; then echo pm=apt; elif command -v dnf >/dev/null 2>&1; then echo pm=dnf; elif command -v yum >/dev/null 2>&1; then echo pm=yum; fi',
  'command -v base32 >/dev/null 2>&1 && echo base32=1',
  'echo __TFA_OK__',
].join('\n');

export type TfaStatus = {
  user: string;
  /** The PAM module asks for a code at SSH login. */
  enabled: boolean;
  /** This user has a secret. */
  hasSecret: boolean;
  moduleInstalled: boolean;
  /** Password logins are on (PasswordAuthentication or keyboard-interactive via PAM). */
  passwordLogin: boolean;
  kbdKeyword: 'KbdInteractiveAuthentication' | 'ChallengeResponseAuthentication';
  customMethods: boolean;
  pm: 'apt' | 'dnf' | 'yum' | null;
};

export function parseTfaStatus(stdout: string): TfaStatus {
  if (!stdout.includes('__TFA_OK__'))
    throw new Error(tr('Сервер не ответил', 'The server didn’t respond'));
  const get = (k: string) => stdout.match(new RegExp(`^${k}=(.*)$`, 'm'))?.[1]?.trim() ?? '';
  const kbdKey = get('sshd_kbdinteractiveauthentication')
    ? 'kbdinteractiveauthentication'
    : 'challengeresponseauthentication';
  const pm = get('pm');
  const methods = get('sshd_authenticationmethods');
  return {
    user: get('user'),
    enabled: get('pam') === '1',
    hasSecret: get('secret') === '1',
    moduleInstalled: !!get('module'),
    passwordLogin:
      get('sshd_passwordauthentication') === 'yes' ||
      (get(`sshd_${kbdKey}`) === 'yes' && get('sshd_usepam') === 'yes'),
    kbdKeyword:
      kbdKey === 'kbdinteractiveauthentication'
        ? 'KbdInteractiveAuthentication'
        : 'ChallengeResponseAuthentication',
    customMethods: !!methods && methods !== 'any',
    pm: pm === 'apt' || pm === 'dnf' || pm === 'yum' ? pm : null,
  };
}

/** Why 2FA can't be turned on here, or null. */
export function tfaBlocker(server: Server, st: TfaStatus): string | null {
  if (server.authType !== 'key')
    return tr(
      'Приложение само входит на этот сервер по паролю, а с 2FA пароля станет мало. Сначала перейдите на вход по SSH-ключу: экран сервера → «Добавить SSH-ключ на сервер».',
      'The app itself logs in to this server with a password, and with 2FA a password won’t be enough. Switch to SSH key login first: server screen → “Add SSH key to server”.',
    );
  if (!st.passwordLogin && !st.enabled)
    return tr(
      'Вход по паролю на этом сервере выключен — входят только по ключам, подбирать нечего. Двухфакторная защита нужна, если вы хотите оставить вход по паролю.',
      'Password login is off on this server — only keys work, so there’s nothing to guess. Two-factor protection is for when you want to keep password login.',
    );
  if (st.customMethods)
    return tr(
      'В sshd задан AuthenticationMethods — настройте 2FA вручную, чтобы не сломать существующую схему входа.',
      'sshd has AuthenticationMethods set — set up 2FA by hand so you don’t break the existing login scheme.',
    );
  if (!st.pm && !st.moduleInstalled)
    return tr('Неизвестный менеджер пакетов.', 'Unknown package manager.');
  return null;
}

const tail = (r: { stdout: string; stderr: string }) =>
  (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n');

/** Debian/Ubuntu: libpam-google-authenticator; RHEL family: google-authenticator from EPEL. */
const INSTALL: Record<'apt' | 'dnf' | 'yum', string> = {
  apt: 'export DEBIAN_FRONTEND=noninteractive; apt-get install -y -q libpam-google-authenticator </dev/null >/dev/null 2>&1 || { apt-get update -q </dev/null >/dev/null 2>&1; apt-get install -y -q libpam-google-authenticator </dev/null >/dev/null; }',
  dnf: 'dnf install -y -q google-authenticator </dev/null >/dev/null 2>&1 || { dnf install -y -q epel-release </dev/null >/dev/null 2>&1 && dnf install -y -q google-authenticator </dev/null >/dev/null; }',
  yum: 'yum install -y -q google-authenticator </dev/null >/dev/null 2>&1 || { yum install -y -q epel-release </dev/null >/dev/null 2>&1 && yum install -y -q google-authenticator </dev/null >/dev/null; }',
};

/** Installs the module if needed and makes a new secret, kept aside until activation. */
export async function prepareSecret(server: Server, st: TfaStatus) {
  if (!USER_RE.test(st.user))
    throw new Error(tr('Некорректное имя пользователя', 'Invalid user name'));
  const u = shq(st.user);
  const cmd = [
    'set -e',
    'export LC_ALL=C',
    st.moduleInstalled || !st.pm
      ? ':'
      : `{ ${INSTALL[st.pm]}; } || { echo __INSTALL_FAILED__; exit 0; }`,
    `H=$(getent passwd ${u} | cut -d: -f6); [ -d "$H" ] || { echo __NO_HOME__; exit 0; }`,
    // 20 random bytes in base32, like google-authenticator itself.
    'if command -v base32 >/dev/null 2>&1; then SECRET=$(head -c 20 /dev/urandom | base32 | tr -d "=\\n"); else SECRET=$(head -c 20 /dev/urandom | od -An -tx1 | tr -d " \\n" | awk \'BEGIN { a = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567" } { h = "0123456789abcdef"; bits = ""; for (i = 1; i <= length($0); i++) { n = index(h, substr($0, i, 1)) - 1; for (b = 3; b >= 0; b--) bits = bits int(n / 2 ^ b) % 2 } for (i = 1; i + 4 <= length(bits); i += 5) { v = 0; for (j = 0; j < 5; j++) v = v * 2 + substr(bits, i + j, 1); printf "%s", substr(a, v + 1, 1) } }\'); fi',
    'f="$H/' + NEW + '"',
    'umask 077',
    '{ echo "$SECRET"; echo \'" RATE_LIMIT 3 30\'; echo \'" WINDOW_SIZE 3\'; echo \'" DISALLOW_REUSE\'; echo \'" TOTP_AUTH\'; for i in 1 2 3 4 5; do printf "%08d\\n" $(( $(od -An -N4 -tu4 /dev/urandom | tr -d " ") % 90000000 + 10000000 )); done; } > "$f"',
    `chown ${u}: "$f"; chmod 400 "$f"`,
    'echo "__SECRET__ $SECRET"',
    'tail -n 5 "$f" | sed "s/^/__CODE__ /"',
  ].join('\n');
  const r = await runShell(server, cmd, { root: true });
  if (r.stdout.includes('__INSTALL_FAILED__'))
    throw new Error(
      st.pm === 'dnf' || st.pm === 'yum'
        ? tr(
            'Не удалось установить google-authenticator (на RHEL/Alma/Rocky он в репозитории EPEL).',
            'Couldn’t install google-authenticator (on RHEL/Alma/Rocky it’s in the EPEL repository).',
          )
        : tr(
            'Не удалось установить libpam-google-authenticator.',
            'Couldn’t install libpam-google-authenticator.',
          ),
    );
  if (r.stdout.includes('__NO_HOME__'))
    throw new Error(
      tr(`У пользователя ${st.user} нет домашней папки`, `User ${st.user} has no home folder`),
    );
  const secret = r.stdout.match(/__SECRET__ ([A-Z2-7]{16,})/)?.[1];
  if (!secret) throw new Error(tail(r) || tr('Не удалось создать ключ', 'Couldn’t create a key'));
  const codes = [...r.stdout.matchAll(/__CODE__ (\d{8})/g)].map((m) => m[1]);
  return { secret, codes };
}

/** otpauth:// link for authenticator apps (Passwords on iPhone, Google Authenticator, …). */
export function otpauthUrl(secret: string, label: string) {
  const enc = encodeURIComponent;
  return `otpauth://totp/${enc(`ServerMonitor:${label}`)}?secret=${secret}&issuer=ServerMonitor&algorithm=SHA1&digits=6&period=30`;
}

/** Puts the prepared secret in place; with `pam` also turns the code on for SSH. */
async function activate(server: Server, st: TfaStatus) {
  const u = shq(st.user);
  const pamStep = [
    `cp -p ${PAM} ${PAM}.servermonitor-prev`,
    // After the password step (Debian: @include common-auth; RHEL: password-auth), else first.
    `if grep -Eq '^[[:space:]]*@include[[:space:]]+common-auth' ${PAM}; then sed -i -E '0,/^[[:space:]]*@include[[:space:]]+common-auth.*/s//&\\n${LINE}/' ${PAM}`,
    `elif grep -Eq '^[[:space:]]*auth[[:space:]]+(substack|include)[[:space:]]+(password-auth|system-auth)' ${PAM}; then sed -i -E '0,/^[[:space:]]*auth[[:space:]]+(substack|include)[[:space:]]+(password-auth|system-auth).*/s//&\\n${LINE}/' ${PAM}`,
    `else sed -i '1i ${LINE}' ${PAM}; fi`,
    `grep -q pam_google_authenticator ${PAM} || { mv -f ${PAM}.servermonitor-prev ${PAM}; echo __PAM_FAILED__; exit 0; }`,
  ].join('\n');
  const cmd = [
    'set -e',
    `H=$(getent passwd ${u} | cut -d: -f6)`,
    `[ -f "$H/${NEW}" ] || { echo __NO_SECRET__; exit 0; }`,
    '[ -f "$H/.google_authenticator" ] && cp -p "$H/.google_authenticator" "$H/.google_authenticator.servermonitor-prev" || true',
    `mv -f "$H/${NEW}" "$H/.google_authenticator"`,
    st.enabled ? ':' : pamStep,
    'echo __ACTIVE__',
  ].join('\n');
  const r = await runShell(server, cmd, { root: true });
  if (r.stdout.includes('__NO_SECRET__'))
    throw new Error(
      tr('Ключ не найден — начните настройку заново', 'Key not found — start the setup again'),
    );
  if (r.stdout.includes('__PAM_FAILED__'))
    throw new Error(tr(`Не удалось изменить ${PAM}`, `Couldn’t change ${PAM}`));
  if (!r.stdout.includes('__ACTIVE__'))
    throw new Error(tail(r) || tr('Не удалось включить', 'Couldn’t turn it on'));
  if (st.enabled) return; // only a new secret
  try {
    // Code via keyboard-interactive; plain "password" would skip the code prompt.
    await applySshd(server, [
      { key: 'UsePAM', value: 'yes', accept: 'yes' },
      { key: st.kbdKeyword, value: 'yes', accept: 'yes' },
      { key: 'PasswordAuthentication', value: 'no', accept: 'no' },
    ]);
  } catch (e) {
    await runShell(
      server,
      `[ -f ${PAM}.servermonitor-prev ] && mv -f ${PAM}.servermonitor-prev ${PAM}; echo __OK__`,
      { root: true },
    ).catch(() => {});
    throw e;
  }
  await runShell(server, `rm -f ${PAM}.servermonitor-prev`, { root: true }).catch(() => {});
}

export function enableTwoFactor(server: Server, st: TfaStatus) {
  return logged(
    server,
    st.enabled
      ? tr(`2FA: новый ключ для ${st.user}`, `2FA: new key for ${st.user}`)
      : tr('Включена двухфакторная защита SSH', 'SSH two-factor protection turned on'),
    () => activate(server, st),
  );
}

/** Drops the code requirement: back to password logins without a code. */
async function deactivate(server: Server, st: TfaStatus) {
  const r = await runShell(
    server,
    [
      `cp -p ${PAM} ${PAM}.servermonitor-prev`,
      `sed -i -E '/^[[:space:]]*auth[[:space:]].*pam_google_authenticator/d' ${PAM}`,
      'echo __OK__',
    ].join('\n'),
    { root: true },
  );
  if (!r.stdout.includes('__OK__'))
    throw new Error(tail(r) || tr(`Не удалось изменить ${PAM}`, `Couldn’t change ${PAM}`));
  try {
    await applySshd(server, [
      { key: 'PasswordAuthentication', value: 'yes', accept: 'yes' },
      { key: st.kbdKeyword, value: 'no', accept: 'no' },
    ]);
  } catch (e) {
    await runShell(server, `mv -f ${PAM}.servermonitor-prev ${PAM}`, { root: true }).catch(
      () => {},
    );
    throw e;
  }
  await runShell(server, `rm -f ${PAM}.servermonitor-prev`, { root: true }).catch(() => {});
}

export function disableTwoFactor(server: Server, st: TfaStatus) {
  return logged(
    server,
    tr('Выключена двухфакторная защита SSH', 'SSH two-factor protection turned off'),
    () => deactivate(server, st),
  );
}

/** Drops a prepared secret the user didn't finish. */
export async function discardSecret(server: Server, user: string) {
  if (!USER_RE.test(user)) return;
  await runShell(server, `H=$(getent passwd ${shq(user)} | cut -d: -f6); rm -f "$H/${NEW}"`, {
    root: true,
  }).catch(() => {});
}
