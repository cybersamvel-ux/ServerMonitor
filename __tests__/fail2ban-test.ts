/// <reference types="jest" />
import {
  bantimeLabel,
  parseClientIp,
  parseStatus,
  statusCommand,
  STATUS_COMMAND,
  validIp,
} from "@/lib/fail2ban";
import { tr } from "@/lib/i18n";

const res = (stdout: string) => ({ stdout, stderr: "", exitCode: 0 });

// REAL: statusCommand() as root in debian:12 with fail2ban 1.0.2 started by `fail2ban-client start`
// (no systemd), our jail.local, sshd + recidive jails, three IPs banned by hand (one IPv6),
// two "Failed password" lines added to auth.log. Tabs after the colons are fail2ban's own.
const DEBIAN = `__ACTIVE__ active
__ENABLED__ enabled
__CONF__
# Managed by ServerMonitor
ignoreip = 127.0.0.1/8 ::1 203.0.113.7 2001:db8::/32
bantime = 1h
maxretry = 5
__JAILS__
__JAIL__ recidive
Status for the jail: recidive
|- Filter
|  |- Currently failed:\t0
|  |- Total failed:\t0
|  \`- File list:\t/var/log/fail2ban.log
\`- Actions
   |- Currently banned:\t0
   |- Total banned:\t0
   \`- Banned IP list:\t
__JAIL__ sshd
Status for the jail: sshd
|- Filter
|  |- Currently failed:\t2
|  |- Total failed:\t2
|  \`- File list:\t/var/log/auth.log
\`- Actions
   |- Currently banned:\t3
   |- Total banned:\t3
   \`- Banned IP list:\t198.51.100.23 198.51.100.24 2001:db8:dead::1
`;

// REAL: same container before the daemon was started (no jail.local yet).
const STOPPED = `__ACTIVE__ inactive
__ENABLED__ enabled
__CONF__
__JAILS__
`;

// REAL: rockylinux:9 without fail2ban.
const NOT_INSTALLED = "__NOT_INSTALLED__\n";

// Hand-written: someone else's jail.local (no mark), comma-separated ignoreip, bantime in seconds,
// and a jail whose empty "Banned IP list" is not the last one in the output.
const FOREIGN = `__ACTIVE__ active
__ENABLED__ disabled
__CONF__
ignoreip = 127.0.0.1/8, ::1, 10.0.0.0/8,192.168.1.10
bantime  = 86400
__JAILS__
__JAIL__ nginx-http-auth
Status for the jail: nginx-http-auth
|- Filter
|  |- Currently failed:\t1
|  |- Total failed:\t17
|  \`- File list:\t/var/log/nginx/error.log
\`- Actions
   |- Currently banned:\t0
   |- Total banned:\t4
   \`- Banned IP list:\t
__JAIL__ sshd
Status for the jail: sshd
|- Filter
|  |- Currently failed:\t0
|  |- Total failed:\t9
|  \`- Journal matches:\t_SYSTEMD_UNIT=sshd.service + _COMM=sshd
\`- Actions
   |- Currently banned:\t1
   |- Total banned:\t2
   \`- Banned IP list:\t45.67.89.10
`;

describe("parseStatus", () => {
  test("debian running", () => {
    expect(parseStatus(res(DEBIAN))).toEqual({
      installed: true,
      active: true,
      enabled: true,
      whitelist: ["203.0.113.7", "2001:db8::/32"],
      managed: true,
      bantime: "1h",
      maxretry: "5",
      jails: [
        {
          name: "recidive",
          currentlyFailed: 0,
          totalFailed: 0,
          currentlyBanned: 0,
          totalBanned: 0,
          banned: [],
        },
        {
          name: "sshd",
          currentlyFailed: 2,
          totalFailed: 2,
          currentlyBanned: 3,
          totalBanned: 3,
          banned: ["198.51.100.23", "198.51.100.24", "2001:db8:dead::1"],
        },
      ],
    });
  });

  test("stopped, no config", () => {
    expect(parseStatus(res(STOPPED))).toEqual({
      installed: true,
      active: false,
      enabled: true,
      whitelist: [],
      managed: false,
      bantime: undefined,
      maxretry: undefined,
      jails: [],
    });
  });

  test("not installed", () => {
    expect(parseStatus(res(NOT_INSTALLED))).toEqual({ installed: false });
  });

  test("foreign jail.local, comma list, empty ban list before another jail", () => {
    const s = parseStatus(res(FOREIGN));
    if (!s.installed) throw new Error("expected installed");
    expect(s.enabled).toBe(false);
    expect(s.managed).toBe(false);
    expect(s.whitelist).toEqual(["10.0.0.0/8", "192.168.1.10"]);
    expect(s.bantime).toBe("86400");
    expect(s.maxretry).toBeUndefined();
    expect(s.jails.map((j) => j.name)).toEqual(["nginx-http-auth", "sshd"]);
    expect(s.jails[0]).toMatchObject({
      currentlyFailed: 1,
      totalFailed: 17,
      totalBanned: 4,
      banned: [],
    });
    expect(s.jails[1]).toMatchObject({
      currentlyBanned: 1,
      banned: ["45.67.89.10"],
    });
  });

  test("CRLF line endings", () => {
    expect(parseStatus(res(DEBIAN.replace(/\n/g, "\r\n")))).toEqual(
      parseStatus(res(DEBIAN)),
    );
  });

  // No success marker in this command: empty output reads as "installed, stopped".
  test("empty output", () => {
    expect(parseStatus(res(""))).toMatchObject({
      installed: true,
      active: false,
      jails: [],
    });
  });
});

test("statusCommand: default is systemd-aware, openrc uses rc-service", () => {
  expect(STATUS_COMMAND).toContain("systemctl is-active --quiet fail2ban");
  expect(statusCommand({ family: "linux", init: "openrc" } as never)).toContain(
    "rc-service fail2ban status",
  );
});

describe("parseClientIp", () => {
  test("address or null", () => {
    expect(parseClientIp(res("203.0.113.5\n"))).toBe("203.0.113.5");
    expect(parseClientIp(res("2001:db8::42\r\n"))).toBe("2001:db8::42");
    expect(parseClientIp(res("\n"))).toBeNull();
  });
});

describe("validIp", () => {
  test.each([
    "1.2.3.4",
    "10.0.0.0/8",
    " 192.168.1.1 ",
    "::1",
    "2001:db8::/32",
    "fe80::1",
  ])("accepts %s", (ip) => expect(validIp(ip)).toBe(true));
  test.each([
    "256.1.1.1",
    "1.2.3.4/33",
    "1.2.3",
    "example.com",
    "",
    "1.2.3.4; rm -rf /",
  ])("rejects %s", (ip) => expect(validIp(ip)).toBe(false));
  // Was a bug (fixed): any hex+colon string passes as IPv6 (":", "cafe:", "1:2:3:4:5:6:7:8:9"); fail2ban then rejects the jail.local.
  test("rejects malformed IPv6", () => {
    expect(validIp(":")).toBe(false);
    expect(validIp("cafe:")).toBe(false);
    expect(validIp("1:2:3:4:5:6:7:8:9")).toBe(false);
  });
});

describe("bantimeLabel", () => {
  test("known values", () => {
    expect(bantimeLabel(undefined)).toBe(
      tr("10 мин (по умолчанию)", "10 min (default)"),
    );
    expect(bantimeLabel("-1")).toBe(tr("навсегда", "forever"));
    expect(bantimeLabel("1h")).toBe(tr("1 час", "1 hour"));
  });
  test("seconds", () => {
    expect(bantimeLabel("600")).toBe(`10 ${tr("мин", "min")}`);
    expect(bantimeLabel("3600")).toBe(`1 ${tr("ч", "h")}`);
    expect(bantimeLabel("86400")).toBe(`1 ${tr("д", "d")}`);
  });
  test("other fail2ban time strings are shown as is", () => {
    expect(bantimeLabel("2d")).toBe("2d");
  });
});
