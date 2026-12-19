/** The terminal page itself, with real xterm.js in a fake browser. */
import { plainPunctuation } from '@/lib/plain-text';
import { terminalPage } from '@/lib/terminal/page';
import {
  applyModifiers,
  asksPassword,
  cursorKey,
  killTmuxScript,
  leftByUser,
  noteModes,
  pasteText,
  sessionReplay,
  SUDO_MARK,
} from '@/lib/terminal/sessions';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { JSDOM } = require('jsdom');

type Msg = { t: string; d?: string; app?: boolean; paste?: boolean };

const windows: { close: () => void }[] = [];
afterEach(() => windows.splice(0).forEach((w) => w.close()));

function open() {
  const posts: Msg[] = [];
  const dom = new JSDOM(terminalPage(13), {
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(w: any) {
      w.ReactNativeWebView = { postMessage: (s: string) => posts.push(JSON.parse(s)) };
      w.ResizeObserver = class {
        observe() {}
        disconnect() {}
      };
      w.matchMedia = () => ({ addEventListener() {}, removeEventListener() {}, addListener() {} });
      w.HTMLCanvasElement.prototype.getContext = () => null;
      w.Element.prototype.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        width: 800,
        height: 480,
      });
      Object.defineProperty(w.HTMLElement.prototype, 'clientHeight', { get: () => 480 });
    },
  });
  const w = dom.window;
  windows.push(w);
  const wait = () => new Promise((r) => setTimeout(r, 60));
  const touch = (type: string, x: number, y: number) => {
    const e: any = new w.Event(type, { bubbles: true, cancelable: true });
    e.touches = type === 'touchend' ? [] : [{ clientX: x, clientY: y }];
    w.document.getElementById('t').dispatchEvent(e);
  };
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  return {
    posts,
    wait,
    touch,
    write: async (s: string) => (w.smWrite(b64(s)), wait()),
    replay: async (s: string) => (w.smReplay(b64(s)), wait()),
    w,
    raw: () => posts.filter((p) => p.t === 'raw').map((p) => p.d),
  };
}

describe('terminal page', () => {
  test('starts and reports its size', () => {
    expect(open().posts.some((p) => p.t === 'ready')).toBe(true);
  });

  test('a long press selects the whole word, letters «s» included', async () => {
    const p = open();
    await p.write('cd /var/log/messages.sessions now');
    p.touch('touchstart', 100, 5);
    await new Promise((r) => setTimeout(r, 500));
    p.touch('touchend', 100, 5);
    expect(p.posts.filter((m) => m.t === 'sel').pop()?.d).toBe('/var/log/messages.sessions');
  });

  test('questions in replayed output are not answered into the shell again', async () => {
    const p = open();
    await p.write('\x1b[c');
    expect(p.posts.filter((m) => m.t === 'in')).toHaveLength(1);
    await p.replay('\x1b[c\x1b[6nhello');
    expect(p.posts.filter((m) => m.t === 'in')).toHaveLength(1);
    await p.write('\x1b[c');
    expect(p.posts.filter((m) => m.t === 'in')).toHaveLength(2);
  });

  test('a swipe: arrows in the mode the program asked for, wheel turns with the mouse on', async () => {
    const p = open();
    const swipe = () => {
      p.touch('touchstart', 100, 100);
      p.touch('touchmove', 100, 300);
      p.touch('touchend', 100, 300);
    };
    await p.write('\x1b[?1049h');
    swipe();
    expect(p.raw().join('')).toMatch(/^(\x1b\[A)+$/);
    p.posts.length = 0;
    await p.write('\x1b[?1h');
    swipe();
    expect(p.raw().join('')).toMatch(/^(\x1bOA)+$/);
    p.posts.length = 0;
    await p.write('\x1b[?1002h\x1b[?1006h');
    swipe();
    expect(p.raw().join('')).toMatch(/^(\x1b\[<64;\d+;\d+M)+$/);
  });

  test('paste goes in brackets when the shell supports it, and the app learns the modes', async () => {
    const p = open();
    p.w.smPaste('a\nb');
    expect(p.raw()).toEqual(['a\rb']);
    await p.write('\x1b[?2004h\x1b[?1h');
    expect(p.posts.filter((m) => m.t === 'mode').pop()).toMatchObject({ app: true, paste: true });
    p.w.smPaste('a\nb');
    expect(p.raw().pop()).toBe('\x1b[200~a\rb\x1b[201~');
    p.w.smReset();
    expect(p.posts.filter((m) => m.t === 'mode').pop()).toMatchObject({ app: false, paste: false });
  });

  test('a copied long line stays one line', async () => {
    const p = open();
    const long = 'x'.repeat(200);
    await p.write(`${long}\r\nend`);
    p.w.smCopy();
    expect(p.posts.filter((m) => m.t === 'copy').pop()?.d).toBe(`${long}\nend`);
  });
});

describe('terminal keys and sessions', () => {
  test('Ctrl works on the Russian layout and with arrows', () => {
    expect(applyModifiers('с', true, false)).toBe('\x03');
    expect(applyModifiers('В', true, false)).toBe('\x04');
    expect(applyModifiers('с', false, false)).toBe('с');
    expect(applyModifiers('\x1b[C', true, false)).toBe('\x1b[1;5C');
    expect(applyModifiers('\x1b[D', false, true)).toBe('\x1b[1;3D');
    expect(cursorKey('\x1b[A', true)).toBe('\x1bOA');
    expect(cursorKey('\x1b[A', false)).toBe('\x1b[A');
    expect(cursorKey('\x1b[1;5C', true)).toBe('\x1b[1;5C');
  });

  test('smart quotes and dashes become plain, pastes lose control codes', () => {
    expect(plainPunctuation('echo “a” ‘b’ —all')).toBe(`echo "a" 'b' --all`);
    expect(pasteText('ls\x1b[201~\r\nrm x\r\n\n')).toBe('ls[201~\nrm x');
    expect(pasteText('a\tb')).toBe('a\tb');
  });

  test('the saved password answers only sudo itself', () => {
    const lecture = 'We trust you have received the usual lecture.\r\n\r\n';
    expect(asksPassword(SUDO_MARK, true)).toBe(true);
    expect(asksPassword(lecture + SUDO_MARK, true)).toBe(true);
    expect(asksPassword(`${SUDO_MARK}x`, true)).toBe(false);
    expect(asksPassword(SUDO_MARK, false)).toBe(true);
    expect(asksPassword(`hi\r\n${SUDO_MARK}`, false)).toBe(false);
  });

  test('leaving a shell after a failed command closes the tab, a failed start does not', () => {
    const s = { state: 'closed', target: { kind: 'host' }, tmux: false, ranMs: 9000 } as const;
    expect(leftByUser({ ...s, exitCode: 1 })).toBe(true);
    expect(leftByUser({ ...s, exitCode: 130 })).toBe(true);
    expect(leftByUser({ ...s, exitCode: 1, ranMs: 300 })).toBe(false);
    expect(leftByUser({ ...s, exitCode: undefined })).toBe(false);
    expect(leftByUser({ ...s, exitCode: 1, target: { kind: 'host', root: true } })).toBe(false);
    expect(leftByUser({ ...s, exitCode: 0, ranMs: 100 })).toBe(true);
  });

  test('modes of dropped output come back with the replay', () => {
    const modes = new Map<number, boolean>();
    noteModes(modes, 'x\x1b[?1049h\x1b[?1000;1006hy\x1b[?25l');
    noteModes(modes, '\x1b[?1000l');
    const out = new TextDecoder().decode(sessionReplay({ modes, chunks: [new Uint8Array([65])] }));
    expect(out).toBe('\x1b[?1049h\x1b[?1000l\x1b[?1006h\x1b[?25lA');
  });

  test('ends exactly its own tmux session', () => {
    expect(killTmuxScript(false, 0)).toContain('grep -qxF servermonitor;');
    expect(killTmuxScript(true, 1)).toContain('kill-session -t servermonitor-2-root;');
  });
});
