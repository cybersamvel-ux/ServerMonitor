/// <reference types="jest" />
import {
  blobOf,
  fingerprintOf,
  keysFileLabel,
  parseAuthorizedKeys,
  parseKeyLine,
  parseRead,
  READ_COMMAND,
  readKeysCommand,
  revokeKeyCommand,
  revokeKeyCommandFor,
  TYPE_LABEL,
} from "@/lib/authorized-keys";
import type { ServerPlatform } from "@/lib/platform";

const ED =
  "AAAAC3NzaC1lZDI1NTE5AAAAIG/hpoFARRGWq9CRwf0cBCHfAiHX45DXn0+9YZyb2CyC";
const RSA =
  "AAAAB3NzaC1yc2EAAAADAQABAAABAQCyF03mskIN0ypky7gntH0S2TuNftdCz+duVvkk4En/bVyT7kkPUfYVBT5Dvvf3B4tAA7POFjK1YdAU/5VA+1ZP1saSFcP6UrahwtgJbGb3dtLbydJhpvAh1GoP/0ebXkCMWvBRmejwf6iXgfTsJj469SFwR9f0Ez/Ev8rLef8tq+z/U7MgpMjEuGOyoYQcf4ayEL/SyqmTtr0vaszxhQNyEelv+eEfJVtvABMJB7aSc4+7mFq54lmZ0ctTBd0bKbkaldSyo2a+Tm7IO8wyDxzJuKFtf0I5akyEMd9lDRcCIA93suH0vlrrySA8pW8rCoiMIk/YhX/XZejN48oWtajt";
const ECDSA =
  "AAAAE2VjZHNhLXNoYTItbmlzdHAzODQAAAAIbmlzdHAzODQAAABhBMmS2YP9bzeRgdFy07D2WGHgw0WINeQXp7N3HqLVVK6HWwYHpQqinNXZDJ/tZO82icDJeYybl5ZtrllwSnscLCIm+MoheAOm9cNr23ucdXtFO1JGeTuvrwuHRXbIW32iAQ==";

// REAL: READ_COMMAND as root in debian:12; keys made with ssh-keygen (ed25519, rsa 2048 with
// options, ecdsa 384 with an empty comment — ssh-keygen leaves a trailing space), a comment line,
// an empty line and a duplicate of the first key.
const DEBIAN = `__USER__ root
# keys for root
ssh-ed25519 ${ED} alice@laptop

from="10.0.0.0/8",no-pty ssh-rsa ${RSA} bob work key
ecdsa-sha2-nistp384 ${ECDSA}
ssh-ed25519 ${ED} alice@laptop
`;

// REAL: `ssh-keygen -lf` of the same keys.
const FP_ED = "SHA256:YK7/i8ysh6/uxFVgv/eRcrhU7Yi0O3oZzCbOzn2PP/M";
const FP_RSA = "SHA256:WssYtrXQM18WFFurGcI4M57rM/UADgspY21O0nkTgYk";
const FP_ECDSA = "SHA256:YhzgOFKoJco5aEJv09/p3Pablcq6wX+2MlNDxC7v8TU";

// Hand-written: Windows winRead() output (PowerShell, CRLF), administrators_authorized_keys.
const WINDOWS =
  "__USER__ Administrator\r\n" +
  "__FILE__ C:\\ProgramData\\ssh\\administrators_authorized_keys\r\n" +
  `ssh-ed25519 ${ED} alice@laptop\r\n`;

describe("parseRead", () => {
  test("debian: user, unique keys with options and fingerprints", () => {
    const r = parseRead(DEBIAN);
    expect(r.user).toBe("root");
    expect(r.file).toBeUndefined();
    expect(r.keys).toHaveLength(3);
    const [ed, rsa, ec] = r.keys;
    expect(ed).toEqual({
      line: `ssh-ed25519 ${ED} alice@laptop`,
      options: undefined,
      type: "ssh-ed25519",
      blob: ED,
      comment: "alice@laptop",
      fingerprint: FP_ED,
    });
    expect(rsa.options).toBe('from="10.0.0.0/8",no-pty');
    expect(rsa.type).toBe("ssh-rsa");
    expect(rsa.comment).toBe("bob work key");
    expect(rsa.fingerprint).toBe(FP_RSA);
    expect(ec.type).toBe("ecdsa-sha2-nistp384");
    expect(ec.blob).toBe(ECDSA);
    expect(ec.comment).toBe("");
    expect(ec.fingerprint).toBe(FP_ECDSA);
  });

  test("windows: __FILE__ and CRLF", () => {
    const r = parseRead(WINDOWS);
    expect(r.user).toBe("Administrator");
    expect(r.file).toBe("C:\\ProgramData\\ssh\\administrators_authorized_keys");
    expect(r.keys).toHaveLength(1);
    expect(r.keys[0].comment).toBe("alice@laptop");
    expect(r.keys[0].fingerprint).toBe(FP_ED);
  });

  test("CRLF unix output parses the same", () => {
    expect(parseRead(DEBIAN.replace(/\n/g, "\r\n"))).toEqual(parseRead(DEBIAN));
  });

  test("no file: only the user line", () => {
    expect(parseRead("__USER__ deploy\n")).toEqual({
      user: "deploy",
      file: undefined,
      keys: [],
    });
  });

  test("empty output", () => {
    expect(parseRead("")).toEqual({ user: "", file: undefined, keys: [] });
  });
});

describe("parseKeyLine", () => {
  test("comments, blanks and junk are not keys", () => {
    expect(parseKeyLine("")).toBeNull();
    expect(parseKeyLine("   ")).toBeNull();
    expect(parseKeyLine(`# ssh-ed25519 ${ED}`)).toBeNull();
    expect(parseKeyLine("hello world")).toBeNull();
    expect(parseKeyLine(`ssh-foo ${ED}`)).toBeNull();
  });

  test("quoted option with spaces and a security key type", () => {
    const k = parseKeyLine(
      `command="/usr/local/bin/backup --only rsync",no-agent-forwarding sk-ssh-ed25519@openssh.com ${ED} yubi key`,
    );
    expect(k?.options).toBe(
      'command="/usr/local/bin/backup --only rsync",no-agent-forwarding',
    );
    expect(k?.type).toBe("sk-ssh-ed25519@openssh.com");
    expect(TYPE_LABEL[k!.type]).toBeDefined();
    expect(k?.comment).toBe("yubi key");
  });

  test("key without comment, tab separated", () => {
    const k = parseKeyLine(`ssh-ed25519\t${ED}`);
    expect(k?.blob).toBe(ED);
    expect(k?.comment).toBe("");
  });

  test("blobOf", () => {
    expect(blobOf(`ssh-rsa ${RSA} x`)).toBe(RSA);
    expect(blobOf("not a key")).toBeNull();
  });
});

test("parseAuthorizedKeys dedupes by key body, keeps the first", () => {
  const keys = parseAuthorizedKeys(
    `ssh-ed25519 ${ED} first\nno-pty ssh-ed25519 ${ED} second\n`,
  );
  expect(keys).toHaveLength(1);
  expect(keys[0].comment).toBe("first");
});

test("fingerprintOf matches ssh-keygen -l", () => {
  expect(fingerprintOf(ED)).toBe(FP_ED);
  expect(fingerprintOf(RSA)).toBe(FP_RSA);
  expect(fingerprintOf(ECDSA)).toBe(FP_ECDSA);
});

describe("commands by platform", () => {
  const win = { family: "windows" } as ServerPlatform;
  test("unix read is the shell command, windows is PowerShell", () => {
    expect(readKeysCommand()).toBe(READ_COMMAND);
    expect(readKeysCommand(win)).toMatch(/^powershell .*-EncodedCommand /);
  });
  test("revoke refuses a blob that is not base64", () => {
    expect(() => revokeKeyCommand("AAAA'; rm -rf /")).toThrow();
    expect(() => revokeKeyCommandFor(win, "AA AA")).toThrow();
    expect(revokeKeyCommand(ED)).toContain(` ${ED}`);
  });
  test("keysFileLabel", () => {
    expect(keysFileLabel()).toBe("~/.ssh/authorized_keys");
    expect(keysFileLabel(win)).toBe("%USERPROFILE%\\.ssh\\authorized_keys");
    expect(keysFileLabel(win, "C:\\x")).toBe("C:\\x");
  });
});
