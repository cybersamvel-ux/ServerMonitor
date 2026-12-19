import {
  SUDO_MARK,
  applyModifiers,
  bytesToBase64,
  joinChunks,
  targetKey,
  terminalCommand,
} from '@/lib/terminal/sessions';

const base = { needSudo: true, doas: false, windows: false, tmux: false };

describe('terminal commands', () => {
  it('host: login shell, tmux, root through sudo with our prompt', () => {
    expect(terminalCommand({ kind: 'host' }, base)).toBeUndefined();
    expect(terminalCommand({ kind: 'host' }, { ...base, tmux: true })).toBe(
      "tmux -u new -A -s servermonitor ';' set -q mouse on",
    );
    expect(terminalCommand({ kind: 'host', root: true }, base)).toBe(`sudo -p '${SUDO_MARK}' -i`);
    expect(terminalCommand({ kind: 'host', root: true }, { ...base, tmux: true })).toBe(
      `sudo -p '${SUDO_MARK}' -i tmux -u new -A -s servermonitor-root ';' set -q mouse on`,
    );
    expect(terminalCommand({ kind: 'host', root: true }, { ...base, doas: true })).toBe('doas -s');
    // Logged in as root: nothing to wrap.
    expect(terminalCommand({ kind: 'host', root: true }, { ...base, needSudo: false })).toBe(
      undefined,
    );
  });

  it('docker exec picks bash or sh, through sudo when needed', () => {
    const t = { kind: 'docker', id: 'abc123', name: 'web' } as const;
    const cmd = terminalCommand(t, base)!;
    expect(cmd.startsWith(`sudo -p '${SUDO_MARK}' docker exec -it 'abc123' sh -c `)).toBe(true);
    expect(cmd).toContain('exec bash');
    expect(terminalCommand(t, { ...base, needSudo: false })!.startsWith('docker exec -it')).toBe(
      true,
    );
    expect(terminalCommand(t, { ...base, windows: true })).toBe('docker exec -it abc123 sh');
  });

  it('kubectl exec with context, namespace and container', () => {
    const cmd = terminalCommand(
      { kind: 'k8s', context: 'prod', ns: 'default', pod: 'api-1', container: 'app' },
      { ...base, needSudo: false },
    )!;
    expect(cmd.startsWith('sh -c ')).toBe(true);
    expect(cmd).toContain(`exec $KB --context '\\''prod'\\'' exec -it -n '\\''default'\\''`);
    expect(cmd).toContain(`-c '\\''app'\\'' -- sh -c`);
  });

  it('keys sessions by target', () => {
    expect(targetKey('s', { kind: 'host' })).not.toBe(targetKey('s', { kind: 'host', root: true }));
    expect(targetKey('s', { kind: 'k8s', ns: 'a', pod: 'p' })).toBe('s|k8s:/a/p/');
  });
});

describe('terminal input and bytes', () => {
  it('applies sticky Ctrl and Alt', () => {
    expect(applyModifiers('c', true, false)).toBe('\x03');
    expect(applyModifiers('C', true, false)).toBe('\x03');
    expect(applyModifiers('[', true, false)).toBe('\x1b');
    expect(applyModifiers('b', false, true)).toBe('\x1bb');
    expect(applyModifiers('ls', true, false)).toBe('ls');
  });

  it('encodes bytes to base64 like Buffer', () => {
    for (const s of ['', 'a', 'ab', 'abc', 'привет\x1b[31m!', '\u0000\u00ff']) {
      const bytes = new TextEncoder().encode(s);
      expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    }
    expect(joinChunks([new Uint8Array([1, 2]), new Uint8Array([3])])).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  });
});

describe('terminal tabs', () => {
  const { sessionKey, terminalCommand, targetParams } =
    jest.requireActual('@/lib/terminal/sessions');
  it('keys the second and later tabs apart, the first keeps the old key', () => {
    expect(sessionKey('s1', { kind: 'host' })).toBe('s1|host');
    expect(sessionKey('s1', { kind: 'host' }, 2)).toBe('s1|host#2');
  });
  it('gives each tab its own tmux session', () => {
    const o = { needSudo: false, doas: false, windows: false, tmux: true };
    expect(terminalCommand({ kind: 'host' }, o)).toBe(
      "tmux -u new -A -s servermonitor ';' set -q mouse on",
    );
    expect(terminalCommand({ kind: 'host' }, { ...o, tab: 1 })).toBe(
      "tmux -u new -A -s servermonitor-2 ';' set -q mouse on",
    );
  });
  it('reopens a tab from the dock with its number', () => {
    expect(targetParams('s1', { kind: 'host', root: true }, 1)).toEqual({
      id: 's1',
      kind: 'host',
      root: '1',
      tab: '1',
    });
  });
});
