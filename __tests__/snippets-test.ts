import { parseRun, RUN_TIMEOUT_SEC, snippetScript } from '@/lib/snippets';

// Real output of snippetScript('echo hi; ls /nope; exit 3'), run with `sh` in debian:12.
const DEBIAN_FAILED = `hi
ls: cannot access '/nope': No such file or directory
__RC__ 3
`;

// Real: snippetScript('echo start; sleep 200') with the limit cut to 1 s, debian:12 (coreutils timeout → 124).
// The script also prints the seconds it took; here shown as the full limit.
const DEBIAN_TIMEOUT = `start
__RC__ 124 ${RUN_TIMEOUT_SEC}
`;

// Real: same in alpine:3 — BusyBox timeout kills with SIGTERM, the shell reports 143.
const ALPINE_TIMEOUT = `start
__RC__ 143 ${RUN_TIMEOUT_SEC}
`;

describe('snippetScript', () => {
  test('wraps the command in sh -c with the time limit and the exit-code marker', () => {
    const s = snippetScript("echo 'x'");
    expect(s).toContain(`timeout ${RUN_TIMEOUT_SEC}`);
    expect(s).toContain(`sh -c 'echo '\\''x'\\'''`);
    expect(s).toContain('echo "__RC__ $rc $e"');
  });
});

describe('parseRun', () => {
  test('success: output without the marker, code 0', () => {
    expect(parseRun('hello\nworld\n__RC__ 0\n', '')).toEqual({
      status: 'ok',
      code: 0,
      output: 'hello\nworld',
    });
  });

  test('real failing command: stderr merged into output, code kept', () => {
    const r = parseRun(DEBIAN_FAILED, '');
    expect(r.status).toBe('failed');
    expect(r.code).toBe(3);
    expect(r.output).toBe("hi\nls: cannot access '/nope': No such file or directory");
  });

  test('timeout (124) adds the "stopped" note with the limit', () => {
    const r = parseRun(DEBIAN_TIMEOUT, '');
    expect(r.status).toBe('failed');
    expect(r.code).toBe(124);
    expect(r.output.startsWith('start\n\n(')).toBe(true);
    expect(r.output).toContain(String(RUN_TIMEOUT_SEC));
  });

  // BusyBox timeout (Alpine) exits 143, not 124: the time taken tells it apart.
  test('BusyBox timeout (143 after the full limit) is also reported as stopped', () => {
    const r = parseRun(ALPINE_TIMEOUT, '');
    expect(r.code).toBe(143);
    expect(r.output).toContain(String(RUN_TIMEOUT_SEC));
  });

  test('143 well before the limit is a plain SIGTERM, not a timeout', () => {
    const r = parseRun('start\n__RC__ 143 3\n', '');
    expect(r.code).toBe(143);
    expect(r.output).toBe('start');
  });

  test('old marker without the time still parses', () => {
    expect(parseRun('x\n__RC__ 2\n', '')).toEqual({ status: 'failed', code: 2, output: 'x' });
  });

  test('empty output with code 0', () => {
    expect(parseRun('\n__RC__ 0\n', '')).toEqual({ status: 'ok', code: 0, output: '' });
    expect(parseRun('__RC__ 0', '')).toEqual({ status: 'ok', code: 0, output: '' });
  });

  test('no marker: error with stderr, else stdout, else a fallback text', () => {
    expect(parseRun('partial', 'sh: 1: Syntax error')).toEqual({
      status: 'error',
      output: 'sh: 1: Syntax error',
    });
    expect(parseRun('  partial out \n', '')).toEqual({ status: 'error', output: 'partial out' });
    const r = parseRun('', '');
    expect(r.status).toBe('error');
    expect(r.output.length).toBeGreaterThan(0);
  });

  test('CRLF (Windows PowerShell wrapper, hand-written from snippetScriptWindows)', () => {
    const out = 'Windows IP Configuration\r\n\r\n   IPv4 Address. . : 10.0.0.5\r\n__RC__ 0\r\n';
    const r = parseRun(out, '');
    expect(r.status).toBe('ok');
    expect(r.code).toBe(0);
    expect(r.output).toBe('Windows IP Configuration\n\n   IPv4 Address. . : 10.0.0.5');
    expect(r.output).not.toContain('\r');
  });

  test('negative exit code from PowerShell and a marker-looking line in the middle', () => {
    const r = parseRun('__RC__ 5 is not the end\nreal\n__RC__ -1073741510\n', '');
    expect(r.status).toBe('failed');
    expect(r.code).toBe(-1073741510);
    expect(r.output).toBe('__RC__ 5 is not the end\nreal');
  });

  test('very long single line is kept as is', () => {
    const long = 'x'.repeat(30_000);
    const r = parseRun(`${long}\n__RC__ 0\n`, '');
    expect(r.output).toHaveLength(30_000);
  });
});
