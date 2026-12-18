/// <reference types="jest" />
/**
 * Parser of src/lib/swap-boot.ts: parseSwapBoot (SWAP_BOOT_COMMAND), plus swappinessLost,
 * swapBootOk, swapBootProblems and swapBootFixCommand on the parsed result.
 *
 * Fixtures:
 * - DEBIAN_SETUP — REAL: SWAP_BOOT_COMMAND in debian:12, with /proc/swaps and
 *   /proc/sys/vm/swappiness paths pointed at hand-made copies (a container can't swapon):
 *   /swapfile, /dev/sdb2 (in fstab), /dev/zram0, "/mnt/my\040swap"; swappiness 10;
 *   vm.swappiness in /usr/lib/sysctl.d/50-default.conf (60), /etc/sysctl.d/99-tune.conf (30),
 *   /etc/sysctl.conf (20).
 * - DEBIAN_PLAIN — REAL: the unmodified command in debian:12 (the WSL host's /dev/sdc swap,
 *   empty fstab).
 * - ALPINE_OPENRC — REAL: the unmodified command in alpine:3 with openrc and a fstab swap line.
 */
import {
  parseSwapBoot,
  SWAP_BOOT_COMMAND,
  swapBootFixCommand,
  swapBootOk,
  swapBootProblems,
  swappinessLost,
} from "@/lib/swap-boot";

const DEBIAN_SETUP = `nofstab=/swapfile
nofstab=/mnt/my swap
swappiness=10
boot=60 /usr/lib/sysctl.d/50-default.conf
boot=30 /etc/sysctl.d/99-tune.conf
boot=20 /etc/sysctl.conf
__SWAPBOOT_OK__
`;

const DEBIAN_PLAIN = `nofstab=/dev/sdc
swappiness=60
__SWAPBOOT_OK__
`;

const ALPINE_OPENRC = `openrc_swap_off=1
swappiness=60
__SWAPBOOT_OK__
`;

describe("SWAP_BOOT_COMMAND", () => {
  test("is POSIX sh without template leftovers", () => {
    expect(SWAP_BOOT_COMMAND).toContain("${e%%=*}");
    expect(SWAP_BOOT_COMMAND).not.toContain("${'$'}");
    expect(SWAP_BOOT_COMMAND).toMatch(/__SWAPBOOT_OK__$/);
  });
});

describe("parseSwapBoot", () => {
  test("real Debian: swap not in fstab, swappiness overridden by the last file", () => {
    const b = parseSwapBoot(DEBIAN_SETUP)!;
    expect(b).toEqual({
      notInFstab: ["/swapfile", "/mnt/my swap"],
      openrcSwapOff: false,
      swappiness: 10,
      bootSwappiness: 20,
      bootFrom: "/etc/sysctl.conf",
    });
    expect(swappinessLost(b)).toBe(true);
    expect(swapBootOk(b)).toBe(false);
    const probs = swapBootProblems(b);
    expect(probs).toHaveLength(3);
    expect(probs[0]).toContain("/swapfile");
    expect(probs[1]).toContain("/mnt/my swap");
    expect(probs[2]).toContain("/etc/sysctl.conf");
    expect(probs[2]).toMatch(/10.*20/);
  });

  test("real Debian, plain: default swappiness, nothing in sysctl files", () => {
    const b = parseSwapBoot(DEBIAN_PLAIN)!;
    expect(b).toEqual({
      notInFstab: ["/dev/sdc"],
      openrcSwapOff: false,
      swappiness: 60,
      bootSwappiness: null,
      bootFrom: "",
    });
    expect(swappinessLost(b)).toBe(false); // 60 is the kernel default
    expect(swapBootProblems(b)).toHaveLength(1);
  });

  test("real Alpine: OpenRC swap service off", () => {
    const b = parseSwapBoot(ALPINE_OPENRC)!;
    expect(b.openrcSwapOff).toBe(true);
    expect(b.notInFstab).toEqual([]);
    expect(swapBootOk(b)).toBe(false);
    expect(swapBootFixCommand(b)).toContain("rc-update add swap boot");
  });

  test("everything fine", () => {
    const b = parseSwapBoot(
      "swappiness=10\nboot=10 /etc/sysctl.d/99-smagent.conf\n__SWAPBOOT_OK__\n",
    )!;
    expect(swapBootOk(b)).toBe(true);
    expect(swapBootProblems(b)).toEqual([]);
  });

  test("CRLF line endings", () => {
    const b = parseSwapBoot(DEBIAN_SETUP.replace(/\n/g, "\r\n"))!;
    expect(b.notInFstab).toEqual(["/swapfile", "/mnt/my swap"]);
    expect(b.swappiness).toBe(10);
    expect(b.bootSwappiness).toBe(20);
    expect(b.bootFrom).toBe("/etc/sysctl.conf");
  });

  test("no marker → null", () => {
    expect(parseSwapBoot("swappiness=60\n")).toBeNull();
    expect(parseSwapBoot("")).toBeNull();
  });

  test("unreadable swappiness (empty value) → null, not lost", () => {
    const b = parseSwapBoot("swappiness=\n__SWAPBOOT_OK__\n")!;
    expect(b.swappiness).toBeNull();
    expect(swappinessLost(b)).toBe(false);
  });

  test("swappiness not saved anywhere", () => {
    const b = parseSwapBoot("swappiness=1\n__SWAPBOOT_OK__\n")!;
    expect(swappinessLost(b)).toBe(true);
    expect(swapBootProblems(b)[0]).toContain("60");
  });
});

describe("swapBootFixCommand", () => {
  test("adds fstab lines, skips unsafe paths, writes swappiness", () => {
    const cmd = swapBootFixCommand(parseSwapBoot(DEBIAN_SETUP)!);
    expect(cmd).toContain("e='/swapfile'");
    expect(cmd).not.toContain("my swap"); // a path with a space can't be quoted safely here
    expect(cmd).toContain("vm.swappiness = 10");
    expect(cmd).toContain("/etc/sysctl.d/99-smagent.conf");
    expect(cmd).not.toContain("rc-update");
    expect(cmd.endsWith("echo __OK__")).toBe(true);
  });
});
