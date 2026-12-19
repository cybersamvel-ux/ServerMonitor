/// <reference types="jest" />
/**
 * Parser of src/lib/services.ts: parseAutostart (AUTOSTART_COMMAND), plus serviceKind,
 * isSystemService, shortService and autostartCommand.
 *
 * Fixtures:
 * - OPENRC — REAL: AUTOSTART_COMMAND in alpine:3 with openrc, openssh, nginx; sshd added to
 *   default, nginx to boot+default (trimmed).
 * - FREEBSD — the module's REAL FreeBSD branch run in debian:12 over a fake `uname` (FreeBSD)
 *   and `service -e` / `service -l` printing the documented output.
 * - SYSTEMD — hand-written from `systemctl list-unit-files --type=service --no-legend` (needs a
 *   running systemd), passed through the command's awk by hand.
 */
import {
  AUTOSTART_COMMAND,
  autostartCommand,
  failureText,
  isSystemService,
  parseAutostart,
  parseInstalled,
  parseServiceDetail,
  serviceActionCommand,
  serviceDetailCommand,
  serviceKind,
  shortService,
} from "@/lib/services";

jest.mock("@/lib/agent", () => ({ runShell: jest.fn() }));
jest.mock("@/lib/action-log", () => ({ logged: jest.fn() }));

const OPENRC = `A backlight disabled
A binfmt disabled
A bootmisc disabled
A hostname disabled
A local disabled
A nginx enabled
A s6-svscan disabled
A sshd enabled
A swap disabled
__AUTO_OK__
`;

const FREEBSD = `A DAEMON disabled
A cleanvar enabled
A nginx enabled
A ntpd disabled
A sshd enabled
__AUTO_OK__
`;

const SYSTEMD = `A cron.service enabled
A dbus.service static
A docker.service enabled
A nginx.service disabled
A postgresql.service enabled-runtime
A sshd.service alias
A systemd-journald.service static
A apt-daily.service indirect
A rc-local.service generated
A ctrl-alt-del.service masked
__AUTO_OK__
`;

describe("AUTOSTART_COMMAND", () => {
  test("ends with the marker and skips templates", () => {
    expect(AUTOSTART_COMMAND).toMatch(/__AUTO_OK__$/);
    expect(AUTOSTART_COMMAND).toContain("@\\.service$");
  });
});

describe("parseAutostart", () => {
  test("real OpenRC output", () => {
    const m = parseAutostart(OPENRC)!;
    expect(m.size).toBe(9);
    expect(m.get("sshd")).toBe("on");
    expect(m.get("nginx")).toBe("on");
    expect(m.get("swap")).toBe("off");
    expect(m.get("s6-svscan")).toBe("off");
  });

  test("FreeBSD rc.d output", () => {
    const m = parseAutostart(FREEBSD)!;
    expect([...m.entries()]).toEqual([
      ["DAEMON", "off"],
      ["cleanvar", "on"],
      ["nginx", "on"],
      ["ntpd", "off"],
      ["sshd", "on"],
    ]);
  });

  test("systemd unit-file states", () => {
    const m = parseAutostart(SYSTEMD)!;
    expect(m.get("cron.service")).toBe("on");
    expect(m.get("postgresql.service")).toBe("on"); // enabled-runtime
    expect(m.get("nginx.service")).toBe("off");
    for (const n of [
      "dbus.service",
      "sshd.service",
      "systemd-journald.service",
      "apt-daily.service",
      "rc-local.service",
      "ctrl-alt-del.service",
    ])
      expect(m.get(n)).toBe("fixed");
  });

  test("CRLF line endings", () => {
    const m = parseAutostart(SYSTEMD.replace(/\n/g, "\r\n"))!;
    expect(m.get("nginx.service")).toBe("off");
    expect(m.get("cron.service")).toBe("on");
    expect(m.size).toBe(10);
  });

  test("no marker → null", () => {
    expect(parseAutostart("A cron.service enabled\n")).toBeNull();
    expect(parseAutostart("")).toBeNull();
  });

  test("marker only (unknown init) → empty map", () => {
    expect(parseAutostart("__AUTO_OK__\n")!.size).toBe(0);
  });

  test("noise lines and a line without a state", () => {
    const m = parseAutostart(
      "Failed to connect to bus: No such file or directory\nA lonely\n  A nginx.service enabled  \n__AUTO_OK__",
    )!;
    expect(m.get("lonely")).toBe("fixed");
    expect(m.get("nginx.service")).toBe("on");
    expect(m.size).toBe(2);
  });
});

describe("services helpers", () => {
  test("serviceKind", () => {
    const s = (active: string, sub: string) => ({
      name: "x",
      active,
      sub,
      description: "",
    });
    expect(serviceKind(s("active", "running"))).toBe("running");
    expect(serviceKind(s("active", "exited"))).toBe("done");
    expect(serviceKind(s("failed", "failed"))).toBe("failed");
    expect(serviceKind(s("activating", "start"))).toBe("starting");
    expect(serviceKind(s("deactivating", "stop"))).toBe("starting");
    expect(serviceKind(s("inactive", "dead"))).toBe("stopped");
    expect(serviceKind(s("weird", ""))).toBe("stopped");
    // Falls and is started again and again.
    expect(serviceKind(s("activating", "auto-restart"))).toBe("failed");
  });

  test("isSystemService per init", () => {
    expect(isSystemService("systemd-journald.service")).toBe(true);
    expect(isSystemService("nginx.service")).toBe(false);
    expect(isSystemService("swap")).toBe(false);
    expect(
      isSystemService("swap", { family: "linux", init: "openrc" } as never),
    ).toBe(true);
    expect(
      isSystemService("nginx", { family: "linux", init: "openrc" } as never),
    ).toBe(false);
    expect(
      isSystemService("cleanvar", {
        family: "freebsd",
        init: "bsdrc",
      } as never),
    ).toBe(true);
    const win = { family: "windows" } as never;
    expect(isSystemService("CDPUserSvc_4f2a1", win)).toBe(true);
    expect(isSystemService("wuauserv", win)).toBe(true);
    expect(isSystemService("MSSQLSERVER", win)).toBe(false);
  });

  test("shortService", () => {
    expect(shortService("nginx.service")).toBe("nginx");
    expect(shortService("sshd")).toBe("sshd");
  });

  test("autostartCommand", () => {
    const on = autostartCommand("nginx.service", true, true);
    expect(on).toContain("systemctl enable --now nginx.service");
    expect(on).toContain(
      "rc-update add nginx default 2>&1 && rc-service nginx start",
    );
    expect(on).toContain("service nginx enable 2>&1 && service nginx start");
    expect(autostartCommand("nginx", false)).toContain(
      "systemctl disable nginx",
    );
    expect(() => autostartCommand("x; rm -rf /", true)).toThrow();
  });
});

describe("installed services with systemd", () => {
  const r = parseInstalled(`A ssh.service disabled
A nginx.service disabled
A docker.service enabled
A cups.service disabled
W ssh.socket
W docker.socket
UP 1000
I ssh.service 4194304 400 ssh.socket
I nginx.service - - -
I docker.service 83886080 1200 docker.socket
I cups.service - - cups.socket cups.path
M docker.service 52428800
__AUTO_OK__`)!;
  test("a service its socket starts is not \"off at boot\"", () => {
    expect(r.auto.get("ssh.service")).toBe("fixed");
    expect(r.info.get("ssh.service")).toEqual({ memory: 4194304, age: 600, via: ["ssh.socket"] });
    expect(r.auto.get("nginx.service")).toBe("off");
    // Its sockets are off too.
    expect(r.auto.get("cups.service")).toBe("off");
    expect(r.auto.get("docker.service")).toBe("on");
  });
  test("a start time after the uptime is dropped", () => {
    expect(r.info.get("docker.service")?.age).toBeUndefined();
    expect(r.info.get("docker.service")?.memory).toBe(52428800);
  });
});

describe("one service", () => {
  test("detail", () => {
    const d = parseServiceDetail({
      stdout: `MainPID=812
ActiveState=failed
SubState=failed
Result=exit-code
ExecMainStatus=1
NRestarts=3
TasksCurrent=[not set]
CanReload=yes
port=tcp 0.0.0.0:80
port=tcp [::]:80
port=tcp 127.0.0.1:9000
log=2026-12-19T08:50:48+0000 web nginx[12]: bind() to 0.0.0.0:80 failed
__SD_OK__`,
    });
    expect(d).toMatchObject({ pid: 812, restarts: 3, canReload: true, tasks: undefined });
    expect(d.ports[0]).toBe("80");
    expect(d.ports[1]).toMatch(/^9000 \(/);
    expect(d.log).toEqual(["19.12 08:50:48  bind() to 0.0.0.0:80 failed"]);
    expect(failureText(d)).toContain("1");
    expect(failureText({ result: "success", sub: "running" })).toBeNull();
    expect(serviceDetailCommand("x; rm")).toBeNull();
  });
  test("actions", () => {
    const restart = serviceActionCommand("nginx.service", "restart");
    expect(restart.indexOf("nginx -t")).toBeLessThan(restart.indexOf("systemctl restart"));
    expect(serviceActionCommand("docker", "stop", ["docker.socket"])).toContain(
      "systemctl stop docker.socket docker.service",
    );
    expect(() => serviceActionCommand("a b", "stop")).toThrow();
  });
});
