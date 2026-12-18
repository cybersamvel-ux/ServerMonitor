/// <reference types="jest" />
/// <reference types="node" />
import * as fs from 'fs';
import * as path from 'path';

import { entryText, normalizeLevel, parseLogs, stripAnsi } from '@/lib/log-parse';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'log-parse', name), 'utf8');

// REAL: `docker logs --timestamps` of redis:7-alpine (fresh start, no config).
const REDIS = fixture('redis-7-alpine.log');
// REAL: `docker logs --timestamps` of postgres:17-alpine: initdb chatter with blank lines, then
// FATAL for an unknown role and ERROR + STATEMENT for a missing table.
const POSTGRES = fixture('postgres-17-alpine.log');

describe('parseLogs — real docker logs', () => {
  test('redis: docker timestamps stripped, "# Warning" is warn, the rest has no level', () => {
    const e = parseLogs(REDIS);
    expect(e).toHaveLength(7);
    expect(e[0].ts).toBe(Date.parse('2026-12-18T09:18:18.780312516Z'));
    expect(e[0].message).toBe('1:C 18 Dec 2026 09:18:18.780 * oO0OoO0OoO0Oo Redis is starting oO0OoO0OoO0Oo');
    expect(e[0].level).toBeUndefined();
    expect(e[2].level).toBe('warn');
    expect(e[2].message).toMatch(/^1:C .* # Warning: no config file specified/);
    expect(e[6].message).toBe('1:M 18 Dec 2026 09:18:18.781 * Ready to accept connections tcp');
    expect(e[6].raw).toBe('2026-12-18T09:18:18.781257140Z 1:M 18 Dec 2026 09:18:18.781 * Ready to accept connections tcp');
    expect(e.map((x) => x.id)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  test('postgres: FATAL/ERROR are errors, WARNING is warn, LOG has no level', () => {
    const e = parseLogs(POSTGRES).filter((x) => x.message);
    const by = (s: string) => e.find((x) => x.message.includes(s))!;
    expect(by('role "nobody" does not exist').level).toBe('error');
    expect(by('relation "nosuchtable" does not exist').level).toBe('error');
    expect(by('no usable system locales were found').level).toBe('warn');
    expect(by('database system is ready to accept connections').level).toBeUndefined();
    expect(by('STATEMENT:  select * from nosuchtable').level).toBeUndefined();
    expect(by('role "nobody"').ts).toBe(Date.parse('2026-12-18T09:18:28.353471446Z'));
    expect(by('listening on IPv6 address "::", port 5432').message).toBe(
      '2026-12-18 09:18:20.837 UTC [1] LOG:  listening on IPv6 address "::", port 5432',
    );
  });

  // Was a bug (fixed): blank lines of `docker logs --timestamps` ("<ts> ") become empty entries: the blank check runs
  // before the timestamp is stripped.
  test('postgres: blank docker lines do not become empty entries', () => {
    expect(parseLogs(POSTGRES).filter((x) => !x.message.trim())).toEqual([]);
  });

  test('CRLF: same messages as LF', () => {
    const lf = parseLogs(REDIS);
    const crlf = parseLogs(REDIS.replace(/\n/g, '\r\n'));
    expect(crlf.map((x) => [x.message, x.level, x.ts])).toEqual(lf.map((x) => [x.message, x.level, x.ts]));
  });

  // Was a bug (fixed): with CRLF input `raw` (what entryText exports/searches) keeps the trailing "\r".
  test('CRLF: raw has no trailing \\r', () => {
    expect(parseLogs(REDIS.replace(/\n/g, '\r\n'))[0].raw).not.toMatch(/\r$/);
  });

  test('empty and whitespace-only input', () => {
    expect(parseLogs('')).toEqual([]);
    expect(parseLogs('\n  \n\r\n')).toEqual([]);
  });
});

// HAND-WRITTEN below: formats of common app loggers (no such images available here), as printed
// by `docker logs` without --timestamps.
describe('parseLogs — app log formats', () => {
  test('pino JSON: numeric level, epoch-ms time, message and other fields', () => {
    const [e] = parseLogs(
      '{"level":50,"time":1797585446215,"pid":1,"hostname":"web-1","req":{"id":7},"msg":"request failed"}',
    );
    expect(e.level).toBe('error');
    expect(e.ts).toBe(1797585446215);
    expect(e.message).toBe('request failed');
    expect(e.fields).toEqual([
      ['pid', '1'],
      ['hostname', 'web-1'],
      ['req', '{"id":7}'],
    ]);
  });

  test('caddy/zap JSON: string level, float epoch-seconds ts', () => {
    const [e] = parseLogs(
      '{"level":"info","ts":1797585446.215,"logger":"http.log.access","msg":"handled request","status":404}',
    );
    expect(e.level).toBe('info');
    expect(e.ts).toBe(1797585446215);
    expect(e.fields).toEqual([
      ['logger', 'http.log.access'],
      ['status', '404'],
    ]);
  });

  test('JSON without a message key keeps the whole line, no fields', () => {
    const line = '{"severity":"WARNING","@timestamp":"2026-12-18T09:00:00Z","count":3}';
    const [e] = parseLogs(line);
    expect(e.level).toBe('warn');
    expect(e.ts).toBe(Date.parse('2026-12-18T09:00:00Z'));
    expect(e.message).toBe(line);
    expect(e.fields).toBeUndefined();
  });

  test('broken JSON is plain text', () => {
    const [e] = parseLogs('{"level":"error","msg":"cut off');
    expect(e.message).toBe('{"level":"error","msg":"cut off');
    expect(e.fields).toBeUndefined();
  });

  test('Java stack trace folds into one error entry', () => {
    const e = parseLogs(
      [
        '2026-12-18 09:00:00.123 ERROR 1 --- [main] o.s.boot.SpringApplication : Application run failed',
        'java.lang.IllegalStateException: boom',
        '\tat com.example.App.main(App.java:10)',
        '\t... 5 more',
        'Caused by: java.io.IOException: disk',
        '2026-12-18 09:00:01.000  INFO 1 --- [main] c.e.App : retrying',
      ].join('\n'),
    );
    expect(e).toHaveLength(3);
    expect(e[0].level).toBe('error');
    expect(e[1].message).toBe('java.lang.IllegalStateException: boom');
    // Only "...Error: " counts as an error word; a bare "...Exception: " line gets no level.
    expect(e[1].level).toBeUndefined();
    expect(e[1].more).toEqual(['\tat com.example.App.main(App.java:10)', '\t... 5 more', 'Caused by: java.io.IOException: disk']);
    expect(e[1].raw.split('\n')).toHaveLength(4);
    expect(e[2].level).toBe('info');
  });

  test('Python traceback folds its File lines', () => {
    const e = parseLogs(
      'Traceback (most recent call last):\n  File "/app/main.py", line 3, in <module>\n    1/0\nZeroDivisionError: division by zero',
    );
    expect(e).toHaveLength(2);
    expect(e[0].level).toBe('error');
    expect(e[0].more).toEqual(['  File "/app/main.py", line 3, in <module>', '    1/0']);
    expect(e[1].level).toBe('error');
  });

  test('hint lines after an error join it; after an info line they do not', () => {
    const e = parseLogs('Error: listen EADDRINUSE :::3000\nRead more: https://example.com/e\nstarted\nRead more: x');
    expect(e).toHaveLength(3);
    expect(e[0].more).toEqual(['Read more: https://example.com/e']);
    expect(e[2].message).toBe('Read more: x');
  });

  // Was a bug (fixed): klog lines ("E1218 09:00:00.000000 ...") get no level: LEVEL_WORD needs a delimiter right after the
  // letter, so "E1218" never matches even though the guard below it allows klog form.
  test('klog severity letter', () => {
    const [e, w, i] = parseLogs(
      'E1218 09:00:00.000000       1 reflector.go:138] failed to list *v1.Pod\n' +
        'W1218 09:00:00.000000       1 warnings.go:70] deprecated\n' +
        'I1218 09:00:00.000000       1 leaderelection.go:250] attempting to acquire lease',
    );
    expect([e.level, w.level, i.level]).toEqual(['error', 'warn', 'info']);
  });

  test('bracketed, key=value and access-log levels', () => {
    const [b, kv, n] = parseLogs(
      [
        '[W] cache almost full',
        'time="2026-12-18T09:00:00Z" level=debug msg="tick"',
        '203.0.113.7 - - [18/Dec/2026:09:00:00 +0000] "GET /api HTTP/1.1" 502 157 "-" "curl/8.5"',
      ].join('\n'),
    );
    expect(b.level).toBe('warn');
    expect(kv.level).toBe('debug');
    expect(n.level).toBe('error');
  });

  test('nginx access log: 404 warn, 200 info', () => {
    const [a, b] = parseLogs(
      '198.51.100.2 - - [18/Dec/2026:09:00:00 +0000] "GET /x HTTP/1.1" 404 153 "-" "-"\n' +
        '198.51.100.2 - - [18/Dec/2026:09:00:01 +0000] "GET / HTTP/2.0" 200 615 "-" "-"',
    );
    expect(a.level).toBe('warn');
    expect(b.level).toBe('info');
  });

  test('ANSI colours are stripped from message and raw', () => {
    const [e] = parseLogs('\x1b[32mINFO\x1b[0m server \x1b]8;;http://x\x07link\x1b]8;;\x07 ready');
    expect(e.message).toBe('INFO server link ready');
    expect(e.level).toBe('info');
    expect(entryText(e)).toBe('INFO server link ready');
  });

  test('a very long line keeps its text; level only looked for in the first 120 chars', () => {
    const long = 'x'.repeat(200) + ' ERROR late';
    const [e] = parseLogs(long);
    expect(e.message).toHaveLength(long.length);
    expect(e.level).toBeUndefined();
  });

  test('a lone single letter is not a level without klog/bracket form', () => {
    expect(parseLogs('vitamin E is fine')[0].level).toBeUndefined();
  });

  // Was a bug (fixed): the single-letter guard tests the whole head for any "(x)"/"[x]", not the matched letter: "file(s)"
  // plus a quoted drive letter 'E' makes the line an error.
  test('a quoted drive letter next to "file(s)" is not a level', () => {
    expect(parseLogs("Backed up 2 file(s) to drive 'E'")[0].level).toBeUndefined();
  });
});

describe('normalizeLevel / stripAnsi', () => {
  test('numbers (pino/bunyan) and words', () => {
    expect([60, 50, 40, 30, 20, 10].map(normalizeLevel)).toEqual(['error', 'error', 'warn', 'info', 'debug', 'debug']);
    expect(['FATAL', 'severe', 'Warning', 'NOTICE', 'information', 'trace', 'fine'].map(normalizeLevel)).toEqual([
      'error',
      'error',
      'warn',
      'info',
      'info',
      'debug',
      'debug',
    ]);
    expect(normalizeLevel('verbose!')).toBeUndefined();
    expect(normalizeLevel(null)).toBeUndefined();
  });

  test('stripAnsi', () => {
    expect(stripAnsi('\x1b[1;31mred\x1b[0m \x1b[?25lx')).toBe('red x');
  });
});
