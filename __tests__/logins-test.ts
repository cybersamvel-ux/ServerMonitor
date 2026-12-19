import { tr } from '@/lib/i18n';
import { parseMyAddress } from '@/lib/blocked';
import {
  aggregateLogLines,
  loginsCommand,
  LOGINS_COMMAND,
  parseLogins,
  passwordLoginsText,
  sessionTime,
} from '@/lib/logins';

// REAL: LOGINS_COMMAND as root in debian:12 (no systemd; rsyslog → /var/log/auth.log with ISO
// timestamps). alice logged in with two keys (127.0.0.1) and holds a pts session from ::1,
// bob with a password (127.0.0.1 and ::1); 3 wrong passwords for bob, invalid users
// admin/oracle/test from 127.0.0.1, admin from ::1.
const DEBIAN_FILE = `me=
W alice    pts/1        Dec 18 09:06 (::1)
src=file
A alice ::1 publickey SHA256:QewBl3uohT3cbGjzneC7L7rYP20KahZgQs1cDZDjlcA 2 1797584741 1797584815
A bob 127.0.0.1 password - 1 1797584716 1797584716
A alice 127.0.0.1 publickey SHA256:QewBl3uohT3cbGjzneC7L7rYP20KahZgQs1cDZDjlcA 1 1797584716 1797584716
A bob ::1 password - 1 1797584736 1797584736
A alice 127.0.0.1 publickey SHA256:RlwBdVMf6HpNbkITOeAdmw6IRGJkolr+XWglP44jcnM 1 1797584716 1797584716
T 7 7 2
F 127.0.0.1 6 6 1797584733 1 bob admin oracle test
F ::1 1 1 1797584735 1 admin
K SHA256:QewBl3uohT3cbGjzneC7L7rYP20KahZgQs1cDZDjlcA alice laptop
K SHA256:RlwBdVMf6HpNbkITOeAdmw6IRGJkolr+XWglP44jcnM ci deploy key
P passwordauthentication yes
__LOGINS_OK__
`;

// REAL: debian:12 booted with systemd (journald source).
const DEBIAN_JOURNAL = `me=
src=journal
A alice 127.0.0.1 password - 1 1797584915 1797584915
T 2 2 2
F ::1 1 1 1797584920 0 root2
F 127.0.0.1 1 1 1797584918 1 alice
P passwordauthentication yes
__LOGINS_OK__
`;

// REAL: alpine:3, BusyBox syslogd → /var/log/messages ("Dec 18 09:10:20 host auth.info sshd-session[33]: ...").
const ALPINE = `me=
src=file
A dave 127.0.0.1 password - 1 1797585020 1797585020
T 2 2 1
F 127.0.0.1 2 2 1797585020 1 dave ghost
P PasswordAuthentication yes
__LOGINS_OK__
`;

describe('parseLogins', () => {
  test('debian auth.log: logins sorted, key names joined, attackers, totals', () => {
    const r = parseLogins(DEBIAN_FILE);
    expect(r.me).toBe('');
    expect(r.source).toBe('file');
    expect(r.passwordAuth).toBe(true);
    expect(r.fail2ban).toBe(false);
    expect(r.since).toBe(7 * 86400);
    expect(r.failed24).toBe(7);
    expect(r.failed7).toBe(7);
    expect(r.attackerCount).toBe(2);

    expect(r.logins.map((l) => `${l.user}@${l.ip}`)).toEqual([
      'alice@::1',
      'bob@::1',
      'bob@127.0.0.1',
      'alice@127.0.0.1',
      'alice@127.0.0.1',
    ]);
    expect(r.logins[0]).toEqual({
      user: 'alice',
      ip: '::1',
      method: 'publickey',
      fingerprint: 'SHA256:QewBl3uohT3cbGjzneC7L7rYP20KahZgQs1cDZDjlcA',
      keyName: 'alice laptop',
      count: 2,
      first: 1797584741000,
      last: 1797584815000,
    });
    expect(r.logins[1].method).toBe('password');
    expect(r.logins[1].fingerprint).toBeUndefined();
    expect(r.logins[1].keyName).toBeUndefined();
    expect(r.logins[4].keyName).toBe('ci deploy key');

    expect(r.attackers).toEqual([
      {
        ip: '127.0.0.1',
        attempts: 6,
        attempts24: 6,
        last: 1797584733000,
        loggedIn: true,
        users: ['bob', 'admin', 'oracle', 'test'],
      },
      { ip: '::1', attempts: 1, attempts24: 1, last: 1797584735000, loggedIn: true, users: ['admin'] },
    ]);
  });

  test('who session: user, tty, from (IPv6)', () => {
    const [s] = parseLogins(DEBIAN_FILE).sessions;
    expect(s).toMatchObject({ user: 'alice', tty: 'pts/1', from: '::1' });
  });

  // Was a bug (fixed): with LC_ALL=C GNU `who` prints "Dec 18 09:06" (3 date/time fields), the parser keeps
  // only p[3] p[4] → since = "Dec 18", the time is lost (comment expects ISO "2026-12-17 10:00").
  test('who session: since keeps the time (LC_ALL=C "Mon DD HH:MM" format)', () => {
    const [s] = parseLogins(DEBIAN_FILE).sessions;
    expect(s.since).toBe('Dec 18 09:06');
  });

  test('who with ISO date (non-C locale format) and header line skipped', () => {
    const out = `W NAME     LINE         TIME             COMMENT
W USER TTY
W root     pts/0        2026-12-17 10:00 (203.0.113.7)
W deploy   tty1         2026-12-17 09:00
__LOGINS_OK__`;
    const r = parseLogins(out);
    expect(r.sessions).toContainEqual({ user: 'root', tty: 'pts/0', since: '2026-12-17 10:00', from: '203.0.113.7' });
    expect(r.sessions).toContainEqual({ user: 'deploy', tty: 'tty1', since: '2026-12-17 09:00', from: '' });
  });

  test('debian journal: attacker that never logged in', () => {
    const r = parseLogins(DEBIAN_JOURNAL);
    expect(r.source).toBe('journal');
    expect(r.logins).toEqual([
      expect.objectContaining({ user: 'alice', ip: '127.0.0.1', method: 'password', count: 1 }),
    ]);
    const root2 = r.attackers.find((a) => a.ip === '::1')!;
    expect(root2).toMatchObject({ loggedIn: false, users: ['root2'], attempts: 1 });
    expect(r.attackerCount).toBe(2);
  });

  test('alpine: "P PasswordAuthentication yes" in any case', () => {
    const r = parseLogins(ALPINE);
    expect(r.passwordAuth).toBe(true);
    expect(r.attackers[0].users).toEqual(['dave', 'ghost']);
  });

  test('me, fail2ban, password auth off, src=none', () => {
    const r = parseLogins('me=198.51.100.4\nsrc=none\nP passwordauthentication no\nf2b=1\n__LOGINS_OK__');
    expect(r).toMatchObject({ me: '198.51.100.4', source: 'none', passwordAuth: false, fail2ban: true });
    expect(r.logins).toEqual([]);
  });

  test('CRLF line endings', () => {
    const r = parseLogins(DEBIAN_FILE.replace(/\n/g, '\r\n'));
    expect(r.logins).toHaveLength(5);
    expect(r.logins[0].keyName).toBe('alice laptop');
    expect(r.attackers[0].users).toEqual(['bob', 'admin', 'oracle', 'test']);
    expect(r.passwordAuth).toBe(true);
    expect(r.sessions[0].from).toBe('::1');
  });

  test('empty output / no marker throws', () => {
    const msg = tr('Сервер не вернул журнал входов', 'The server returned no login log');
    expect(() => parseLogins('')).toThrow(msg);
    expect(() => parseLogins(DEBIAN_FILE.replace('__LOGINS_OK__', ''))).toThrow(msg);
  });

  test('Windows event lines (L …) are aggregated on the phone', () => {
    // Hand-written: OpenSSH/Operational messages ("sshd: Accepted …") as WIN_LOGINS prints them.
    const now = Math.floor(Date.now() / 1000);
    const out = [
      'me=192.168.1.10',
      'src=eventlog',
      `L ${now - 100} sshd: Accepted publickey for admin from 192.168.1.10 port 50000 ssh2: ED25519 SHA256:winKEY1`,
      `L ${now - 50} sshd: Accepted password for admin from 192.168.1.10 port 50001 ssh2`,
      `L ${now - 200} sshd: Failed password for invalid user test from 203.0.113.9 port 4000 ssh2`,
      `L ${now - 200000} sshd: Failed password for administrator from 203.0.113.9 port 4001 ssh2`,
      'K SHA256:winKEY1 admin@laptop',
      'P passwordauthentication yes',
      '__LOGINS_OK__',
    ].join('\r\n');
    const r = parseLogins(out);
    expect(r.source).toBe('journal');
    expect(r.me).toBe('192.168.1.10');
    expect(r.logins.map((l) => l.method)).toEqual(['password', 'publickey']);
    expect(r.logins[1]).toMatchObject({ fingerprint: 'SHA256:winKEY1', keyName: 'admin@laptop' });
    expect(r.attackers).toEqual([
      {
        ip: '203.0.113.9',
        attempts: 2,
        attempts24: 1,
        last: (now - 200) * 1000,
        loggedIn: false,
        users: ['test', 'administrator'],
      },
    ]);
    expect(r).toMatchObject({ failed7: 2, failed24: 1, attackerCount: 1 });
  });
});

describe('aggregateLogLines (same rules as the awk)', () => {
  const now = 1797585000;
  // REAL journald lines (debian:12 + systemd), with the "-o short-unix" fractional seconds.
  const journal = [
    '1797584915.642190 5b18efce9da0 sshd[381]: Accepted password for alice from 127.0.0.1 port 37576 ssh2',
    '1797584918.465868 5b18efce9da0 sshd[399]: Failed password for alice from 127.0.0.1 port 37590 ssh2',
    '1797584918.525793 5b18efce9da0 sshd[399]: Connection closed by authenticating user alice 127.0.0.1 port 37590 [preauth]',
    '1797584918.648299 5b18efce9da0 sshd[403]: Invalid user root2 from ::1 port 53194',
    '1797584920.948396 5b18efce9da0 sshd[403]: Failed password for invalid user root2 from ::1 port 53194 ssh2',
  ];

  test('reproduces the awk output for the real journal (same as DEBIAN_JOURNAL)', () => {
    const out = aggregateLogLines(journal, now);
    expect(out).toContain('A alice 127.0.0.1 password - 1 1797584915 1797584915');
    expect(out).toContain('F 127.0.0.1 1 1 1797584918 1 alice');
    expect(out).toContain('F ::1 1 1 1797584920 0 root2');
    expect(out[out.length - 1]).toBe('T 2 2 2');
  });

  test('publickey failures are not counted; old attempts not in 24h; users capped at 6', () => {
    const lines = [
      `${now - 10} h sshd[1]: Failed publickey for root from 10.0.0.1 port 1 ssh2: RSA SHA256:x`,
      ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(
        (u, i) => `${now - 90000 - i} h sshd[1]: Invalid user ${u} from 2001:db8::5 port ${i}`,
      ),
      `${now - 5} h sshd[1]: Invalid user  from 2001:db8::5 port 9`,
    ];
    const out = aggregateLogLines(lines, now);
    const f = out.find((l) => l.startsWith('F 2001:db8::5 '))!;
    // 8 attempts, 1 in the last 24h; "Invalid user  from" (empty name) counts as "?".
    expect(f).toBe('F 2001:db8::5 8 1 1797584995 0 a b c d e f');
    expect(out.some((l) => l.startsWith('F 10.0.0.1'))).toBe(false);
    expect(out[out.length - 1]).toBe('T 1 8 1');
  });

  test('empty input', () => {
    expect(aggregateLogLines([], now)).toEqual(['T 0 0 0']);
  });
});

describe('parseMyAddress', () => {
  test('IPv4, IPv4-mapped IPv6, IPv6, empty', () => {
    expect(parseMyAddress('me=203.0.113.7\n')).toBe('203.0.113.7');
    expect(parseMyAddress('me=::ffff:10.0.0.5\r\n')).toBe('10.0.0.5');
    expect(parseMyAddress('me=2001:db8::1')).toBe('2001:db8::1');
    expect(parseMyAddress('me=\n')).toBe('');
    expect(parseMyAddress('')).toBe('');
  });
});

describe('loginsCommand', () => {
  test('unix by default, PowerShell on Windows', () => {
    expect(loginsCommand()).toBe(LOGINS_COMMAND);
    expect(loginsCommand({ family: 'windows' } as never)).not.toBe(LOGINS_COMMAND);
  });
});

describe('sessionTime', () => {
  const now = Date.UTC(2027, 0, 2, 12);
  test("both formats, in the server's zone; no year means the latest such day", () => {
    expect(sessionTime('2027-01-01 10:00', '+0300', now)).toBe(Date.UTC(2027, 0, 1, 7));
    expect(sessionTime('Dec 18 09:06', '+0000', now)).toBe(Date.UTC(2026, 11, 18, 9, 6));
    expect(sessionTime('Jan 2 11:00', '+0000', now)).toBe(Date.UTC(2027, 0, 2, 11));
    expect(sessionTime('сегодня', '+0000', now)).toBeUndefined();
  });
});

describe('passwordLoginsText', () => {
  const { logins } = parseLogins(DEBIAN_FILE); // bob came twice with a password, root never did
  const now = 1797584736000 + 3600_000;
  test('counts password logins, for root alone when asked', () => {
    expect(passwordLoginsText(logins, false, now)).toMatch(/\b2\b/);
    expect(passwordLoginsText(logins, true, now)).toBe('');
    expect(passwordLoginsText([], false, now)).toBe('');
  });
});
