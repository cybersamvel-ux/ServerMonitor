/// <reference types="jest" />
/// <reference types="node" />
import * as fs from 'fs';
import * as path from 'path';

import {
  enableLogsCommand,
  journalCommand,
  mergeEntries,
  parsePage,
  LOG_STATUS_COMMAND,
  parseJournal,
  parseLogStatus,
} from '@/lib/journal';

// REAL: `journalctl --no-pager -o json -n 12 --output-fields=PRIORITY,SYSLOG_IDENTIFIER,_SYSTEMD_UNIT,_COMM,MESSAGE`
// in debian:12 booted with systemd 252: 3 kernel lines, logger at err/warning/debug/authpriv/auth, an ANSI-red
// message and a non-UTF-8 one (both come as byte arrays), "café", and a three-line message.
const JOURNAL = fs.readFileSync(
  path.join(__dirname, 'fixtures', 'journal', 'debian12-systemd252.jsonl'),
  'utf8',
);

describe('journalCommand', () => {
  test('systemd: journalctl JSON with a plain-file fallback', () => {
    const c = journalCommand({ lines: 50, source: 'auth', since: '-1h' });
    expect(c).toContain(
      "journalctl '--no-pager' '-a' '-r' '-o' 'json' '-n' '50' '--since' '-1h' 'SYSLOG_FACILITY=4' 'SYSLOG_FACILITY=10'",
    );
    expect(c).toContain('--output-fields=PRIORITY,SYSLOG_IDENTIFIER,_SYSTEMD_UNIT,_COMM,MESSAGE');
    expect(c).toContain('echo __PLAIN__');
  });

  test('non-systemd platform: plain files only', () => {
    const c = journalCommand({ lines: 20, source: 'all' }, {
      family: 'linux',
      init: 'openrc',
    } as never);
    expect(c.startsWith('echo __PLAIN__\n')).toBe(true);
    expect(c).not.toContain('journalctl');
    expect(c).toContain('/var/log/messages /var/log/syslog');
  });

  test('unit source refuses unsafe unit names', () => {
    const c = journalCommand({ lines: 20, source: 'unit', unit: 'x; rm -rf /' }, {
      family: 'linux',
      init: 'sysv',
    } as never);
    expect(c).not.toContain('rm -rf');
  });

  test('windows: event-log JSON after a __WIN__ marker', () => {
    expect(journalCommand({ lines: 20, source: 'all' }, { family: 'windows' } as never)).toMatch(
      /^powershell /,
    );
  });
});

describe('parseJournal — journald JSON', () => {
  const e = parseJournal(JOURNAL);

  test('every line becomes an entry with priority, source and µs→ms time', () => {
    expect(e).toHaveLength(12);
    expect(e[0]).toMatchObject({
      id: 0,
      level: 'info',
      source: 'kernel',
      message: 'veth35d8eec (unregistering): left allmulticast mode',
      ts: 1797585437058.767,
    });
    expect(e.slice(3, 7).map((x) => [x.source, x.level, x.message])).toEqual([
      ['myapp', 'error', 'disk full on /data'],
      ['myapp', 'warn', 'slow request 2300 ms'],
      ['my-svc', 'debug', 'debug detail'],
      ['sshd', 'info', 'Accepted password for alice from 203.0.113.7 port 51234 ssh2'],
    ]);
    expect(e[3].raw).toBe(`${new Date(1797585446215.008).toISOString()} myapp: disk full on /data`);
  });

  test('byte-array messages: ANSI stripped, invalid UTF-8 kept as Latin-1', () => {
    expect(e[8]).toMatchObject({ source: 'colorapp', level: 'error', message: 'red error text' });
    expect(e[9].message).toBe('café ok');
    expect(e[10].message).toBe('bad \u00ff\u00fe bytes');
  });

  test('multi-line message: first line is the message, the rest folds into more', () => {
    expect(e[11].message).toBe('first line');
    expect(e[11].more).toEqual(['second line', '  at frame 3']);
    expect(e[11].level).toBe('info');
  });

  test('CRLF lines parse the same', () => {
    const crlf = parseJournal(JOURNAL.replace(/\n/g, '\r\n'));
    expect(crlf.map((x) => [x.message, x.level, x.source])).toEqual(
      e.map((x) => [x.message, x.level, x.source]),
    );
  });

  test('source falls back to the unit (no .service), then _COMM; missing PRIORITY → no level', () => {
    const [a, b, c] = parseJournal(
      [
        '{"_SYSTEMD_UNIT":"nginx.service","MESSAGE":"started","__REALTIME_TIMESTAMP":"1797585446215008"}',
        '{"_COMM":"cron","MESSAGE":"tick","PRIORITY":"6"}',
        '{"MESSAGE":null}',
      ].join('\n'),
    );
    expect(a).toMatchObject({ source: 'nginx', level: undefined });
    expect(b).toMatchObject({ source: 'cron', ts: undefined });
    expect(c).toMatchObject({ message: '', source: undefined });
  });

  test('garbage, journalctl errors and empty output give no entries', () => {
    expect(parseJournal('')).toEqual([]);
    expect(parseJournal('-- No entries --\n{"MESSAGE": broken\n')).toEqual([]);
  });
});

describe('parseJournal — plain log files', () => {
  test('REAL: debian:12 + rsyslog, auth source (/var/log/auth.log, ISO timestamps, IPv6 address)', () => {
    const out = `__PLAIN__
2026-12-18T09:18:02.387646+00:00 6155ec841e69 sshd: Failed password for invalid user admin from 2001:db8::7 port 4022 ssh2
2026-12-18T09:18:02.388458+00:00 6155ec841e69 sudo: alice : TTY=pts/0 ; PWD=/root ; USER=root ; COMMAND=/usr/bin/id
`;
    const e = parseJournal(out);
    expect(e).toHaveLength(2);
    expect(e[0].ts).toBe(Date.parse('2026-12-18T09:18:02.387646+00:00'));
    expect(e[0].message).toBe(
      '6155ec841e69 sshd: Failed password for invalid user admin from 2001:db8::7 port 4022 ssh2',
    );
    expect(e[1].message).toMatch(/sudo: alice : TTY=pts\/0/);
  });

  // REAL: alpine:3 with BusyBox syslogd → /var/log/messages.
  const ALPINE = `__PLAIN__
Dec 18 09:17:36 a2d702c48ea8 syslog.info syslogd started: BusyBox v1.38.0
Dec 18 09:17:36 a2d702c48ea8 user.err myapp: disk full
Dec 18 09:17:36 a2d702c48ea8 user.notice web: GET /x 200
`;

  test('REAL: alpine BusyBox syslogd lines, CRLF too', () => {
    for (const out of [ALPINE, ALPINE.replace(/\n/g, '\r\n')]) {
      const e = parseJournal(out);
      expect(e.map((x) => x.message)).toEqual([
        'Dec 18 09:17:36 a2d702c48ea8 syslog.info syslogd started: BusyBox v1.38.0',
        'Dec 18 09:17:36 a2d702c48ea8 user.err myapp: disk full',
        'Dec 18 09:17:36 a2d702c48ea8 user.notice web: GET /x 200',
      ]);
      expect(e[0].ts).toBeUndefined();
    }
  });

  // Was a bug (fixed): BusyBox "facility.level" ("user.err", "daemon.warn") is not read as a level: LEVEL_WORD wants a
  // space/bracket before the word, here it is a dot. Alpine's /var/log/messages loses every severity.
  test('alpine "user.err" line is an error', () => {
    expect(parseJournal(ALPINE)[1].level).toBe('error');
  });

  test('REAL: no log at all (alpine without syslogd) → just the marker, no entries', () => {
    // logread fails on stderr; `logread | tail` exits 0, so the "no log found" echo never runs.
    expect(parseJournal('__PLAIN__\n')).toEqual([]);
  });

  test('"no log found" message becomes a single entry', () => {
    const e = parseJournal('__PLAIN__\nЖурнал не найден на сервере\n');
    expect(e.map((x) => x.message)).toEqual(['Журнал не найден на сервере']);
  });
});

// HAND-WRITTEN: Windows output of the PowerShell command (ConvertTo-Json -Compress per event), CRLF.
describe('parseJournal — Windows event log', () => {
  const OUT = [
    '#< CLIXML',
    '__WIN__',
    '{"t":1797585446215,"l":2,"s":"Service Control Manager","m":"The Print Spooler service terminated unexpectedly.\\r\\nIt has done this 1 time(s)."}',
    '{"t":1797585446300,"l":3,"s":"disk","m":"The driver detected a controller error on \\\\Device\\\\Harddisk1\\\\DR1."}',
    '{"t":1797585446400,"l":0,"s":"Microsoft-Windows-Security-Auditing","m":"An account was successfully logged on.\\r\\n\\r\\nSubject:\\r\\n\\tSecurity ID:\\t\\tSYSTEM"}',
    '{"t":1797585446500,"l":4,"s":"","m":""}',
    '{"t":null,"l":5,"s":"OpenSSH","m":"debug1: x"}',
    'not json',
    '',
  ].join('\r\n');

  test('levels, sources and multi-line messages', () => {
    const e = parseJournal(OUT);
    expect(e).toHaveLength(5);
    expect(e[0]).toMatchObject({
      id: 0,
      ts: 1797585446215,
      level: 'error',
      source: 'Service Control Manager',
      message: 'The Print Spooler service terminated unexpectedly.',
      more: ['It has done this 1 time(s).'],
    });
    expect(e[0].raw).toBe(
      `${new Date(1797585446215).toISOString()} Service Control Manager: The Print Spooler service terminated unexpectedly.\nIt has done this 1 time(s).`,
    );
    expect(e[1]).toMatchObject({
      level: 'warn',
      message: 'The driver detected a controller error on \\Device\\Harddisk1\\DR1.',
    });
    // Level 0 (LogAlways, security audit) → info; blank lines dropped from more.
    expect(e[2]).toMatchObject({ level: 'info', more: ['Subject:', '\tSecurity ID:\t\tSYSTEM'] });
    expect(e[3]).toMatchObject({ level: 'info', message: '', source: undefined, more: undefined });
    // `Number(null)` is 0, so a null time becomes the epoch rather than "no time".
    expect(e[4]).toMatchObject({ level: 'debug', ts: 0 });
  });

  test('marker with no events', () => {
    expect(parseJournal('__WIN__\r\n')).toEqual([]);
  });
});

describe('LOG_STATUS_COMMAND / parseLogStatus', () => {
  test('command ends with the marker', () => {
    expect(LOG_STATUS_COMMAND.trim().endsWith('echo __LOGSTAT_OK__')).toBe(true);
  });

  test('REAL: debian:12 + systemd, /var/log/journal present', () => {
    expect(
      parseLogStatus('kind=persistent\nusage=8.0M\nsince=1797585431\n__LOGSTAT_OK__\n'),
    ).toEqual({
      kind: 'persistent',
      usage: '8.0M',
      since: 1797585431000,
    });
  });

  test('REAL: same box with Storage=volatile, CRLF', () => {
    expect(
      parseLogStatus('kind=volatile\r\nusage=16.0M\r\nsince=1797585431\r\n__LOGSTAT_OK__\r\n'),
    ).toEqual({
      kind: 'volatile',
      usage: '16.0M',
      since: 1797585431000,
    });
  });

  test('REAL: debian with rsyslogd running → syslog', () => {
    expect(parseLogStatus('kind=syslog\n__LOGSTAT_OK__\n')).toEqual({ kind: 'syslog' });
  });

  test('REAL: alpine without syslogd (other), with openrc', () => {
    expect(parseLogStatus('kind=none init=other\n__LOGSTAT_OK__\n')).toEqual({
      kind: 'none',
      init: 'other',
    });
    expect(parseLogStatus('kind=none init=openrc\n__LOGSTAT_OK__\n')).toEqual({
      kind: 'none',
      init: 'openrc',
    });
  });

  test('HAND-WRITTEN: FreeBSD without syslogd; journal with empty usage/since', () => {
    expect(parseLogStatus('kind=none init=bsdrc\n__LOGSTAT_OK__')).toEqual({
      kind: 'none',
      init: 'bsdrc',
    });
    expect(parseLogStatus('kind=persistent\nusage=\nsince=\n__LOGSTAT_OK__')).toEqual({
      kind: 'persistent',
      usage: '',
      since: 0,
    });
  });

  test('no marker, empty output, unknown kind → unknown', () => {
    expect(parseLogStatus('kind=persistent\nusage=8.0M\n')).toEqual({ kind: 'unknown' });
    expect(parseLogStatus('')).toEqual({ kind: 'unknown' });
    expect(parseLogStatus('kind=weird\n__LOGSTAT_OK__')).toEqual({ kind: 'unknown' });
  });

  test('enableLogsCommand picks the right recipe and ends with __OK__', () => {
    expect(enableLogsCommand({ kind: 'volatile', usage: '', since: 0 })).toContain(
      'Storage=persistent',
    );
    expect(enableLogsCommand({ kind: 'none', init: 'bsdrc' })).toContain(
      'sysrc syslogd_enable=YES',
    );
    expect(enableLogsCommand({ kind: 'none', init: 'openrc' })).toContain('rc-update add');
    expect(enableLogsCommand({ kind: 'none', init: 'other' })).toContain('rsyslog');
    for (const s of [
      { kind: 'volatile', usage: '', since: 0 },
      { kind: 'none', init: 'openrc' },
    ] as const)
      expect(enableLogsCommand(s)).toContain('echo __OK__');
    expect(enableLogsCommand({ kind: 'persistent', usage: '', since: 0 })).toBe('');
    expect(enableLogsCommand({ kind: 'syslog' })).toBe('');
  });
});

describe('pages', () => {
  const line = (us: number, m: string) =>
    JSON.stringify({ __REALTIME_TIMESTAMP: String(us), MESSAGE: m });
  const T = 1797585446000000;

  test('newest-first output is turned around; an entry on the edge of two pages comes once', () => {
    const a = parsePage([line(T + 3, 'c'), line(T + 2, 'b')].join('\n'), 2);
    const b = parsePage([line(T + 2, 'b'), line(T + 1, 'a')].join('\n'), 500);
    expect(a.end).toBe(false);
    expect(b.end).toBe(true);
    expect(a.entries[0].us).toBe(String(T + 2));
    expect(mergeEntries(b.entries, a.entries).map((e) => e.message)).toEqual(['a', 'b', 'c']);
  });

  test('the same text at the same moment stays twice, with keys of its own', () => {
    const { entries } = parsePage([line(T, 'x'), line(T, 'x')].join('\n'), 10);
    expect(new Set(entries.map((e) => e.key)).size).toBe(2);
  });

  test('a refusal is an error, not an empty log', () => {
    expect(() => parsePage('Failed to open journal\n__ERR__\n', 10)).toThrow(
      'Failed to open journal',
    );
    expect(parsePage('-- No entries --\n', 10).entries).toEqual([]);
  });

  test('cuts by microseconds; search text is quoted and not a pattern', () => {
    const c = journalCommand({ lines: 5, source: 'kernel', until: String(T + 7), level: 'warn' });
    expect(c).toContain(
      "'--until' '@1797585446.000007' '-p' 'warning..warning' '_TRANSPORT=kernel'",
    );
    const s = journalCommand({ lines: 5, source: 'all', search: "a.b'; reboot" });
    expect(s).toContain(String.raw`-g 'a\.b'\''; reboot'`);
  });
});

test('a search that ran out of time says so', () => {
  expect(journalCommand({ lines: 5, source: 'all', search: 'x' })).toContain('echo __CUT__');
  expect(parsePage('__CUT__\n', 200).cut).toBe(true);
  expect(parsePage('', 200).cut).toBeUndefined();
});
