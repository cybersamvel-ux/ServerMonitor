/// <reference types="jest" />
/**
 * Parser of src/lib/processes.ts: parseProcs (PROC_COMMAND / BSD_PROC_COMMAND / the Windows
 * script via procCommand), plus protectedReason / riskyReason / ageText on parsed rows.
 *
 * Fixtures:
 * - DEBIAN — REAL: PROC_COMMAND in debian:12 (+procps) with a busy loop and two copies of
 *   sleep named "Web Content" and "a)b" (spaces / ")" in the /proc/<pid>/stat name).
 * - ALPINE — REAL: PROC_COMMAND in alpine:3 — BusyBox ps rejects the -o list, so this is the
 *   /proc/status + cmdline fallback; a `sleep` runs as nobody.
 * - FREEBSD — the module's REAL awk run in debian:12 over a fake `ps`/`sysctl` printing
 *   FreeBSD's documented `ps -o pid,ppid,user,%cpu,rss,etime,state,comm,args` format. The awk
 *   only ran after fixing the newline in its printf (see the BUG test below).
 * - SYSTEMD_DOCKER — hand-written: U/C lines need systemd cgroups and a Docker daemon.
 * - WINDOWS — hand-written from WIN_PROC_SCRIPT's output format, CRLF endings.
 */
import {
  ageText,
  groupProcs,
  parseDetail,
  procTitle,
  safeArgs,
  BSD_PROC_COMMAND,
  parseProcs,
  procCommand,
  PROC_COMMAND,
  protectedReason,
  riskyReason,
} from "@/lib/processes";

// babel-jest hoists these. processes.ts pulls in the SSH / UI layers; the parser needs none.
jest.mock("@/lib/agent", () => ({
  runShell: jest.fn(),
  shq: (s: string) => `'${s}'`,
}));
jest.mock("@/lib/action-log", () => ({ logged: jest.fn() }));
jest.mock("@/lib/ssh/connection-manager", () => ({
  exec: jest.fn(),
  setLoginShellWrap: jest.fn(),
}));
jest.mock("@/lib/servers", () => ({
  getServer: jest.fn(),
  updateServer: jest.fn(),
  useServer: jest.fn(),
}));

const DEBIAN = `cores=16 mem=16224116 hz=100
P\t1\t0\troot\t0.0\t1744896\t7\tS\tsh\tsh -c apt-get -qq update >/dev/null && apt-get -qq install -y procps >/dev/null 2>&1; sh /w/procrun.sh
P\t190\t1\troot\t0.0\t1744896\t2\tS\tsh\tsh /w/procrun.sh
P\t192\t190\troot\t0.0\t1482752\t2\tS\tWeb Content\t/tmp/Web Content 1000
P\t194\t190\troot\t0.0\t1474560\t2\tS\ta)b\t/tmp/a)b 1000
P\t195\t190\troot\t100.0\t1748992\t2\tR\tsh\tsh -c while :; do :; done
P\t197\t190\troot\t0.0\t1847296\t1\tS\tsh\tsh /w/proc.sh
__PS_OK__
`;

const ALPINE = `cores=16 mem=16224116 hz=100
P\t1\t0\troot\t0.0\t995328\t2\tS\tsh\tsh /w/procrun2.sh
P\t10\t1\troot\t0.0\t1089536\t1\tS\tsh\tsh /w/proc.sh
P\t7\t1\tnobody\t0.0\t1073152\t2\tS\tsleep\tsleep 1000
P\t8\t1\troot\t101.0\t1028096\t2\tR\tsh\tsh -c while :; do :; done
__PS_OK__
`;

const FREEBSD = `cores=4 mem=8347468 hz=100
P\t0\t0\troot\t0.0\t0\t1047845\tDLs\tkernel\t[kernel]
P\t1\t0\troot\t0.0\t1130496\t1047844\tILs\tinit\t/sbin/init
P\t812\t1\troot\t0.0\t21061632\t3723\tSs\tsshd\tsshd: /usr/sbin/sshd [listener] 0 of 10-100 startups (sshd)
P\t1530\t812\twww\t12.5\t106835968\t307\tS\tphp-fpm\tphp-fpm: pool www (php-fpm)
__PS_OK__
`;

const SYSTEMD_DOCKER = `cores=2 mem=2014000 hz=100
U\t812\tssh.service\t
U\t900\tuser@1000.service\t
U\t1500\tdocker.service\t
U\t2100\t\t3f2a1b4c5d6e
U\t2200\t\tabcdef012345
C 3f2a1b4c5d6e web-nginx
C 99aa88bb77cc redis
P\t1\t0\troot\t0.0\t12582912\t864000\tS\tsystemd\t/sbin/init
P\t2\t0\troot\t0.0\t0\t864000\tS\tkthreadd\t[kthreadd]
P\t15\t2\troot\t0.0\t0\t864000\tI\tkworker/0:1-events\t[kworker/0:1-events]
P\t20\t2\troot\t0.0\t0\t864000\tS\tksoftirqd/1\t
P\t812\t1\troot\t0.0\t7340032\t864000\tS\tsshd\tsshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups
P\t900\t1\talice\t0.0\t9437184\t3600\tS\tsystemd\t/lib/systemd/systemd --user
P\t1500\t1\troot\t3.0\t83886080\t864000\tS\tdockerd\t/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock
P\t2100\t2080\t101\t150.0\t10485760\t500\tS\tnginx\tnginx: worker process
P\t2200\t2190\t999\t0.5\t4194304\t500\tS\tredis-server\tredis-server *:6379
__PS_OK__
`;

const WINDOWS = [
  "cores=8 mem=16776624 hz=100",
  "P\t4\t0\t\t0.4\t155648\t864000\tS\tSystem\t[System]",
  'P\t3120\t712\tSYSTEM\t0\t9846784\t864000\tS\tsshd\t"C:\\Windows\\System32\\OpenSSH\\sshd.exe"',
  "U\t3120\tsshd\t",
  "P\t6000\t712\tNETWORK SERVICE\t1.5\t20971520\t864000\tS\tsvchost\tC:\\Windows\\system32\\svchost.exe -k NetworkService -p",
  "P\t5000\t3120\tAdministrator\t12.5\t52428800\t60\tS\tpowershell\tpowershell.exe -NoProfile -EncodedCommand ABC",
  "__PS_OK__",
  "",
].join("\r\n");

const byPid = (list: ReturnType<typeof parseProcs>, pid: number) => {
  const p = list.procs.find((x) => x.pid === pid);
  if (!p) throw new Error(`no pid ${pid}`);
  return p;
};

describe("procCommand", () => {
  test("picks the command by platform", () => {
    expect(procCommand()).toBe(PROC_COMMAND);
    expect(procCommand({ family: "freebsd" } as never)).toBe(BSD_PROC_COMMAND);
    expect(procCommand({ family: "windows" } as never)).toMatch(/powershell/i);
  });

  // Was a bug (fixed): BSD_PROC_COMMAND's awk printf string holds a raw TAB…NEWLINE (not \t…\n); awk fails with
  // "runaway string constant"/"newline in string", so FreeBSD prints only the cores= line.
  test("BSD awk printf has no raw newline inside the string", () => {
    expect(BSD_PROC_COMMAND).not.toMatch(/printf "P[^"]*\n/);
  });
});

describe("parseProcs", () => {
  test('real Debian output: names with spaces and ")"', () => {
    const r = parseProcs(DEBIAN);
    expect(r.cores).toBe(16);
    expect(r.memTotal).toBe(16224116 * 1024);
    expect(r.procs).toHaveLength(6);
    const web = byPid(r, 192);
    expect(web).toMatchObject({
      ppid: 190,
      user: "root",
      name: "Web Content",
      args: "/tmp/Web Content 1000",
      rss: 1482752,
      age: 2,
      state: "S",
      kernel: false,
    });
    expect(byPid(r, 194).name).toBe("a)b");
    const busy = byPid(r, 195);
    expect(busy.cpu).toBe(100);
    expect(busy.state).toBe("R");
    expect(busy.memPct).toBeCloseTo((1748992 / (16224116 * 1024)) * 100, 6);
    expect(byPid(r, 1).args).toBe(
      "sh -c apt-get -qq update >/dev/null && apt-get -qq install -y procps >/dev/null 2>&1; sh /w/procrun.sh",
    );
    expect(r.cpuTotal).toBeCloseTo(100 / 16);
  });

  test("real Alpine (BusyBox /proc fallback): user names, >100% CPU", () => {
    const r = parseProcs(ALPINE);
    expect(r.procs.map((p) => p.pid)).toEqual([1, 10, 7, 8]);
    expect(byPid(r, 7)).toMatchObject({
      user: "nobody",
      name: "sleep",
      args: "sleep 1000",
    });
    expect(byPid(r, 8).cpu).toBe(101);
    expect(r.cpuTotal).toBeCloseTo(101 / 16);
  });

  test("FreeBSD ps output", () => {
    const r = parseProcs(FREEBSD);
    expect(r.cores).toBe(4);
    expect(r.memTotal).toBe(8347468 * 1024);
    expect(byPid(r, 0)).toMatchObject({
      kernel: true,
      name: "kernel",
      state: "DLs",
    });
    const sshd = byPid(r, 812);
    expect(sshd).toMatchObject({
      ppid: 1,
      user: "root",
      age: 3723,
      rss: 21061632,
      kernel: false,
    });
    expect(sshd.args).toBe(
      "sshd: /usr/sbin/sshd [listener] 0 of 10-100 startups (sshd)",
    );
    expect(byPid(r, 1530)).toMatchObject({ user: "www", cpu: 12.5, age: 307 });
    expect(protectedReason(sshd)).not.toBeNull();
    expect(protectedReason(byPid(r, 1))).not.toBeNull();
    expect(protectedReason(byPid(r, 1530))).toBeNull();
  });

  test("systemd units, docker containers, kernel threads", () => {
    const r = parseProcs(SYSTEMD_DOCKER);
    expect(byPid(r, 812).unit).toBe("ssh.service");
    expect(byPid(r, 900).unit).toBeUndefined(); // user@… is a session, not a service
    expect(byPid(r, 1500).unit).toBe("docker.service");
    expect(byPid(r, 2100).container).toBe("web-nginx");
    expect(byPid(r, 2100).unit).toBeUndefined();
    expect(byPid(r, 2200).container).toBe("abcdef012345"); // id with no name line
    expect(byPid(r, 2100).user).toBe("101"); // numeric uid without a passwd entry
    for (const pid of [2, 15, 20]) expect(byPid(r, pid).kernel).toBe(true);
    // BusyBox prints empty args for kernel threads: falls back to the comm name.
    expect(byPid(r, 20).args).toBe("ksoftirqd/1");
    expect(byPid(r, 20).name).toBe("ksoftirqd/1");
    // 153.5% over 2 cores.
    expect(r.cpuTotal).toBeCloseTo(153.5 / 2);

    expect(protectedReason(byPid(r, 812))).not.toBeNull();
    expect(protectedReason(byPid(r, 15))).not.toBeNull();
    expect(protectedReason(byPid(r, 2100))).toBeNull();
    expect(riskyReason(byPid(r, 1500))).not.toBeNull();
    expect(riskyReason(byPid(r, 900))).not.toBeNull(); // systemd
    expect(riskyReason(byPid(r, 2200))).toBeNull();
  });

  test("cpuTotal is capped at 100", () => {
    const r = parseProcs(
      "cores=1 mem=1000 hz=100\nP\t5\t1\tu\t150.0\t0\t1\tR\tx\tx\n__PS_OK__\n",
    );
    expect(r.cpuTotal).toBe(100);
  });

  test("Windows, CRLF: users with spaces, service of sshd, System", () => {
    const r = parseProcs(WINDOWS);
    const win = { family: "windows" } as never;
    expect(r.cores).toBe(8);
    expect(r.memTotal).toBe(16776624 * 1024);
    expect(r.procs).toHaveLength(4);
    const sys = byPid(r, 4);
    expect(sys).toMatchObject({
      user: "",
      name: "System",
      args: "[System]",
      cpu: 0.4,
    });
    expect(protectedReason(sys, win)).not.toBeNull();
    const sshd = byPid(r, 3120);
    expect(sshd.unit).toBe("sshd");
    expect(sshd.args).toBe('"C:\\Windows\\System32\\OpenSSH\\sshd.exe"');
    expect(protectedReason(sshd, win)).not.toBeNull();
    const svc = byPid(r, 6000);
    expect(svc.user).toBe("NETWORK SERVICE");
    expect(svc.args.endsWith("-p")).toBe(true);
    expect(riskyReason(svc)).not.toBeNull();
    expect(protectedReason(byPid(r, 5000), win)).toBeNull();
  });

  test("no marker → throws with a message", () => {
    expect(() =>
      parseProcs(
        "cores=2 mem=100 hz=100\nP\t1\t0\troot\t0\t0\t0\tS\tinit\t/sbin/init\n",
      ),
    ).toThrow(/\S/);
  });

  test("empty output → throws", () => {
    expect(() => parseProcs("")).toThrow();
  });

  test("marker only (header lost): defaults, no processes", () => {
    const r = parseProcs("__PS_OK__\n");
    expect(r).toEqual({ procs: [], cores: 1, memTotal: 0, cpuTotal: 0 });
  });

  test("a 300-char command line and tabs-in-args survive", () => {
    const long = "java " + "-Dx=y ".repeat(49);
    const r = parseProcs(
      `cores=4 mem=100 hz=100\nP\t42\t1\tapp\t1.0\t2048\t10\tS\tjava\t${long}\textra\n__PS_OK__\n`,
    );
    expect(byPid(r, 42).args).toBe(`${long}\textra`);
    expect(byPid(r, 42).memPct).toBeCloseTo((2048 / (100 * 1024)) * 100);
  });
});

describe("ageText", () => {
  test.each([
    [59, /^59 /],
    [60, /^1 /],
    [7200, /^2 /],
    [3 * 86400 + 5, /^3 /],
  ])("%d s", (sec, re) => {
    expect(ageText(sec)).toMatch(re);
  });
});

describe("own session, totals, zombies", () => {
  const r = parseProcs(`cores=2 mem=4000 hz=100
self=502
used=1000
busy=37.5
U\t700\t\t7b38fc70a7ff
U\t701\t\t7b38fc70a7ff
U\t800\tcron.service\t
C 7b38fc70a7ff web
P\t1\t0\troot\t0.0\t100\t9\tS\tsystemd\t/sbin/init
P\t300\t1\troot\t0.0\t100\t9\tS\tsshd\tsshd: /usr/sbin/sshd -D [listener]
P\t500\t300\troot\t0.0\t100\t9\tS\tsshd\tsshd: root@notty
P\t501\t500\troot\t0.0\t100\t1\tS\tsudo\tsudo sh
P\t502\t501\troot\t0.0\t100\t1\tS\tsh\tsh -s
P\t503\t502\troot\t9.0\t100\t0\tR\tcat\tcat /proc/1/stat
P\t600\t300\troot\t0.0\t100\t9\tS\tsshd\tsshd: root@pts/0
P\t700\t1\troot\t20.0\t300\t9\tS\tMainThread\tnode /app/api/index.js
P\t701\t700\troot\t5.0\t200\t9\tS\tnode\tnode worker.js
P\t702\t700\troot\t0.0\t0\t9\tZ\tsh\t[sh] <defunct>
P\t800\t1\troot\t1.0\t900\t9\tS\tcron\t/usr/sbin/cron -f
__PS_OK__`);
  test("the listing itself is left out, its session is marked", () => {
    expect(r.procs.map((p) => p.pid)).toEqual([1, 300, 500, 600, 700, 701, 702, 800]);
    expect(r.procs.filter((p) => p.mine).map((p) => p.pid)).toEqual([500]);
  });
  test("totals come from the system", () => {
    expect(r.cpuTotal).toBe(37.5);
    expect(r.memUsed).toBe(1000 * 1024);
  });
  test("a zombie is no kernel thread and can't be ended", () => {
    expect(byPid(r, 702).kernel).toBe(false);
    expect(protectedReason(byPid(r, 702))).not.toBeNull();
  });
  test("groups", () => {
    const g = groupProcs(r.procs, "cpu");
    expect(g[0]).toMatchObject({ title: "web", kind: "container", cpu: 25, rss: 500 });
    expect(groupProcs(r.procs, "mem")[0]).toMatchObject({ title: "cron", kind: "unit" });
    expect(byPid(r, 700).cid).toBe("7b38fc70a7ff");
  });
  test.each([
    ["MainThread", "node /app/api/index.js", "node api/index.js"],
    ["python3", "python3 -m http.server 80", "python3 http.server"],
    ["java", "java -Xmx1g -cp /a:/b -jar /opt/app.jar", "java opt/app.jar"],
    ["node", "node -e while(1){}", "node"],
    ["systemd-journal", "/lib/systemd/systemd-journald", "systemd-journald"],
    ["nginx", "nginx: worker process", "nginx"],
    ["next-server (v", "next-server (v", "next-server"],
  ])("procTitle %s", (name, args, title) => {
    expect(procTitle({ ...byPid(r, 700), name, args })).toBe(title);
  });
});

test("safeArgs hides passwords only", () => {
  expect(safeArgs("mysql --user=bob --password=qwe --host db")).toBe(
    "mysql --user=bob --password=••• --host db",
  );
  expect(safeArgs("app --token abc -v")).toBe("app --token ••• -v");
  expect(safeArgs("run postgres://bob:qwe@db/x")).toBe("run postgres://bob:•••@db/x");
  expect(safeArgs("/usr/sbin/sshd -D")).toBe("/usr/sbin/sshd -D");
});

test("parseDetail", () => {
  expect(
    parseDetail({
      stdout:
        "alive=1\nexe=/usr/bin/node\ncwd=/app\nargs=node a.js \nport=tcp 0.0.0.0:80\nport=tcp [::]:80\nport=tcp 127.0.0.1:9000\n__PD_OK__",
    }),
  ).toMatchObject({ alive: true, cwd: "/app", args: "node a.js", ports: ["80", expect.stringMatching(/^9000 /)] });
});
