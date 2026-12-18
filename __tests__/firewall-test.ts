/// <reference types="jest" />
import {
  describeTo,
  exposure,
  groupRules,
  isAny,
  isOutgoing,
  otherExposure,
  parseOtherFirewall,
  parseTo,
  ruleAction,
  uniquePorts,
  type Firewall,
  type FwRule,
  type Port,
} from "@/lib/firewall";

// REAL: OTHER_FW_COMMAND in rockylinux:9 with firewalld running (dbus + firewalld --nofork),
// after --add-port=8000-8100/udp --add-port=3000/tcp --add-service=http. Services of the default
// public zone: cockpit (9090/tcp), dhcpv6-client (546/udp), http, ssh.
const FIREWALLD = `fw=firewalld
zone=public
open=3000/tcp 8000-8100/udp
open= 9090/tcp
open= 546/udp
open= 80/tcp
open= 22/tcp
__FW_OK__
`;

// REAL: debian:12 (iptables-nft) after `iptables -A INPUT -j DROP`: nft lists "counter ... drop".
const NFT = `fw=nftables
__FW_OK__
`;

// REAL: debian:12 with no rules of its own (fail2ban chains only) — nothing reported.
const NONE = `__FW_OK__
`;

// Hand-written: legacy iptables without nft; firewalld whose firewall-cmd is missing (no zone/open).
const IPTABLES = "fw=iptables\n__FW_OK__\n";
const FIREWALLD_NO_CMD = "fw=firewalld\n__FW_OK__\n";

const port = (p: Partial<Port>): Port => ({
  proto: "tcp",
  address: "0.0.0.0",
  port: 22,
  process: "sshd",
  pid: 1,
  ...p,
});

let n = 0;
const rule = (
  to: string,
  action: string,
  from = "Anywhere",
  v6 = false,
): FwRule => ({
  num: ++n,
  to,
  action,
  from,
  v6,
});
const ufw = (rules: FwRule[], defaultIncoming = "deny"): Firewall => ({
  backend: "ufw",
  active: true,
  defaultIncoming,
  defaultOutgoing: "allow",
  rules,
});

describe("parseOtherFirewall", () => {
  test("firewalld with ports and services", () => {
    const fw = parseOtherFirewall(FIREWALLD);
    expect(fw).toEqual({
      kind: "firewalld",
      zone: "public",
      open: "3000/tcp 8000-8100/udp 9090/tcp 546/udp 80/tcp 22/tcp",
    });
  });
  test("nftables / iptables", () => {
    expect(parseOtherFirewall(NFT)).toEqual({
      kind: "nftables",
      open: "",
      zone: undefined,
    });
    expect(parseOtherFirewall(IPTABLES)?.kind).toBe("iptables");
  });
  test("firewalld without firewall-cmd", () => {
    expect(parseOtherFirewall(FIREWALLD_NO_CMD)).toEqual({
      kind: "firewalld",
      open: "",
      zone: undefined,
    });
  });
  test("nothing / empty / unknown kind", () => {
    expect(parseOtherFirewall(NONE)).toBeNull();
    expect(parseOtherFirewall("")).toBeNull();
    expect(parseOtherFirewall("fw=pf\n__FW_OK__\n")).toBeNull();
  });
  test("CRLF", () => {
    expect(parseOtherFirewall(FIREWALLD.replace(/\n/g, "\r\n"))).toEqual(
      parseOtherFirewall(FIREWALLD),
    );
  });
});

describe("otherExposure (firewalld)", () => {
  const fw = parseOtherFirewall(FIREWALLD)!;
  test("ports and services from the real zone", () => {
    expect(otherExposure(port({ port: 22 }), fw)).toBe("allowed");
    expect(
      otherExposure(port({ port: 80, proto: "tcp6", address: "::" }), fw),
    ).toBe("allowed");
    expect(otherExposure(port({ port: 8050, proto: "udp" }), fw)).toBe(
      "allowed",
    );
    expect(otherExposure(port({ port: 8050, proto: "tcp" }), fw)).toBe(
      "blocked",
    );
    expect(otherExposure(port({ port: 5432 }), fw)).toBe("blocked");
  });
  test("local, docker, nftables", () => {
    expect(otherExposure(port({ address: "127.0.0.1", port: 5432 }), fw)).toBe(
      "local",
    );
    expect(
      otherExposure(port({ port: 8080, process: "docker-proxy" }), fw),
    ).toBe("docker");
    expect(otherExposure(port({}), parseOtherFirewall(NFT)!)).toBe("filtered");
  });
  test("firewalld with nothing open", () => {
    expect(otherExposure(port({}), { kind: "firewalld", open: "" })).toBe(
      "blocked",
    );
  });
});

describe("parseTo / describeTo", () => {
  test("ufw targets", () => {
    expect(parseTo("22/tcp")).toEqual({ ranges: [[22, 22]], proto: "tcp" });
    expect(parseTo("6000:6010/UDP")).toEqual({
      ranges: [[6000, 6010]],
      proto: "udp",
    });
    expect(parseTo("80,443/tcp")).toEqual({
      ranges: [
        [80, 80],
        [443, 443],
      ],
      proto: "tcp",
    });
    expect(parseTo(" 22 ")).toEqual({ ranges: [[22, 22]], proto: undefined });
    expect(parseTo("OpenSSH")).toBeNull();
    expect(parseTo("Anywhere")).toBeNull();
    expect(parseTo("Nginx Full")).toBeNull();
  });
  test("labels", () => {
    expect(describeTo("22/tcp")).toEqual({ port: "22/tcp", service: "SSH" });
    expect(describeTo("6000:6010/udp")).toEqual({
      port: "6000–6010/udp",
      service: undefined,
    });
    expect(describeTo("80,443/tcp")).toEqual({
      port: "80, 443/tcp",
      service: undefined,
    });
    expect(describeTo("Nginx Full")).toEqual({
      port: "Nginx Full",
      service: undefined,
    });
  });
});

describe("rules", () => {
  test("actions and direction", () => {
    expect(ruleAction(rule("22", "ALLOW IN"))).toBe("allow");
    expect(ruleAction(rule("22", "LIMIT IN"))).toBe("limit");
    expect(ruleAction(rule("22", "REJECT IN"))).toBe("reject");
    expect(ruleAction(rule("22", "DENY"))).toBe("deny");
    expect(isOutgoing(rule("53", "ALLOW OUT"))).toBe(true);
    expect(isOutgoing(rule("22", "ALLOW IN"))).toBe(false);
    expect(isAny("Anywhere (v6)")).toBe(true);
    expect(isAny("10.0.0.0/8")).toBe(false);
  });
  test("groupRules merges the IPv4 and IPv6 copies", () => {
    const g = groupRules([
      { num: 1, to: "22/tcp", action: "ALLOW IN", from: "Anywhere", v6: false },
      { num: 2, to: "80", action: "ALLOW IN", from: "10.0.0.0/8", v6: false },
      {
        num: 3,
        to: "22/tcp",
        action: "ALLOW IN",
        from: "Anywhere (v6)",
        v6: true,
      },
    ]);
    expect(g).toHaveLength(2);
    expect(g[0]).toMatchObject({
      to: "22/tcp",
      from: "Anywhere",
      nums: [1, 3],
      v4: true,
      v6: true,
    });
    expect(g[1]).toMatchObject({
      from: "10.0.0.0/8",
      nums: [2],
      v4: true,
      v6: false,
    });
  });
});

describe("exposure (ufw)", () => {
  test("no firewall / inactive → open; localhost and docker first", () => {
    expect(exposure(port({}), null).kind).toBe("open");
    expect(exposure(port({}), { ...ufw([]), active: false }).kind).toBe("open");
    expect(exposure(port({ address: "::1" }), ufw([])).kind).toBe("local");
    expect(exposure(port({ process: "docker-proxy" }), ufw([])).kind).toBe(
      "docker",
    );
  });
  test("allow from anywhere", () => {
    const r = exposure(
      port({ proto: "tcp6", address: "::" }),
      ufw([rule("22/tcp", "ALLOW IN")]),
    );
    expect(r.kind).toBe("allowed");
    expect(r.rule?.to).toBe("22/tcp");
  });
  test("default deny, no rule → blocked; default allow → open", () => {
    expect(
      exposure(port({ port: 5432 }), ufw([rule("22/tcp", "ALLOW IN")])).kind,
    ).toBe("blocked");
    expect(
      exposure(port({ port: 5432 }), ufw([], "allow (incoming)")).kind,
    ).toBe("open");
  });
  test("allowed only from some addresses", () => {
    const fw = ufw([rule("5432", "ALLOW IN", "10.0.0.0/8")]);
    expect(exposure(port({ port: 5432 }), fw)).toMatchObject({
      kind: "restricted",
    });
  });
  test("allow some, then deny anywhere → restricted", () => {
    const fw = ufw(
      [rule("3306", "ALLOW IN", "192.168.1.5"), rule("3306", "DENY IN")],
      "allow",
    );
    expect(exposure(port({ port: 3306 }), fw).kind).toBe("restricted");
  });
  test("deny anywhere first wins over a later allow", () => {
    const fw = ufw(
      [rule("3306", "DENY IN"), rule("3306", "ALLOW IN", "192.168.1.5")],
      "allow",
    );
    expect(exposure(port({ port: 3306 }), fw).kind).toBe("blocked");
  });
  test("protocol, range and outgoing rules", () => {
    const fw = ufw([
      rule("6000:6010/udp", "ALLOW IN"),
      rule("6005/tcp", "ALLOW OUT"),
    ]);
    expect(exposure(port({ port: 6005, proto: "udp" }), fw).kind).toBe(
      "allowed",
    );
    expect(exposure(port({ port: 6005, proto: "tcp" }), fw).kind).toBe(
      "blocked",
    );
  });
  // REAL (debian:12, ufw status numbered): "[ 1] OpenSSH  ALLOW IN  Anywhere", "[ 2] 80/tcp on eth0  ALLOW IN  Anywhere".
  // Was a bug (fixed): `ufw allow OpenSSH` (app profile; the agent passes the name through as `to`) is never
  // matched, so with default deny port 22 shows as "blocked" while the user is connected over it.
  test("app profile rule OpenSSH allows port 22", () => {
    expect(
      exposure(port({ port: 22 }), ufw([rule("OpenSSH", "ALLOW IN")])).kind,
    ).toBe("allowed");
  });
  // Was a bug (fixed): an interface rule ("ufw allow in on eth0 to any port 80" → To "80/tcp on eth0") fails
  // parseTo, so the port reads as "blocked" instead of allowed.
  test('interface rule "80/tcp on eth0" is matched', () => {
    expect(
      exposure(port({ port: 80 }), ufw([rule("80/tcp on eth0", "ALLOW IN")]))
        .kind,
    ).toBe("allowed");
  });
});

test("uniquePorts merges v4/v6 listeners and sorts", () => {
  const out = uniquePorts([
    port({ port: 80, address: "127.0.0.1", process: "nginx" }),
    port({ port: 80, proto: "tcp6", address: "::", process: "" }),
    port({ port: 80, address: "0.0.0.0", process: "nginx" }),
    port({ port: 22, address: "0.0.0.0", process: "sshd" }),
    port({ port: 22, proto: "tcp6", address: "::", process: "sshd" }),
    port({
      port: 53,
      proto: "udp",
      address: "127.0.0.53",
      process: "systemd-resolve",
    }),
  ]);
  expect(
    out.map((p) => `${p.proto}/${p.port}/${p.address}/${p.process}`),
  ).toEqual([
    "tcp/22/0.0.0.0/sshd",
    "udp/53/127.0.0.53/systemd-resolve",
    "tcp/80/127.0.0.1/nginx",
    "tcp/80/0.0.0.0/nginx", // :: had no process name; the named public listener wins
  ]);
});
