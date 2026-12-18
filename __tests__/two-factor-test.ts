/// <reference types="jest" />
import { tr } from "@/lib/i18n";
import type { Server } from "@/lib/servers";
import {
  otpauthUrl,
  parseTfaStatus,
  tfaBlocker,
  type TfaStatus,
} from "@/lib/two-factor";

// REAL: TFA_STATUS_COMMAND as root in debian:12 with openssh-server + libpam-google-authenticator,
// before setup (no secret, no PAM line).
const DEBIAN_FRESH = `user=root
module=/usr/lib/x86_64-linux-gnu/security/pam_google_authenticator.so
sshd_usepam=yes
sshd_passwordauthentication=yes
sshd_kbdinteractiveauthentication=no
sshd_authenticationmethods=any
pm=apt
base32=1
__TFA_OK__
`;

// REAL: same container after activation (secret + PAM line, PasswordAuthentication no,
// KbdInteractiveAuthentication yes via sshd_config.d).
const DEBIAN_ACTIVE = `user=root
secret=1
pam=1
module=/usr/lib/x86_64-linux-gnu/security/pam_google_authenticator.so
sshd_usepam=yes
sshd_passwordauthentication=no
sshd_kbdinteractiveauthentication=yes
sshd_authenticationmethods=any
pm=apt
base32=1
__TFA_OK__
`;

// REAL: same container with "AuthenticationMethods publickey,password publickey,keyboard-interactive"
// (awk keeps only the first list).
const DEBIAN_METHODS = `user=root
secret=1
pam=1
module=/usr/lib/x86_64-linux-gnu/security/pam_google_authenticator.so
sshd_usepam=yes
sshd_passwordauthentication=yes
sshd_kbdinteractiveauthentication=no
sshd_authenticationmethods=publickey,password
pm=apt
base32=1
__TFA_OK__
`;

// REAL: SUDO_USER=deploy.bot (dot in the name), keys-only sshd.
const DEBIAN_KEYS_ONLY = `user=deploy.bot
pam=1
module=/usr/lib/x86_64-linux-gnu/security/pam_google_authenticator.so
sshd_usepam=yes
sshd_passwordauthentication=no
sshd_kbdinteractiveauthentication=no
sshd_authenticationmethods=any
pm=apt
base32=1
__TFA_OK__
`;

// REAL: rockylinux:9 with openssh-server only (module not installed, dnf).
const ROCKY = `user=root
sshd_usepam=yes
sshd_passwordauthentication=yes
sshd_kbdinteractiveauthentication=no
sshd_authenticationmethods=any
pm=dnf
base32=1
__TFA_OK__
`;

// Hand-written: OpenSSH < 8.7 (Ubuntu 20.04 / CentOS 7) prints challengeresponseauthentication
// instead of kbdinteractiveauthentication; password off, but keyboard-interactive via PAM on.
const OLD_OPENSSH = `user=admin
sshd_usepam=yes
sshd_passwordauthentication=no
sshd_challengeresponseauthentication=yes
sshd_authenticationmethods=any
pm=yum
__TFA_OK__
`;

const keyServer = { authType: "key" } as Server;
const pwServer = { authType: "password" } as Server;

describe("parseTfaStatus", () => {
  test("debian before setup", () => {
    expect(parseTfaStatus(DEBIAN_FRESH)).toEqual<TfaStatus>({
      user: "root",
      enabled: false,
      hasSecret: false,
      moduleInstalled: true,
      passwordLogin: true,
      kbdKeyword: "KbdInteractiveAuthentication",
      customMethods: false,
      pm: "apt",
    });
  });

  test("debian after activation: password login comes through keyboard-interactive", () => {
    const st = parseTfaStatus(DEBIAN_ACTIVE);
    expect(st.enabled).toBe(true);
    expect(st.hasSecret).toBe(true);
    expect(st.passwordLogin).toBe(true);
    expect(st.customMethods).toBe(false);
  });

  test("custom AuthenticationMethods", () => {
    expect(parseTfaStatus(DEBIAN_METHODS).customMethods).toBe(true);
  });

  test("keys-only sshd, sudo user with a dot", () => {
    const st = parseTfaStatus(DEBIAN_KEYS_ONLY);
    expect(st.user).toBe("deploy.bot");
    expect(st.passwordLogin).toBe(false);
    expect(st.enabled).toBe(true);
    expect(st.hasSecret).toBe(false);
  });

  test("rocky without the module", () => {
    const st = parseTfaStatus(ROCKY);
    expect(st.moduleInstalled).toBe(false);
    expect(st.pm).toBe("dnf");
    expect(st.passwordLogin).toBe(true);
  });

  test("old OpenSSH: ChallengeResponseAuthentication keyword", () => {
    const st = parseTfaStatus(OLD_OPENSSH);
    expect(st.kbdKeyword).toBe("ChallengeResponseAuthentication");
    expect(st.passwordLogin).toBe(true);
    expect(st.pm).toBe("yum");
  });

  test("unknown package manager and missing optional lines", () => {
    const st = parseTfaStatus("user=me\n__TFA_OK__\n");
    expect(st.pm).toBeNull();
    expect(st.passwordLogin).toBe(false);
    expect(st.customMethods).toBe(false);
    expect(st.moduleInstalled).toBe(false);
  });

  test("CRLF line endings", () => {
    expect(parseTfaStatus(DEBIAN_ACTIVE.replace(/\n/g, "\r\n"))).toEqual(
      parseTfaStatus(DEBIAN_ACTIVE),
    );
  });

  test("no marker / empty output throws", () => {
    const msg = tr("Сервер не ответил", "The server didn’t respond");
    expect(() => parseTfaStatus("")).toThrow(msg);
    expect(() =>
      parseTfaStatus(DEBIAN_FRESH.replace("__TFA_OK__", "")),
    ).toThrow(msg);
  });
});

describe("tfaBlocker", () => {
  test("ready on debian with a key login", () => {
    expect(tfaBlocker(keyServer, parseTfaStatus(DEBIAN_FRESH))).toBeNull();
  });
  test("the app logs in with a password", () => {
    expect(tfaBlocker(pwServer, parseTfaStatus(DEBIAN_FRESH))).toMatch(/SSH/);
  });
  test("keys-only server: nothing to protect unless already enabled", () => {
    const st = parseTfaStatus(DEBIAN_KEYS_ONLY);
    expect(tfaBlocker(keyServer, st)).toBeNull(); // enabled → can still manage it
    expect(tfaBlocker(keyServer, { ...st, enabled: false })).not.toBeNull();
  });
  test("custom AuthenticationMethods blocks", () => {
    expect(tfaBlocker(keyServer, parseTfaStatus(DEBIAN_METHODS))).toMatch(
      /AuthenticationMethods/,
    );
  });
  test("no package manager and no module", () => {
    const st = parseTfaStatus(
      "user=me\nsshd_passwordauthentication=yes\n__TFA_OK__\n",
    );
    expect(tfaBlocker(keyServer, st)).toBe(
      tr("Неизвестный менеджер пакетов.", "Unknown package manager."),
    );
  });
});

test("otpauthUrl encodes the label", () => {
  expect(otpauthUrl("JBSWY3DPEHPK3PXP", "root@my host")).toBe(
    "otpauth://totp/ServerMonitor%3Aroot%40my%20host?secret=JBSWY3DPEHPK3PXP&issuer=ServerMonitor&algorithm=SHA1&digits=6&period=30",
  );
});
