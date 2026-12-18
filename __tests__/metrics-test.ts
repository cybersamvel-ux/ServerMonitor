/// <reference types="jest" />
/// <reference types="node" />
/**
 * Parser of src/lib/metrics.ts: parseMetrics (metricsCommand / metricsCommandFor output).
 *
 * Fixtures:
 * - fixtures/metrics/debian12-warmup.txt — REAL: the /proc branch of metricsCommand(true)
 *   (procCommand with the warm-up sample) run in debian:12.
 * - ALPINE — REAL: the same without warm-up in alpine:3 (BusyBox df), meminfo trimmed to the
 *   lines that matter.
 * - Status-tail lines (__SM_REBOOT__, __SM_JOB__…, __SM_DONE__…) — hand-written from
 *   STATUS_TAIL / lib/job-marker (they need a real package job on the server).
 * - Agent JSON (smagent metrics / smagent version) and the Windows "not recognized" errors —
 *   hand-written from the Metrics type and cmd.exe's documented message.
 * - ARM_NO_MODEL — hand-written: an aarch64 box (no "model name" in /proc/cpuinfo, so grep
 *   prints nothing) on an old kernel without MemAvailable.
 */
import * as fs from "fs";
import * as path from "path";

import { metricsCommand, metricsCommandFor, parseMetrics } from "@/lib/metrics";

const DEBIAN = fs.readFileSync(
  path.join(__dirname, "fixtures", "metrics", "debian12-warmup.txt"),
  "utf8",
);

const ALPINE = `cpu  24201 0 15474 1190934 21689 0 9569 0 0 0
__SM__
MemTotal:       16224116 kB
MemFree:        12774672 kB
MemAvailable:   15016716 kB
SwapTotal:       4194304 kB
SwapFree:        4194304 kB
__SM__
2.78 1.30 0.79 4/590 11
__SM__
786.79 11909.36
__SM__
16
__SM__
492e2644321d
__SM__
Linux 6.18.58.1-microsoft-standard-WSL2
__SM__
overlay              1055762868   5620288 996439108   1% /
__SM__
model name\t: 12th Gen Intel(R) Core(TM) i7-12650H`;

const ARM_NO_MODEL = `cpu  100 0 100 800 0 0 0 0 0 0
__SM__
MemTotal:        1003456 kB
MemFree:          200000 kB
Buffers:           10000 kB
__SM__
0.00 0.01 0.05 1/90 321
__SM__
12.00 40.00
__SM__
4
__SM__
pi-node
__SM__
Linux 4.4.0-arm64
__SM__
/dev/mmcblk0p2   30000000 10000000 18000000  36% /
__SM__
`;

const AGENT_METRICS = JSON.stringify({
  ok: true,
  data: {
    hostname: "bsd1",
    platform: "FreeBSD 14.1-RELEASE",
    uptime: 3600,
    cpu: { usage: 12.5, cores: 4, model: "Intel Xeon" },
    load: [0.1, 0.2, 0.3],
    memory: { total: 8589934592, used: 2147483648 },
    disk: { total: 107374182400, used: 53687091200 },
    swap: { total: 2147483648, used: 0 },
    timestamp: 1734500000000,
  },
});
const AGENT_VERSION = '{"ok":true,"data":{"version":"1.4.2"}}';

describe("metricsCommand", () => {
  test("falls back to /proc and appends the status tail", () => {
    const cmd = metricsCommand(true);
    expect(cmd).toContain("/usr/local/bin/smagent metrics");
    expect(cmd).toContain("sleep 0.5");
    expect(metricsCommand(false)).not.toContain("sleep 0.5");
    expect(cmd).toContain("__SM_REBOOT__");
  });
  test("Windows runs only the agent; FreeBSD reports no agent", () => {
    expect(metricsCommandFor({ family: "windows" } as never, false)).toBe(
      "C:\\ProgramData\\smagent\\smagent.exe metrics",
    );
    const bsd = metricsCommandFor({ family: "freebsd" } as never, false);
    expect(bsd).toContain("__SM_NO_AGENT__");
    expect(bsd).not.toContain("/proc/stat");
  });
});

describe("parseMetrics — /proc branch", () => {
  test("real Debian 12 output with the warm-up sample", () => {
    const { metrics, cpuSample } = parseMetrics(DEBIAN, null);
    expect(metrics.hostname).toBe("73afeccf3be4");
    expect(metrics.platform).toBe("Linux 6.18.58.1-microsoft-standard-WSL2");
    expect(metrics.uptime).toBeCloseTo(708.23);
    expect(metrics.cpu.cores).toBe(16);
    expect(metrics.cpu.model).toBe("12th Gen Intel(R) Core(TM) i7-12650H");
    // Two samples: idle+iowait 1094675 → 1095440, total 1135050 → 1135852.
    expect(cpuSample).toEqual({ idle: 1095440, total: 1135852 });
    expect(metrics.cpu.usage).toBeCloseTo((1 - 765 / 802) * 100, 5);
    expect(metrics.load).toEqual([0.55, 0.61, 0.55]);
    expect(metrics.memory).toEqual({
      total: 16224116 * 1024,
      used: (16224116 - 15238248) * 1024,
    });
    expect(metrics.disk).toEqual({
      total: 1055762868 * 1024,
      used: 5438312 * 1024,
    });
    expect(metrics.viaAgent).toBeUndefined();
    expect(metrics.rebootRequired).toBeUndefined();
    expect(metrics.job).toBeUndefined();
    expect(metrics.lastJob).toBeUndefined();
  });

  test("real Alpine output, single sample: usage from the previous poll", () => {
    const first = parseMetrics(ALPINE, null);
    expect(first.metrics.cpu.usage).toBe(0);
    expect(first.cpuSample).toEqual({
      idle: 1190934 + 21689,
      total: 24201 + 15474 + 1190934 + 21689 + 9569,
    });
    const prev = {
      idle: first.cpuSample!.idle - 300,
      total: first.cpuSample!.total - 400,
    };
    const second = parseMetrics(ALPINE, prev);
    expect(second.metrics.cpu.usage).toBeCloseTo(25);
    expect(second.metrics.disk).toEqual({
      total: 1055762868 * 1024,
      used: 5620288 * 1024,
    });
    expect(second.metrics.hostname).toBe("492e2644321d");
  });

  test("no model name, no MemAvailable (old ARM kernel)", () => {
    const { metrics } = parseMetrics(ARM_NO_MODEL, null);
    expect(metrics.cpu.model).toBe("unknown");
    expect(metrics.memory).toEqual({
      total: 1003456 * 1024,
      used: (1003456 - 200000) * 1024,
    });
    expect(metrics.cpu.cores).toBe(4);
    expect(metrics.disk?.total).toBe(30000000 * 1024);
  });

  test("status tail: reboot flag, running job, last finished job", () => {
    const raw = `${DEBIAN}\n__SM_REBOOT__\n__SM_JOB__upgrade-all\n__SM_DONE__upgrade 0 1734500000 0 1734500600\n`;
    const { metrics } = parseMetrics(raw, null);
    expect(metrics.rebootRequired).toBe(true);
    expect(metrics.job).toBe("upgrade-all");
    expect(metrics.lastJob).toEqual({
      kind: "upgrade",
      ok: true,
      ageSec: 600,
      reboot: false,
    });
    // The tail lines don't leak into the last section.
    expect(metrics.cpu.model).toBe("12th Gen Intel(R) Core(TM) i7-12650H");
  });

  test("a failed job that needs a reboot sets rebootRequired", () => {
    const raw = `${DEBIAN}\n__SM_DONE__refresh 100 1734500000 1 1734500005\n`;
    const { metrics } = parseMetrics(raw, null);
    expect(metrics.lastJob).toEqual({
      kind: "refresh",
      ok: false,
      ageSec: 5,
      reboot: true,
    });
    expect(metrics.rebootRequired).toBe(true);
  });

  test("empty output → UNSUPPORTED_OS", () => {
    expect(() => parseMetrics("", null)).toThrow(
      expect.objectContaining({ code: "UNSUPPORTED_OS" }),
    );
  });

  test("no /proc (FreeBSD sh errors) → UNSUPPORTED_OS with a message", () => {
    const raw =
      "head: /proc/stat: No such file or directory\n__SM__\ncat: /proc/meminfo: No such file or directory\n__SM__\n";
    try {
      parseMetrics(raw, null);
      throw new Error("did not throw");
    } catch (e) {
      expect((e as { code?: string }).code).toBe("UNSUPPORTED_OS");
      expect((e as Error).message.length).toBeGreaterThan(10);
    }
  });

  test("CRLF line endings", () => {
    const { metrics } = parseMetrics(DEBIAN.replace(/\n/g, "\r\n"), null);
    expect(metrics.hostname).toBe("73afeccf3be4");
    expect(metrics.platform).toBe("Linux 6.18.58.1-microsoft-standard-WSL2");
    expect(metrics.memory.total).toBe(16224116 * 1024);
    expect(metrics.cpu.model).toBe("12th Gen Intel(R) Core(TM) i7-12650H");
    expect(metrics.disk?.used).toBe(5438312 * 1024);
  });
});

describe("parseMetrics — agent branch", () => {
  test("agent JSON plus its version", () => {
    const { metrics, cpuSample } = parseMetrics(
      `${AGENT_METRICS}\n${AGENT_VERSION}\n`,
      null,
    );
    expect(cpuSample).toBeNull();
    expect(metrics.viaAgent).toBe(true);
    expect(metrics.agentVersion).toBe("1.4.2");
    expect(metrics.hostname).toBe("bsd1");
    expect(metrics.swap).toEqual({ total: 2147483648, used: 0 });
    expect(metrics.cpu.usage).toBe(12.5);
  });

  test("Windows CRLF agent output with reboot mark", () => {
    const raw = `${AGENT_METRICS}\r\n\r\n${AGENT_VERSION}\r\n__SM_REBOOT__\r\n`;
    const { metrics } = parseMetrics(raw, null);
    expect(metrics.agentVersion).toBe("1.4.2");
    expect(metrics.rebootRequired).toBe(true);
  });

  test("old agent without the version command: no agentVersion", () => {
    const raw = `${AGENT_METRICS}\nunknown command: version\n`;
    const { metrics } = parseMetrics(raw, null);
    expect(metrics.viaAgent).toBe(true);
    expect(metrics.agentVersion).toBeUndefined();
  });

  test("agent error is thrown with its text", () => {
    expect(() =>
      parseMetrics('{"ok":false,"error":"statfs failed"}\n', null),
    ).toThrow("statfs failed");
  });

  test("FreeBSD without agent → UNSUPPORTED_OS", () => {
    expect(() => parseMetrics("__SM_NO_AGENT__\n", null)).toThrow(
      expect.objectContaining({ code: "UNSUPPORTED_OS" }),
    );
  });

  test.each([
    "'C:\\ProgramData\\smagent\\smagent.exe' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n",
    '"C:\\ProgramData\\smagent\\smagent.exe" не является внутренней или внешней\r\nкомандой, исполняемой программой или пакетным файлом.\r\n',
  ])("Windows without agent → UNSUPPORTED_OS (%#)", (raw) => {
    expect(() => parseMetrics(raw, null)).toThrow(
      expect.objectContaining({ code: "UNSUPPORTED_OS" }),
    );
  });
});
