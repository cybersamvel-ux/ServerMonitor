/**
 * security.ts: parseRaw / parseAudit / parseSudo / parseOpenPorts / auditScore.
 *
 * Real fixtures (AUDIT_COMMAND run as-is in Docker, see __tests__/fixtures/security/):
 *  - debian12.txt      debian:12 + openssh-server, sudo, unattended-upgrades; root+password login on,
 *                      a user with an empty password, a 2nd UID 0 user, sudo group + NOPASSWD sudoers file,
 *                      python listeners on 8000/tcp, 5353/udp, [::]:6379, 127.0.0.1:5432; reboot-required.
 *  - rocky9-nft.txt    rockylinux:9 + nftables input policy drop, root login off, password off but
 *                      kbd-interactive + PAM on, %wheel NOPASSWD.
 *  - alpine3-doas.txt  alpine:3 + openssh + doas rules, BusyBox netstat (no ss), apk.
 *  - debian12-ufw.txt  debian:12 + ufw active (OpenSSH, "Nginx Full", 8000:8100/tcp, 9000 from 10/8),
 *                      nginx on 80, python on 8050 / 9000 / 9500.
 * Hand-written (need systemd/dbus or a real host): firewalld, fail2ban, timedatectl, 2FA, sshd errors,
 * Docker-published ports — written from the formats the AUDIT_COMMAND lines print.
 */
import fs from "fs";
import path from "path";

import {
  AUDIT_COMMAND,
  auditScore,
  parseAudit,
  parseOpenPorts,
  parseRaw,
  parseSudo,
  sshdApplyCommand,
  type Check,
} from "@/lib/security";

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, "fixtures", "security", name), "utf8");

const DEBIAN = fixture("debian12.txt");
const ROCKY = fixture("rocky9-nft.txt");
const ALPINE = fixture("alpine3-doas.txt");
const UFW = fixture("debian12-ufw.txt");

const byId = (checks: Check[], id: string) => {
  const c = checks.find((x) => x.id === id);
  if (!c) throw new Error(`no check ${id}`);
  return c;
};
const crlf = (s: string) => s.replace(/\n/g, "\r\n");
const ports = (r: { open: { port: number; proto: string }[] }) =>
  r.open.map((p) => `${p.port}/${p.proto}`);

/** Minimal audit output: sshd readable, nothing else. */
const base = (extra: string) =>
  [
    "os=debian ",
    "osver=debian 12",
    "sshd_permitrootlogin=no",
    "sshd_passwordauthentication=no",
    "sshd_kbdinteractiveauthentication=no",
    "sshd_usepam=yes",
    "sshd_permitemptypasswords=no",
    extra,
    "__AUDIT_OK__",
  ].join("\n");

describe("AUDIT_COMMAND", () => {
  test("ends with the success marker the parser checks for", () => {
    expect(AUDIT_COMMAND.trim().endsWith("echo __AUDIT_OK__")).toBe(true);
  });
});

describe("parseRaw", () => {
  test("collects repeated keys in order, trims values", () => {
    const raw = parseRaw(DEBIAN);
    expect(raw.osver).toEqual(["debian 12"]);
    expect(raw.empty_pw).toEqual(["nopw"]);
    expect(raw.listen).toHaveLength(6);
    expect(raw.listen[0]).toBe("udp 0.0.0.0 5353 python3");
    // The tab between user and rule in /etc/sudoers survives.
    expect(raw.sudoers[0]).toBe("/etc/sudoers root\tALL=(ALL:ALL) ALL");
  });

  test("empty values are kept as empty strings", () => {
    const raw = parseRaw(DEBIAN);
    expect(raw.firewalld).toEqual([""]);
    expect(raw.ntp_sync).toEqual([""]);
  });

  test('skips lines without "=", with "=" first, or with odd keys; values may contain "="', () => {
    const raw = parseRaw("noise\n=x\nFoo=1\nsudo me=1\na=b=c\n__AUDIT_OK__");
    expect(raw).toEqual({ a: ["b=c"] });
  });

  test("empty output → empty object", () => {
    expect(parseRaw("")).toEqual({});
  });

  test("CRLF: \\r is trimmed off values", () => {
    expect(parseRaw(crlf(DEBIAN))).toEqual(parseRaw(DEBIAN));
  });
});

describe("parseAudit: errors", () => {
  test("empty output throws", () => {
    expect(() => parseAudit("")).toThrow(/.+/);
  });
  test("output cut before the marker throws", () => {
    expect(() => parseAudit(DEBIAN.replace("__AUDIT_OK__", ""))).toThrow(/.+/);
  });
});

describe("parseAudit: debian:12 (real)", () => {
  const a = parseAudit(DEBIAN);

  test("audit-level fields", () => {
    expect(a.pm).toBe("apt");
    expect(a.ownSshdConf).toBe(false);
    expect(a.kbdKeyword).toBe("KbdInteractiveAuthentication");
  });

  test("root login with password → bad, fix root-login", () => {
    const c = byId(a.checks, "root");
    expect(c).toMatchObject({
      status: "bad",
      severity: "critical",
      fix: "root-login",
    });
  });

  test("password login on → bad, fix password-login; no empty-ssh check", () => {
    expect(byId(a.checks, "password")).toMatchObject({
      status: "bad",
      fix: "password-login",
    });
    expect(a.checks.find((c) => c.id === "empty-ssh")).toBeUndefined();
  });

  test("no firewall and no fail2ban", () => {
    expect(byId(a.checks, "firewall")).toMatchObject({
      status: "bad",
      fix: "open-network",
    });
    expect(byId(a.checks, "fail2ban")).toMatchObject({
      status: "bad",
      severity: "warning",
      fix: "fail2ban",
    });
  });

  test("unattended-upgrades installed and on", () => {
    expect(byId(a.checks, "updates").status).toBe("ok");
  });

  test("empty password and extra UID 0 user", () => {
    expect(byId(a.checks, "empty-pw")).toMatchObject({
      status: "bad",
      fix: "lock-empty",
      users: ["nopw"],
      detail: "nopw",
    });
    expect(byId(a.checks, "uid0")).toMatchObject({
      status: "bad",
      detail: "toor",
    });
  });

  test("sudo: group members + direct NOPASSWD sudoers user", () => {
    const c = byId(a.checks, "sudo");
    expect(c).toMatchObject({
      status: "bad",
      severity: "warning",
      fix: "sudo-review",
    });
    expect(c.sudo).toEqual([
      {
        user: "backup",
        groups: [],
        files: ["/etc/sudoers.d/90-backup"],
        nopasswd: true,
        me: false,
      },
      {
        user: "ci.bot",
        groups: ["sudo"],
        files: [],
        nopasswd: false,
        me: false,
      },
      {
        user: "deploy",
        groups: ["sudo"],
        files: [],
        nopasswd: false,
        me: false,
      },
    ]);
  });

  test('ports: loopback skipped, IPv4/IPv6 sshd merged, "*" counts as public', () => {
    const c = byId(a.checks, "ports");
    expect(c).toMatchObject({
      status: "bad",
      severity: "info",
      fix: "open-network",
    });
    expect(c.ports!.map((p) => `${p.port}/${p.proto} ${p.process}`)).toEqual([
      "22/tcp sshd",
      "5353/udp python3",
      "6379/tcp python3",
      "8000/tcp python3",
    ]);
    expect(c.ports!.find((p) => p.port === 22)!.known).toBe(true);
    // 6379 by an unknown non-Redis process: not flagged as Redis.
    expect(c.ports!.find((p) => p.port === 6379)!.risk).toBeUndefined();
  });

  test("reboot required; no timedatectl data → no ntp check", () => {
    expect(byId(a.checks, "reboot")).toMatchObject({ status: "bad", fix: "reboot" });
    expect(a.checks.find((c) => c.id === "ntp")).toBeUndefined();
  });

  test("CRLF gives the same audit", () => {
    expect(parseAudit(crlf(DEBIAN))).toEqual(a);
  });
});

describe("parseAudit: rockylinux:9 + nftables (real)", () => {
  const a = parseAudit(ROCKY);

  test('root login "no" → ok', () => {
    expect(byId(a.checks, "root").status).toBe("ok");
  });

  test("PasswordAuthentication no but kbd-interactive + PAM → password login still on", () => {
    expect(byId(a.checks, "password")).toMatchObject({
      status: "bad",
      fix: "password-login",
    });
    expect(a.kbdKeyword).toBe("KbdInteractiveAuthentication");
  });

  test("nftables policy drop counts as a firewall", () => {
    expect(byId(a.checks, "firewall").status).toBe("ok");
    expect(byId(a.checks, "firewall").detail).toMatch(/nftables/);
  });

  test("dnf without dnf-automatic timer → bad, fix auto-updates", () => {
    expect(a.pm).toBe("dnf");
    expect(byId(a.checks, "updates")).toMatchObject({
      status: "bad",
      fix: "auto-updates",
    });
  });

  test("empty_pw present but blank → ok; no uid0 check", () => {
    expect(byId(a.checks, "empty-pw").status).toBe("ok");
    expect(a.checks.find((c) => c.id === "uid0")).toBeUndefined();
  });

  test("%wheel NOPASSWD in sudoers.d marks wheel members", () => {
    expect(byId(a.checks, "sudo").sudo).toEqual([
      {
        user: "admin1",
        groups: ["wheel"],
        files: [],
        nopasswd: true,
        me: false,
      },
    ]);
  });

  test("only sshd listens → ports ok", () => {
    const c = byId(a.checks, "ports");
    expect(c.status).toBe("ok");
    expect(c.ports!.map((p) => p.port)).toEqual([22]);
  });
});

describe("parseAudit: alpine:3 + doas (real)", () => {
  const a = parseAudit(ALPINE);

  test("no usepam line: PasswordAuthentication yes alone means password login", () => {
    expect(byId(a.checks, "root").status).toBe("ok"); // prohibit-password
    expect(byId(a.checks, "password").status).toBe("bad");
  });

  test("apk → updates unknown, pm null", () => {
    expect(a.pm).toBeNull();
    expect(byId(a.checks, "updates").status).toBe("unknown");
    expect(byId(a.checks, "updates").detail).toMatch(/apk/);
  });

  test('doas: ":wheel" group rule, "nopass ops as root", "dev as www" ignored', () => {
    expect(byId(a.checks, "sudo").sudo).toEqual([
      { user: "dev", groups: ["wheel"], files: [], nopasswd: false, me: false },
      {
        user: "ops",
        groups: [],
        files: ["/etc/doas.d/wheel.conf"],
        nopasswd: true,
        me: false,
      },
    ]);
  });

  test('BusyBox netstat "::" addresses are public', () => {
    const p = byId(a.checks, "ports").ports!;
    expect(p.map((x) => x.port)).toEqual([22, 11211]);
    expect(p[1].process).toBe("nc");
  });

  // Was a bug (fixed): BusyBox prints "19/sshd [listener]"; the awk took $NF. Fixture lines for :22 re-captured with the fixed command (alpine:3, real sshd).
  test("sshd on port 22 is recognised on BusyBox netstat", () => {
    const p = byId(a.checks, "ports").ports!.find((x) => x.port === 22)!;
    expect(p.process).toBe("sshd");
    expect(p.known).toBe(true);
  });
});

describe("parseAudit: hand-written cases", () => {
  test("sshd -T failed → root/password unknown, fail2ban judged as if passwords on", () => {
    const a = parseAudit(
      "sshd_error=/etc/ssh/sshd_config line 3: Bad configuration option: Foo\npm=apt\nuu_installed=1\nuu=1\n__AUDIT_OK__",
    );
    expect(byId(a.checks, "root").status).toBe("unknown");
    expect(byId(a.checks, "password").status).toBe("unknown");
    expect(byId(a.checks, "fail2ban").status).toBe("bad");
    // No sudo_me / listen lines → those checks are absent.
    expect(a.checks.find((c) => c.id === "sudo")).toBeUndefined();
    expect(a.checks.find((c) => c.id === "ports")).toBeUndefined();
  });

  test("sshd_error=none (no sshd binary) → unknown", () => {
    const a = parseAudit("sshd_error=none\n__AUDIT_OK__");
    expect(byId(a.checks, "root").status).toBe("unknown");
    expect(byId(a.checks, "updates").status).toBe("unknown");
  });

  test("old OpenSSH: ChallengeResponseAuthentication + PAM, PermitEmptyPasswords yes", () => {
    const a = parseAudit(
      [
        "sshd_permitrootlogin=without-password",
        "sshd_passwordauthentication=no",
        "sshd_challengeresponseauthentication=yes",
        "sshd_usepam=yes",
        "sshd_permitemptypasswords=yes",
        "__AUDIT_OK__",
      ].join("\n"),
    );
    expect(a.kbdKeyword).toBe("ChallengeResponseAuthentication");
    expect(byId(a.checks, "password").status).toBe("bad");
    expect(byId(a.checks, "empty-ssh")).toMatchObject({
      status: "bad",
      detail: "PermitEmptyPasswords yes",
      fix: "password-login",
    });
  });

  test('kbd-interactive + Google Authenticator PAM → password check ok, root with "yes" ok', () => {
    const a = parseAudit(
      [
        "sshd_permitrootlogin=yes",
        "sshd_passwordauthentication=no",
        "sshd_kbdinteractiveauthentication=yes",
        "sshd_usepam=yes",
        "tfa=1",
        "__AUDIT_OK__",
      ].join("\n"),
    );
    expect(byId(a.checks, "password").status).toBe("ok");
    expect(byId(a.checks, "root").status).toBe("ok");
    // pwd is still "on" for fail2ban purposes.
    expect(byId(a.checks, "fail2ban").status).toBe("bad");
  });

  test("fail2ban active, firewalld active, ntp synced, own drop-in present", () => {
    const a = parseAudit(
      base(
        "firewalld=active\nf2b=active\nntp_sync=yes\nntp=yes\nsm_conf=1",
      ),
    );
    expect(byId(a.checks, "fail2ban").status).toBe("ok");
    expect(byId(a.checks, "firewall").detail).toMatch(/firewalld/);
    expect(byId(a.checks, "ntp").status).toBe("ok");
    expect(a.ownSshdConf).toBe(true);
  });

  test("passwords off, no fail2ban → fail2ban check ok without a fix", () => {
    const c = byId(parseAudit(base("f2b=inactive")).checks, "fail2ban");
    expect(c.status).toBe("ok");
    expect(c.fix).toBeUndefined();
  });

  test("ntp: on but not synced → no fix; off → fix ntp", () => {
    const on = byId(parseAudit(base("ntp_sync=no\nntp=yes")).checks, "ntp");
    expect(on.status).toBe("bad");
    expect(on.fix).toBeUndefined();
    const off = byId(parseAudit(base("ntp_sync=no\nntp=no")).checks, "ntp");
    expect(off.fix).toBe("ntp");
  });

  test("iptables: DROP policy or catch-all rule is a firewall; ACCEPT with 0 rules is not", () => {
    expect(
      byId(parseAudit(base("ipt_rules=0\nipt_policy=DROP")).checks, "firewall")
        .status,
    ).toBe("ok");
    expect(
      byId(
        parseAudit(base("ipt_rules=2\nipt_policy=ACCEPT")).checks,
        "firewall",
      ).status,
    ).toBe("ok");
    expect(
      byId(
        parseAudit(base("ipt_rules=0\nipt_policy=ACCEPT\nnft_drop=0")).checks,
        "firewall",
      ).status,
    ).toBe("bad");
  });

  test("dnf-automatic timer enabled → updates ok", () => {
    const c = byId(
      parseAudit(base("pm=dnf\ndnfauto=dnf-automatic-install.timer")).checks,
      "updates",
    );
    expect(c.status).toBe("ok");
    expect(c.detail).toMatch(/dnf-automatic-install\.timer/);
  });

  test('apt with unattended-upgrades installed but Periodic "0" → bad', () => {
    const c = byId(
      parseAudit(base("pm=apt\nuu_installed=1\nuu=0")).checks,
      "updates",
    );
    expect(c).toMatchObject({ status: "bad", fix: "auto-updates" });
  });

  test("only the logged-in user has sudo → ok", () => {
    const c = byId(
      parseAudit(
        base(
          "sudo_me=alice\nsudo_group=sudo alice,\nsudoers=/etc/sudoers %sudo\tALL=(ALL:ALL) ALL",
        ),
      ).checks,
      "sudo",
    );
    expect(c.status).toBe("ok");
    expect(c.sudo).toEqual([
      { user: "alice", groups: ["sudo"], files: [], nopasswd: false, me: true },
    ]);
  });

  test("Docker-published Redis behind ufw is still open and critical", () => {
    const c = byId(
      parseAudit(
        base(
          [
            "ufw=active",
            "listen=tcp 0.0.0.0 6379 docker-proxy",
            "listen=tcp 0.0.0.0 22 sshd",
            "ufw_default=deny",
            "ufw_rule=22/tcp                     ALLOW       Anywhere",
          ].join("\n"),
        ),
      ).checks,
      "ports",
    );
    expect(c).toMatchObject({ status: "bad", severity: "critical" });
    expect(c.title).toMatch(/Redis/);
    expect(c.ports!.map((p) => [p.port, p.docker])).toEqual([
      [22, false],
      [6379, true],
    ]);
  });

  test("unknown os / missing osver → no eol check, no crash", () => {
    const a = parseAudit("osver=\nsshd_error=none\n__AUDIT_OK__");
    expect(a.checks.find((c) => c.id === "eol")).toBeUndefined();
  });
});

describe("parseOpenPorts", () => {
  test("no listen lines → nothing open, not filtered", () => {
    expect(parseOpenPorts({}, null)).toEqual({ open: [], filtered: false });
  });

  test("private / link-local / CGNAT / scoped addresses are skipped", () => {
    const raw = parseRaw(
      [
        "listen=udp 127.0.0.53%lo 53 systemd-resolve",
        "listen=tcp [::1] 631 cupsd",
        "listen=tcp 10.1.2.3 3306 mysqld",
        "listen=tcp 192.168.1.10 80 nginx",
        "listen=tcp 172.20.0.1 5432 postgres",
        "listen=udp [fe80::1]%eth0 546 dhclient",
        "listen=tcp 100.101.102.103 22 tailscaled",
        "listen=tcp [fd7a:115c:a1e0::1] 41641 tailscaled",
        "listen=tcp 172.32.0.1 8080 java",
      ].join("\n"),
    );
    expect(ports(parseOpenPorts(raw, null))).toEqual(["8080/tcp"]);
  });

  test("risk by process name and by port when the process is unknown", () => {
    const raw = parseRaw(
      [
        "listen=tcp 0.0.0.0 3307 mariadbd",
        "listen=tcp 0.0.0.0 9200 -",
        "listen=tcp 0.0.0.0 2375 dockerd",
        "listen=udp 0.0.0.0 51820 -",
      ].join("\n"),
    );
    const { open } = parseOpenPorts(raw, null);
    expect(open.map((p) => [p.port, p.risk ?? null, p.known])).toEqual([
      [2375, expect.stringMatching(/^Docker API/), false],
      [3307, "MySQL / MariaDB", false],
      [9200, "Elasticsearch", false],
      // Kernel WireGuard: udp without a process counts as known.
      [51820, null, true],
    ]);
  });

  test("garbage listen lines are ignored", () => {
    const raw = parseRaw(
      "listen=raw 0.0.0.0 1 x\nlisten=tcp 0.0.0.0 abc x\nlisten=\n",
    );
    expect(parseOpenPorts(raw, null).open).toEqual([]);
  });

  describe("ufw (real debian:12 output)", () => {
    const raw = parseRaw(UFW);
    const r = parseOpenPorts(raw, "ufw");

    test('rule ranges and "from <subnet>" rules', () => {
      expect(r.filtered).toBe(true);
      expect(ports(r)).toContain("8050/tcp"); // 8000:8100/tcp from Anywhere
      expect(ports(r)).not.toContain("9000/tcp"); // allowed only from 10.0.0.0/8
      expect(ports(r)).not.toContain("9500/tcp"); // default deny
    });

    test("ufw_default=allow lets everything through", () => {
      const all = parseOpenPorts({ ...raw, ufw_default: ["allow"] }, "ufw");
      expect(ports(all)).toEqual([
        "22/tcp",
        "80/tcp",
        "8050/tcp",
        "9000/tcp",
        "9500/tcp",
      ]);
    });

    // Was a bug (fixed): the ufw_app line is "Nginx Full|80,443/tcp," (trailing comma from tr "\n" ","); portSpecs
    // splits "80,443/tcp," on "/" → proto "tcp," ≠ "tcp", so ports allowed by an app profile never match.
    test('port allowed by app profile "Nginx Full" is open', () => {
      expect(ports(r)).toContain("80/tcp");
    });

    // Was a bug (fixed): single-port profiles print "Port:" (not "Ports:"), so the command emits "ufw_app=OpenSSH|";
    // the parser then uses '' (?? doesn't fall back on '') and 22 looks firewalled.
    test('port allowed by app profile "OpenSSH" is open', () => {
      expect(ports(r)).toContain("22/tcp");
    });

    // Was a bug (fixed): multi-line Ports (real `ufw app info CIFS` through the command) → "137,138/udp,139,445/tcp,";
    // split on "/" mixes protocols, 445/tcp never matches.
    test("multi-protocol app profile (CIFS) allows 445/tcp", () => {
      const cifs = parseRaw(
        [
          "listen=tcp 0.0.0.0 445 smbd",
          "ufw_default=deny",
          "ufw_rule=CIFS                       ALLOW       Anywhere",
          "ufw_app=CIFS|137,138/udp,139,445/tcp,",
        ].join("\n"),
      );
      expect(ports(parseOpenPorts(cifs, "ufw"))).toEqual(["445/tcp"]);
    });

    test("CRLF output gives the same result", () => {
      expect(parseOpenPorts(parseRaw(crlf(UFW)), "ufw")).toEqual(r);
    });
  });

  test("firewalld: --list-ports plus service ports (hand-written)", () => {
    const raw = parseRaw(
      [
        "listen=tcp 0.0.0.0 22 sshd",
        "listen=tcp 0.0.0.0 80 nginx",
        "listen=tcp 0.0.0.0 3306 mysqld",
        "listen=udp 0.0.0.0 9050 -",
        "fwd_ports=8080/tcp 9000-9100/udp",
        "fwd_ports= 22/tcp",
        "fwd_ports= 80/tcp 443/tcp",
      ].join("\n"),
    );
    const r = parseOpenPorts(raw, "firewalld");
    expect(r.filtered).toBe(true);
    expect(ports(r)).toEqual(["22/tcp", "80/tcp", "9050/udp"]);
  });

  test("nftables/iptables: rules not read → everything listed, filtered=false", () => {
    const r = parseOpenPorts(parseRaw(UFW), "nftables");
    expect(r.filtered).toBe(false);
    expect(r.open).toHaveLength(5);
  });
});

describe("parseSudo", () => {
  test("nothing readable → empty list", () => {
    expect(parseSudo({})).toEqual([]);
  });

  test("no sudoers lines: assumes %sudo/%wheel/%admin", () => {
    expect(
      parseSudo({
        sudo_me: ["bob"],
        sudo_group: ["wheel bob,carol,", "docker eve,"],
      }).map((u) => `${u.user}${u.me ? "*" : ""}`),
    ).toEqual(["bob*", "carol"]);
  });

  test("a group not granted by sudoers is ignored when sudoers is readable", () => {
    const users = parseSudo({
      sudo_me: ["root"],
      sudo_group: ["sudo alice,", "admin mallory,"],
      sudoers: ["/etc/sudoers %sudo\tALL=(ALL:ALL) ALL"],
    });
    expect(users.map((u) => u.user)).toEqual(["alice"]);
  });

  test("Runas_Alias / weird names and root are skipped", () => {
    const users = parseSudo({
      sudoers: [
        "/etc/sudoers root ALL=(ALL) ALL",
        '/etc/sudoers.d/x "odd name" ALL=(ALL) ALL',
      ],
    });
    expect(users).toEqual([]);
  });

  // Was a bug (fixed): sudoers User_List "alice,bob ALL=(ALL) ALL" is valid syntax; who="alice,bob" fails USER_RE
  // and both users are dropped. Should return alice and bob with files ['/etc/sudoers.d/team'].
  test("comma-separated user list in sudoers", () => {
    const users = parseSudo({
      sudoers: ["/etc/sudoers.d/team alice,bob ALL=(ALL) NOPASSWD: ALL"],
    });
    expect(users.map((u) => [u.user, u.nopasswd])).toEqual([
      ["alice", true],
      ["bob", true],
    ]);
  });
});

describe("auditScore", () => {
  test("weights by severity, ignores unknown", () => {
    const c = (
      status: Check["status"],
      severity: Check["severity"],
    ): Check => ({
      id: "x",
      title: "x",
      detail: "",
      status,
      severity,
    });
    expect(auditScore([])).toBeNull();
    expect(auditScore([c("unknown", "critical")])).toBeNull();
    // ok: 3 + 1 = 4 of 3 + 2 + 1 = 6
    expect(
      auditScore([
        c("ok", "critical"),
        c("bad", "warning"),
        c("ok", "info"),
        c("unknown", "info"),
      ]),
    ).toBe(67);
  });

  test("on real audits", () => {
    const s = auditScore(parseAudit(DEBIAN).checks);
    expect(s).toBeGreaterThanOrEqual(0);
    expect(s).toBeLessThan(50);
  });
});

describe("sshdApplyCommand", () => {
  test("rejects unknown keys and unsafe values", () => {
    expect(() =>
      sshdApplyCommand([{ key: "Port", value: "22", accept: "22" }]),
    ).toThrow();
    expect(() =>
      sshdApplyCommand([
        { key: "PermitRootLogin", value: "no; rm -rf /", accept: "no" },
      ]),
    ).toThrow();
  });

  test("builds the drop-in + verify + reload script", () => {
    const cmd = sshdApplyCommand([
      {
        key: "PermitRootLogin",
        value: "prohibit-password",
        accept: "prohibit-password|without-password",
      },
    ]);
    expect(cmd).toContain("'PermitRootLogin prohibit-password'");
    expect(cmd).toContain(
      "permitrootlogin (prohibit-password|without-password)",
    );
    expect(cmd.trim().endsWith("echo __APPLIED__")).toBe(true);
  });

  test("configs without sshd_config.d get a marked block in the main file", () => {
    const cmd = sshdApplyCommand([
      { key: "PasswordAuthentication", value: "no", accept: "no" },
    ]);
    expect(cmd).not.toContain("__NO_DROPIN__");
    expect(cmd).toContain("echo '# ServerMonitor: SSH security settings end'");
    expect(cmd).toContain('cp -p "$m" "$m.servermonitor-prev"');
  });
});
