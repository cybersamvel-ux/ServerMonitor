/**
 * Changing ufw so that the change really works. ufw applies the first rule that matches, and
 * puts a new one last: "deny from 1.2.3.4" after "allow 22" does nothing. So every change is
 * planned on a fresh list, its result is worked out, and only then is it carried out.
 */
import { LockoutError, withAccess } from './access-guard';
import { runShell, shq } from './agent';
import {
  admits,
  exposure,
  isAny,
  isIncoming,
  ruleAction,
  targetPorts,
  type Firewall,
  type FwRule,
  type Port,
  type RuleGroup,
} from './firewall';
import { tr } from './i18n';
import { isIpOrNet } from './ip';
import { svc } from './os-packages';
import type { ServerPlatform } from './platform';
import type { Server } from './servers';

const HEAD = 'export LC_ALL=C; PATH=$PATH:/usr/sbin:/sbin; export PATH';

/** While ufw is off, "status" lists nothing: the rules come from "show added". */
export const UFW_COMMAND = `${HEAD}
if ! command -v ufw >/dev/null 2>&1; then echo __NOUFW__
elif s=$(ufw status numbered 2>&1); then
  printf '%s\\n' "$s"
  ufw status verbose 2>/dev/null | grep '^Default:'
  grep -E '^DEFAULT_(INPUT|OUTPUT)_POLICY=' /etc/default/ufw 2>/dev/null
  case "$s" in *'Status: active'*) ;; *) ufw show added 2>/dev/null ;; esac
else
  printf '%s\\n' "$s" >&2; exit 1
fi
echo __UFW_OK__`;

const squeeze = (s: string) => s.replace(/\s+/g, ' ').trim();

/** `[ 4] 22/tcp (v6)   ALLOW IN    Anywhere (v6)   # note`. */
function parseNumbered(line: string): FwRule | null {
  const m = line.match(
    /^\[\s*(\d+)\]\s+(.+?)\s+((?:ALLOW|DENY|REJECT|LIMIT)(?: (?:IN|OUT|FWD))?)\s+(.+?)\s*$/,
  );
  if (!m) return null;
  const [, from, comment] = m[4].match(/^(.*?)(?:\s+# ?(.*))?$/)!;
  return {
    num: Number(m[1]),
    to: squeeze(m[2].replace(/\(v6\)/g, '').replace(/\((out|log|log-all)(, [^)]*)?\)/g, '')),
    action: m[3],
    from: squeeze(from.replace(/\((v6|out|log|log-all)(, [^)]*)?\)/g, '')),
    v6: /\(v6\)/.test(m[2] + from) || from.includes(':'),
    ...(comment && { comment }),
  };
}

const words = (s: string) => [...s.matchAll(/'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2]);

/** A line of "ufw show added" without the leading "ufw". */
function parseAdded(line: string): Omit<FwRule, 'num' | 'v6'> | null {
  const note = line.match(/\s+comment '(.*)'\s*$/);
  const t = words(note ? line.slice(0, note.index) : line);
  const routed = t[0] === 'route' && !!t.shift();
  const act = t.shift()?.toUpperCase();
  if (!act || !/^(ALLOW|DENY|REJECT|LIMIT)$/.test(act)) return null;
  let dir = 'IN';
  let iface = '';
  let from = 'Anywhere';
  let dest = '';
  let port = '';
  let proto = '';
  let app = '';
  let side: 'from' | 'to' = 'to';
  while (t.length) {
    const w = t.shift()!;
    if (w === 'in' || w === 'out') dir = w.toUpperCase();
    else if (w === 'on') iface = t.shift() ?? '';
    else if (w === 'log' || w === 'log-all') continue;
    else if (w === 'from' || w === 'to') {
      side = w;
      const a = t.shift() ?? '';
      if (a !== 'any') {
        if (w === 'from') from = a;
        else dest = a;
      }
    } else if (w === 'proto') proto = t.shift() ?? '';
    else if (w === 'port' || w === 'app') {
      const v = t.shift() ?? '';
      if (side === 'from') from += ` ${v}`;
      else if (w === 'port') port = v;
      else app = v;
    } else if (/^[\d,:]+(\/\w+)?$/.test(w)) [port, proto = ''] = w.split('/');
    else app = app ? `${app} ${w}` : w;
  }
  const what = app || (port ? port + (proto && `/${proto}`) : proto ? `Anywhere/${proto}` : '');
  return {
    to: ([dest, what].filter(Boolean).join(' ') || 'Anywhere') + (iface && ` on ${iface}`),
    action: `${act} ${routed ? 'FWD' : dir}`,
    from,
    ...(note && { comment: note[1] }),
    spec: line.trim(),
  };
}

const POLICY: Record<string, string> = { DROP: 'deny', ACCEPT: 'allow', REJECT: 'reject' };

export function parseUfw(stdout: string): Firewall {
  const text = stdout.replace(/\r/g, '');
  if (!text.includes('__UFW_OK__'))
    throw new Error(tr('Сервер не показал правила ufw', 'The server didn’t show the ufw rules'));
  const policy = (way: string, file: string) =>
    text.match(new RegExp(`^Default:.*?(\\w+) \\(${way}\\)`, 'm'))?.[1] ??
    POLICY[text.match(new RegExp(`^DEFAULT_${file}_POLICY="?(\\w+)`, 'm'))?.[1] ?? ''] ??
    '';
  const lines = text.split('\n');
  const active = /^Status: active/m.test(text);
  const rules: FwRule[] = [];
  for (const l of lines) {
    if (active) {
      const r = parseNumbered(l);
      if (r) rules.push(r);
    } else if (l.startsWith('ufw ')) {
      const r = parseAdded(l.slice(4));
      if (!r) continue;
      const num = rules.length + 1;
      const addr = `${r.from} ${r.to.split(' ')[0]}`;
      if (!/[0-9a-f]*:[0-9a-f:]*:/i.test(addr)) rules.push({ ...r, num, v6: false });
      if (!/\d+\.\d+\.\d+\.\d+/.test(addr)) rules.push({ ...r, num, v6: true });
    }
  }
  return {
    backend: text.includes('__NOUFW__') ? 'none' : 'ufw',
    active,
    defaultIncoming: policy('incoming', 'INPUT'),
    defaultOutgoing: policy('outgoing', 'OUTPUT'),
    rules,
  };
}

// ---------- planning ----------

export type NewRule = {
  action: 'allow' | 'deny';
  port: string;
  proto: '' | 'tcp' | 'udp';
  from?: string;
};
export type Step = { del: FwRule } | { add: NewRule; top: boolean };

/** "6000-6010, 8080" → "6000:6010,8080"; null when these aren't ports. */
export function normalizePorts(raw: string): string | null {
  const parts = raw
    .replace(/\s*[-–:]\s*/g, ':')
    .split(/[\s,]+/)
    .filter(Boolean);
  // ufw counts a range as two, 15 at most.
  if (!parts.length || parts.reduce((n, p) => n + (p.includes(':') ? 2 : 1), 0) > 15) return null;
  for (const p of parts) {
    const m = p.match(/^(\d{1,5})(?::(\d{1,5}))?$/);
    if (!m) return null;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (a < 1 || b > 65535 || a > b || (m[2] && a === b)) return null;
  }
  return parts.join(',');
}

export const validSource = (s: string) => isIpOrNet(s) && !/\/0$/.test(s);

const target = (r: NewRule) => r.port + (r.proto && `/${r.proto}`);

/** The rules as they will be after the steps. */
export function simulate(fw: Firewall, steps: Step[]): Firewall {
  let rules = [...fw.rules];
  for (const s of steps) {
    if ('del' in s) {
      rules = rules.filter((r) => r !== s.del);
      continue;
    }
    const from = s.add.from || 'Anywhere';
    const add = [false, true]
      .filter((v6) => !s.add.from || v6 === from.includes(':'))
      .map((v6) => ({
        num: 0,
        to: target(s.add),
        action: `${s.add.action.toUpperCase()} IN`,
        from,
        v6,
      }));
    rules = s.top ? [...add, ...rules] : [...rules, ...add];
  }
  // ufw keeps IPv4 before IPv6.
  return { ...fw, rules: [...rules.filter((r) => !r.v6), ...rules.filter((r) => r.v6)] };
}

const on = (fw: Firewall) => ({ ...fw, active: true });
const asPort = (port: number, proto: string): Port => ({
  proto,
  port,
  address: '0.0.0.0',
  process: '',
  pid: 0,
});
const blocks = (r: FwRule) => ['deny', 'reject'].includes(ruleAction(r));

/** Incoming rules about exactly this port. */
const exactly = (fw: Firewall, port: number, proto: string) =>
  fw.rules.filter((r) => {
    if (!isIncoming(r)) return false;
    const t = targetPorts(r.to);
    return (
      !!t &&
      !t.iface &&
      !t.dest &&
      t.ranges.length === 1 &&
      t.ranges[0][0] === port &&
      t.ranges[0][1] === port &&
      (!t.proto || t.proto === proto)
    );
  });

/** Rules for the same port and source. ufw would change such a rule where it stands, not move it. */
const sameAs = (fw: Firewall, add: NewRule) =>
  fw.rules.filter(
    (r) =>
      isIncoming(r) &&
      r.to === target(add) &&
      (isAny(r.from) ? 'Anywhere' : r.from) === (add.from || 'Anywhere'),
  );

/** The rule on top, its old copy gone. */
function onTop(fw: Firewall, steps: Step[], add: NewRule): Step[] {
  const gone = new Set(steps.flatMap((s) => ('del' in s ? [s.del] : [])));
  const old = sameAs(fw, add).filter((r) => !gone.has(r));
  return [...steps, ...old.map((del) => ({ del })), { add, top: true }];
}

export function planOpen(fw: Firewall, port: number, proto: 'tcp' | 'udp'): Step[] {
  const steps: Step[] = exactly(fw, port, proto)
    .filter((r) => isAny(r.from) && blocks(r))
    .map((del) => ({ del }));
  const rule: NewRule = { action: 'allow', port: String(port), proto };
  const last: Step[] = [...steps, { add: rule, top: false }];
  return exposure(asPort(port, proto), on(simulate(fw, last))).kind === 'allowed'
    ? last
    : onTop(fw, steps, rule);
}

export function planClose(fw: Firewall, port: number, proto: 'tcp' | 'udp'): Step[] {
  const steps: Step[] = exactly(fw, port, proto)
    .filter((r) => !blocks(r))
    .map((del) => ({ del }));
  if (exposure(asPort(port, proto), on(simulate(fw, steps))).kind === 'blocked') return steps;
  return onTop(fw, steps, { action: 'deny', port: String(port), proto });
}

/** A rule from the form; `proto` any with several ports makes two of them, as ufw asks. */
export function planAdd(
  fw: Firewall,
  rule: { action: 'allow' | 'deny'; port: string; proto: 'tcp' | 'udp' | 'any'; from?: string },
): Step[] {
  const many = /[:,]/.test(rule.port);
  const protos: NewRule['proto'][] =
    rule.proto !== 'any' ? [rule.proto] : many ? ['tcp', 'udp'] : [''];
  const steps: Step[] = [];
  for (const proto of protos) {
    const add: NewRule = { ...rule, proto };
    const same = sameAs(fw, add);
    steps.push(...same.map((del) => ({ del })));
    const rest = fw.rules.filter((r) => !same.includes(r) && isIncoming(r) && blocks(r));
    const t = targetPorts(target(add))!;
    const hidden = rest.some((r) => {
      const x = targetPorts(r.to);
      return (
        !!x &&
        (!x.proto || !proto || x.proto === proto) &&
        x.ranges.some(([a, b]) => t.ranges.some(([c, d]) => a <= d && c <= b))
      );
    });
    steps.push({ add, top: rule.action === 'deny' || hidden });
  }
  return steps;
}

/** The rules of a group as they are now; numbers may have changed since the screen loaded. */
export const planRemove = (fw: Firewall, g: RuleGroup): Step[] =>
  fw.rules
    .filter(
      (r) =>
        r.to === g.to &&
        (isAny(r.from) ? 'Anywhere' : r.from) === g.from &&
        r.action === g.rawAction,
    )
    .map((del) => ({ del }));

// ---------- carrying out ----------

const addArgs = (r: NewRule) =>
  r.from
    ? `${r.action} from ${shq(r.from)} to any port ${r.port}${r.proto && ` proto ${r.proto}`}`
    : `${r.action} ${target(r)}`;

/** "allow in on eth0 to any port 80" → the same for "ufw delete", each word quoted. */
function deleteSpec(spec: string) {
  const note = spec.match(/\s+comment '.*'\s*$/);
  const w = words(note ? spec.slice(0, note.index) : spec);
  const route = w[0] === 'route' ? `${w.shift()} ` : '';
  // A profile of two words is printed without quotes: "allow Nginx Full".
  const [act, ...rest] = w;
  const simple = rest.length > 1 && !/^(in|out|from|to|on|log|log-all|proto|\d)/.test(rest[0]);
  return `${route}delete ${[act, ...(simple ? [rest.join(' ')] : rest)].map(shq).join(' ')}`;
}

export function stepsScript(fw: Firewall, steps: Step[]): string {
  const dels = steps.flatMap((s) => ('del' in s ? [s.del] : []));
  const out = [
    HEAD,
    'run() { o=$(ufw "$@" 2>&1) || { printf "%s\\n" "$o" >&2; exit 1; }; }',
    // "prepend" came with ufw 0.36.
    'top() { ufw prepend "$@" >/dev/null 2>&1 || ufw insert 1 "$@" >/dev/null 2>&1 || run "$@"; }',
  ];
  if (fw.active)
    // Higher numbers first: deleting a rule renumbers the ones after it.
    for (const n of dels.map((r) => r.num).sort((a, b) => b - a))
      out.push(`run --force delete ${n}`);
  else for (const s of new Set(dels.map((r) => r.spec!))) out.push(`run ${deleteSpec(s)}`);
  for (const s of steps) if ('add' in s) out.push(`${s.top ? 'top' : 'run'} ${addArgs(s.add)}`);
  return out.join('\n');
}

export type Me = { ip: string; port: number };

/** Throws when the app could not log in again after the change. */
export function checkAccess(before: Firewall, after: Firewall, me: Me, canKeep = false) {
  if (!after.active || admits(after, me.ip, me.port)) return;
  // It gets in some other way already (a rule ufw doesn't show): nothing to lose.
  if (before.active && !admits(before, me.ip, me.port)) return;
  throw new LockoutError(
    tr(
      `Порт SSH ${me.port} закроется${me.ip ? ' для вашего текущего адреса' : ''}, и приложение не сможет подключиться.${canKeep ? '' : ' Сначала добавьте другое правило, которое его разрешает.'}`,
      `SSH port ${me.port} would close${me.ip ? ' for your current address' : ''} and the app couldn’t connect.${canKeep ? '' : ' Add another rule that allows it first.'}`,
    ),
    canKeep,
  );
}

/** A change about other ports too makes sense without SSH; one about SSH alone doesn't. */
export const canKeepSsh = (steps: Step[], ssh: number) =>
  steps.some((s) => {
    const to = 'add' in s ? (s.add.action === 'deny' ? target(s.add) : null) : s.del.to;
    if (to === null) return false;
    const ranges = targetPorts(to)?.ranges;
    return !ranges || ranges.some(([a, b]) => a !== ssh || b !== ssh);
  });

export const keepingSsh = (fw: Firewall, steps: Step[], ssh: number) =>
  onTop(fw, steps, { action: 'allow', port: String(ssh), proto: 'tcp' });

async function readNow(server: Server): Promise<{ fw: Firewall; me: Me }> {
  const [r, conn] = await Promise.all([
    runShell(server, UFW_COMMAND, { root: true }),
    // Without sudo: it drops the variable.
    runShell(server, 'echo "conn=$SSH_CONNECTION"'),
  ]);
  if (r.exitCode) throw new Error(r.stderr.trim() || tr('ufw не отвечает', 'ufw doesn’t answer'));
  const [ip = '', , , port] = (conn.stdout.match(/conn=(.*)/)?.[1] ?? '')
    .replace(/::ffff:/g, '')
    .trim()
    .split(' ');
  return { fw: parseUfw(r.stdout), me: { ip, port: Number(port) || server.port } };
}

async function sh(server: Server, script: string) {
  const r = await runShell(server, script, { root: true });
  if (r.exitCode)
    throw new Error(
      (r.stderr || r.stdout).trim().replace(/^ERROR: /gm, '') || `ufw: ${r.exitCode}`,
    );
}

/** Reads the rules anew, plans the change, makes sure the app keeps its access, applies. */
export async function changeUfw(
  server: Server,
  plan: (fw: Firewall) => Step[],
  keepSsh = false,
): Promise<true> {
  const { fw, me } = await readNow(server);
  const wanted = plan(fw);
  if (!wanted.length) return true;
  const steps = keepSsh ? keepingSsh(fw, wanted, me.port) : wanted;
  checkAccess(fw, simulate(fw, steps), me, !keepSsh && canKeepSsh(wanted, me.port));
  const go = () => sh(server, stepsScript(fw, steps));
  await (fw.active ? withAccess(server, go) : go());
  return true;
}

export async function enableUfw(server: Server, platform?: ServerPlatform) {
  const { fw, me } = await readNow(server);
  const steps = admits(on(fw), me.ip, me.port) ? [] : planOpen(fw, me.port, 'tcp');
  checkAccess(fw, on(simulate(fw, steps)), me);
  const script = [
    stepsScript(fw, steps),
    'run --force enable',
    // Arch and Alpine don't start ufw at boot until its service is enabled.
    `{ ${svc(platform, 'enable', 'ufw')}; } >/dev/null 2>&1 || true`,
  ].join('\n');
  await withAccess(server, () => sh(server, script));
}

export const disableUfw = (server: Server) =>
  sh(server, [stepsScript({ rules: [] } as never, []), 'run disable'].join('\n'));

/** Everything without a rule of its own closes. */
export async function denyByDefault(server: Server) {
  const { fw, me } = await readNow(server);
  const after = { ...fw, defaultIncoming: 'deny' };
  const steps = admits(on(after), me.ip, me.port) ? [] : planOpen(after, me.port, 'tcp');
  const script = [stepsScript(fw, steps), 'run default deny incoming'].join('\n');
  await withAccess(server, () => sh(server, script));
}
