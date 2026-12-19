/**
 * iptables / ip6tables: reading every rule, the app's own rules and deleting other people's.
 *
 * Own rules live in /etc/servermonitor/rules and are put into chains of their own (SM-RULES
 * before everything else in INPUT, SM-DOCKER in DOCKER-USER for the ports Docker publishes),
 * so ufw and Docker don't wipe them and they come back at boot.
 *
 * Every change undoes itself on the server in a minute unless the app has logged in anew:
 * a rule that cuts the phone off can't stay.
 */
import { LockoutError } from './access-guard';
import { logged } from './action-log';
import { runShell, shq } from './agent';
import { atBootCommand } from './blocked';
import { validIp } from './fail2ban';
import type { Exposure } from './firewall';
import { tr } from './i18n';
import { inSubnet } from './ip';
import { verifyLogin } from './security';
import { getServer, type Server } from './servers';

const DIR = '/etc/servermonitor';
const SBIN = 'PATH=$PATH:/usr/sbin:/sbin:/usr/local/sbin; export PATH';

// ---------- the app's own rules ----------

export type OwnRule = {
  action: 'allow' | 'deny';
  proto: 'tcp' | 'udp' | 'all';
  /** "80", "8000:8100" or '' = any. */
  port: string;
  /** Address or subnet, '' = anyone. */
  from: string;
};

export const ruleKey = (r: OwnRule) => `${r.proto} ${r.port || '-'} ${r.from || '-'}`;
const ruleLine = (r: OwnRule) => `${r.action} ${ruleKey(r)}`;

export function parseOwnRule(line: string): OwnRule | null {
  const [action, proto, port = '-', from = '-'] = line.trim().split(/\s+/);
  if ((action !== 'allow' && action !== 'deny') || !/^(tcp|udp|all)$/.test(proto ?? ''))
    return null;
  return {
    action,
    proto: proto as OwnRule['proto'],
    port: port === '-' ? '' : port,
    from: from === '-' ? '' : from,
  };
}

/** What was typed into the form → a rule, or why it can't be one. */
export function buildRule(d: OwnRule): OwnRule {
  const port = d.port.replace(/\s+/g, '').replace('-', ':');
  const from = d.from.trim();
  if (port) {
    const [a, b = a] = port.split(':').map(Number);
    if (!/^\d{1,5}(:\d{1,5})?$/.test(port) || a < 1 || b > 65535 || a > b)
      throw new Error(
        tr('Порт: число или диапазон, например 8000-8100', 'Port: a number or a range, 8000-8100'),
      );
  }
  if (from && !validIp(from))
    throw new Error(
      tr('Адрес: IP или подсеть, например 203.0.113.0/24', 'Address: an IP or a subnet'),
    );
  if (!port && (!from || /\/0$/.test(from)))
    throw new Error(
      tr('Укажите порт или адрес, иначе правило коснётся всех.', 'Enter a port or an address.'),
    );
  return { action: d.action, proto: d.proto, port, from: /\/0$/.test(from) ? '' : from };
}

/** Exceptions for an address go before the rules for everyone, "allow" before "deny". */
export function orderRules(rules: OwnRule[]): OwnRule[] {
  const rank = (r: OwnRule) => (r.from ? 0 : 2) + (r.action === 'allow' ? 0 : 1);
  return rules
    .map((r, i) => ({ r, i }))
    .sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i)
    .map((x) => x.r);
}

/** Same port and address: the new rule replaces the old one. */
export const addOwnRule = (rules: OwnRule[], r: OwnRule) =>
  orderRules([...rules.filter((x) => ruleKey(x) !== ruleKey(r)), r]);

/** Throws when the rules would close the port the app comes through. `conn` = $SSH_CONNECTION. */
export function checkLockout(rules: OwnRule[], conn: string, port: number) {
  const [me = '', , , sport] = conn.replace(/::ffff:/g, '').split(' ');
  const ssh = Number(sport) || port;
  const covers = (r: OwnRule) => {
    if (r.proto === 'udp') return false;
    const [a, b = a] = r.port.split(':').map(Number);
    return !r.port || (ssh >= a && ssh <= b);
  };
  if (rules.find((r) => !r.from && covers(r))?.action === 'deny')
    throw new LockoutError(
      tr(
        `Порт ${ssh} закроется, а через него приложение входит на сервер. Адрес телефона меняется, поэтому исключения для него мало.`,
        `Port ${ssh} would close, and the app logs in through it. The phone's address changes, so an exception for it is not enough.`,
      ),
      // A rule for other ports too makes sense without SSH; one for SSH alone doesn't.
      !rules.some((r) => r.action === 'deny' && !r.from && r.port === String(ssh)),
    );
  const first = rules.find((r) => covers(r) && (!r.from || inSubnet(me, r.from)));
  if (first?.action === 'deny')
    throw new LockoutError(
      tr(
        'Правило закрывает адрес, с которого сейчас подключено приложение.',
        'The rule covers the address the app is connected from.',
      ),
      false,
    );
}

/** Prints the app's own rules, one per line. */
export const OWN_RULES_COMMAND = `cat ${DIR}/rules 2>/dev/null; echo __RULES_OK__`;
export const parseOwnRules = (stdout: string) =>
  stdout
    .replace(/\r/g, '')
    .split('\n')
    .map(parseOwnRule)
    .filter((r): r is OwnRule => !!r);

/**
 * The app's own rules stand before ufw and work for Docker's ports too: what is left of the
 * verdict `base` with them.
 */
export function withOwnRules(
  base: Exposure,
  p: { proto: string; port: number },
  rules: OwnRule[],
): Exposure {
  if (base === 'local' || base === 'private') return base;
  const proto = p.proto.replace(/6$/, '');
  let some = false;
  for (const r of rules) {
    if (r.proto !== 'all' && r.proto !== proto) continue;
    const [a, b = a] = r.port.split(':').map(Number);
    if (r.port && (p.port < a || p.port > b)) continue;
    if (r.from) some ||= r.action === 'allow';
    else if (r.action === 'deny') return some ? 'restricted' : 'blocked';
    else return base === 'docker' || base === 'open' ? base : 'allowed';
  }
  return some && base === 'blocked' ? 'restricted' : base;
}

/** Applies the list ($1 = its folder). Also run at boot. */
export const RULES_SCRIPT = String.raw`#!/bin/sh
# Managed by ServerMonitor: the rules from the file "rules" (action proto port source).
${SBIN}
D="$1"; [ -n "$D" ] || D=${DIR}
command -v iptables >/dev/null 2>&1 || { echo __NOFW__; exit 3; }
rc=0
for x in iptables ip6tables; do
  command -v $x >/dev/null 2>&1 || continue
  if [ $x = iptables ]; then other='*:*'; else other='*.*'; fi
  if [ ! -s "$D/rules" ]; then
    $x -w -D INPUT -j SM-RULES 2>/dev/null; $x -w -D DOCKER-USER -j SM-DOCKER 2>/dev/null
    for c in SM-RULES SM-DOCKER; do $x -w -F $c 2>/dev/null && $x -w -X $c; done
    continue
  fi
  if ! $x -w -N SM-RULES 2>/dev/null && ! $x -w -F SM-RULES 2>/dev/null; then
    [ $x = ip6tables ] || rc=1
    continue
  fi
  docker=
  if $x -w -S DOCKER-USER >/dev/null 2>&1; then
    docker=1
    $x -w -N SM-DOCKER 2>/dev/null || $x -w -F SM-DOCKER || rc=1
  fi
  $x -w -A SM-RULES -i lo -j RETURN || rc=1
  while read -r act proto port from; do
    case "$act" in allow) j=ACCEPT; d=RETURN ;; deny) j=DROP; d=DROP ;; *) continue ;; esac
    case "$from" in -) s= ;; $other) continue ;; *) s="-s $from" ;; esac
    protos=$proto
    if [ "$proto" = all ]; then if [ "$port" = - ]; then protos=any; else protos='tcp udp'; fi; fi
    for p in $protos; do
      if [ $p = any ]; then m=; else m="-p $p"; fi
      n=$m
      if [ "$port" != - ]; then n="$m --ctorigdstport $port"; m="$m --dport $port"; fi
      $x -w -A SM-RULES $s $m -j $j || rc=1
      # Docker has already rewritten the port here: the original one is what people type.
      [ -z "$docker" ] || $x -w -A SM-DOCKER $s -m conntrack --ctstate DNAT --ctdir ORIGINAL $n -j $d || rc=1
    done
  done < "$D/rules"
  $x -w -C INPUT -j SM-RULES 2>/dev/null || $x -w -I INPUT -j SM-RULES || rc=1
  [ -z "$docker" ] || $x -w -C DOCKER-USER -j SM-DOCKER 2>/dev/null || $x -w -I DOCKER-USER -j SM-DOCKER || rc=1
done
exit $rc
`;

// ---------- changes that undo themselves ----------

/** Runs `work`; `undo` follows in a minute unless KEEP comes first. Prints "__DONE__ <token>". */
export function guardedCommand(work: string, undo: string, dir = DIR, seconds = 60) {
  return [
    'export LC_ALL=C',
    SBIN,
    `D=${dir}; umask 077; mkdir -p $D`,
    // Only one at a time: the second one's undo would not know about the first.
    'if [ -f $D/undo.wait ] && [ -n "$(find $D/undo.wait -mmin -2 2>/dev/null)" ]; then echo __WAIT__; exit 0; fi',
    `printf '%s' ${shq(`${SBIN}\nD=${dir}\n${undo}\n`)} > $D/undo.sh`,
    'T="$(date +%s)-$$"; echo "$T" > $D/undo.wait',
    'SS=; command -v setsid >/dev/null 2>&1 && SS=setsid',
    `$SS nohup sh -c 'sleep ${seconds}; [ "$(cat "$1/undo.wait" 2>/dev/null)" = "$2" ] || exit 0; sh "$1/undo.sh"; rm -f "$1/undo.wait"' sm "$D" "$T" >/dev/null 2>&1 </dev/null &`,
    'work() {',
    work,
    '}',
    'if work > $D/undo.log 2>&1; then cat $D/undo.log; echo "__DONE__ $T"; else sh $D/undo.sh >/dev/null 2>&1; rm -f $D/undo.wait; cat $D/undo.log; fi',
    'rm -f $D/undo.log',
  ].join('\n');
}

const KEEP = (token: string) =>
  `[ "$(cat ${DIR}/undo.wait 2>/dev/null)" = ${shq(token)} ] && rm -f ${DIR}/undo.wait && echo __KEPT__`;
const UNDO_NOW = `sh ${DIR}/undo.sh; rm -f ${DIR}/undo.wait`;

async function guarded(server: Server, work: string, undo: string) {
  const r = await runShell(server, guardedCommand(work, undo), { root: true });
  const out = `${r.stdout}\n${r.stderr}`;
  if (out.includes('__WAIT__'))
    throw new Error(
      tr(
        'Предыдущее изменение ещё проверяется. Повторите через минуту.',
        'The previous change is still being checked. Try again in a minute.',
      ),
    );
  const token = r.stdout.match(/^__DONE__ ([\d-]+)$/m)?.[1];
  if (!token) {
    if (out.includes('__CHANGED__'))
      throw new Error(
        tr(
          'Правила на сервере успели измениться. Список обновлён, попробуйте ещё раз.',
          'The rules on the server have changed meanwhile. The list is reloaded, try again.',
        ),
      );
    throw new Error(
      out.trim().split('\n').slice(-3).join('\n') || tr('Команда не выполнилась', 'Command failed'),
    );
  }
  const reverted = tr(
    'Сервер вернул прежние правила: приложение не успело войти заново и подтвердить, что доступ остался.',
    'The server has put the previous rules back: the app could not log in again to confirm access.',
  );
  try {
    await verifyLogin(getServer(server.id) ?? server);
  } catch {
    // The old connection may still be alive; if not, the server does it by itself.
    await runShell(server, UNDO_NOW, { root: true }).catch(() => {});
    throw new Error(reverted);
  }
  const kept = await runShell(server, KEEP(token), { root: true });
  if (!kept.stdout.includes('__KEPT__')) throw new Error(reverted);
  return r.stdout;
}

/** The whole list is written at once; `before` guards against a change made elsewhere. */
export function saveRulesCommands(rules: OwnRule[]) {
  const text = rules.map((r) => `${ruleLine(r)}\n`).join('');
  return {
    work: [
      'touch $D/rules; cp -p $D/rules $D/rules.prev || return 1',
      `printf '%s' ${shq(RULES_SCRIPT)} > $D/rules.sh || return 1`,
      `printf '%s' ${shq(text)} > $D/rules || return 1`,
      'sh $D/rules.sh $D || return 1',
      atBootCommand('servermonitor-rules', `${DIR}/rules.sh`, 'iptables rules of ServerMonitor'),
      'return 0',
    ].join('\n'),
    undo: 'cat $D/rules.prev > $D/rules; sh $D/rules.sh $D',
  };
}

/** Reads the rules anew, changes them and applies. */
async function changeOwn(server: Server, change: (rules: OwnRule[]) => OwnRule[], keepSsh = false) {
  const [file, conn] = await Promise.all([
    runShell(server, `cat ${DIR}/rules 2>/dev/null; echo __READ__`, { root: true }),
    // Without sudo: it drops the variable.
    runShell(server, 'echo "conn=$SSH_CONNECTION"'),
  ]);
  if (!file.stdout.includes('__READ__'))
    throw new Error(tr('Не удалось прочитать правила', 'Couldn’t read the rules'));
  const now = file.stdout
    .split('\n')
    .map(parseOwnRule)
    .filter((r) => r != null);
  const me = conn.stdout.match(/conn=(.*)/)?.[1]?.trim() ?? '';
  let next = change(now);
  if (keepSsh)
    next = addOwnRule(next, {
      action: 'allow',
      proto: 'tcp',
      port: me.split(' ')[3] || String(server.port),
      from: '',
    });
  checkLockout(next, me, server.port);
  const { work, undo } = saveRulesCommands(next);
  const out = await guarded(server, work, undo);
  return { boot: !/^boot=0$/m.test(out) };
}

export function ruleText(r: OwnRule, mask: (ip: string) => string = (x) => x) {
  const what = r.port
    ? `${tr('порт', 'port')} ${r.port.replace(':', '-')}${r.proto === 'all' ? '' : `/${r.proto}`}`
    : r.proto === 'all'
      ? tr('всё', 'everything')
      : r.proto.toUpperCase();
  const who = r.from ? tr(` для ${mask(r.from)}`, ` for ${mask(r.from)}`) : '';
  return `${r.action === 'allow' ? tr('Разрешить', 'Allow') : tr('Запретить', 'Deny')} ${what}${who}`;
}

export const addRule = (server: Server, r: OwnRule, keepSsh = false) =>
  logged(server, `iptables: ${ruleText(r)}`, () =>
    changeOwn(server, (l) => addOwnRule(l, r), keepSsh),
  );

export const removeRule = (server: Server, r: OwnRule) =>
  logged(
    server,
    tr(`iptables: удалено «${ruleText(r)}»`, `iptables: deleted “${ruleText(r)}”`),
    () => changeOwn(server, (l) => l.filter((x) => ruleLine(x) !== ruleLine(r))),
  );

/** Puts the list back in force after something has cleared the rules. */
export const reapplyRules = (server: Server) => changeOwn(server, (l) => l);

// ---------- everything in the kernel ----------

export type Owner =
  'Docker' | 'ufw' | 'fail2ban' | 'ServerMonitor' | 'Kubernetes' | 'Tailscale' | 'libvirt';

export type IpRule = {
  v: 4 | 6;
  table: 'filter' | 'nat';
  chain: string;
  /** Position in the chain, from 1. */
  num: number;
  /** "-A INPUT -p tcp …" without counters, as `iptables -S` prints it. */
  text: string;
  packets: number;
  /** Who has added it; unset = written by hand or by a script. */
  owner?: Owner;
};

export type Iptables = {
  /** There is no iptables on the server. */
  none: boolean;
  firewalld: boolean;
  own: OwnRule[];
  /** Own rules are in the file but not in force. */
  off: boolean;
  rules: IpRule[];
  /** Default of INPUT by version: ACCEPT or DROP. */
  input: Partial<Record<4 | 6, string>>;
};

export const IPTABLES_COMMAND = `export LC_ALL=C
${SBIN}
if command -v iptables >/dev/null 2>&1; then
  for v in 4 6; do
    if [ $v = 4 ]; then x=iptables; else x=ip6tables; fi
    command -v $x >/dev/null 2>&1 || continue
    for t in filter nat; do $x -w -t $t -v -S 2>/dev/null | head -1500 | sed "s/^/$v $t /"; done
  done
  if [ -s ${DIR}/rules ]; then
    sed 's/^/own /' ${DIR}/rules
    iptables -w -C INPUT -j SM-RULES 2>/dev/null || echo off=1
  fi
  if [ "$(systemctl is-active firewalld 2>/dev/null)" = active ]; then echo fw=firewalld; fi
else echo none=1; fi
echo __IPT_OK__`;

const OWNERS: [RegExp, Owner][] = [
  [/^DOCKER/, 'Docker'],
  [/^ufw6?-/, 'ufw'],
  [/^f2b-/, 'fail2ban'],
  [/^SM-/, 'ServerMonitor'],
  [/^(KUBE|CNI|cali|FLANNEL)/, 'Kubernetes'],
  [/^ts-/, 'Tailscale'],
  [/^LIBVIRT/, 'libvirt'],
];
const chainOwner = (name: string) => OWNERS.find(([re]) => re.test(name))?.[1];

function ruleOwner(chain: string, text: string): Owner | undefined {
  const own = chainOwner(chain) ?? chainOwner(text.match(/ -[jg] (\S+)/)?.[1] ?? '');
  if (own) return own;
  if (/ -[io] (docker\d|br-[0-9a-f]{12}\b)/.test(text)) return 'Docker';
  return undefined;
}

export function parseIptables(r: { stdout: string }): Iptables {
  const out = r.stdout.replace(/\r/g, '');
  if (!out.includes('__IPT_OK__'))
    throw new Error(tr('Сервер не вернул правила', 'The server returned no rules'));
  const res: Iptables = {
    none: /^none=1$/m.test(out),
    firewalld: /^fw=firewalld$/m.test(out),
    off: /^off=1$/m.test(out),
    own: [],
    rules: [],
    input: {},
  };
  const counts = new Map<string, number>();
  for (const line of out.split('\n')) {
    if (line.startsWith('own ')) {
      const own = parseOwnRule(line.slice(4));
      if (own) res.own.push(own);
      continue;
    }
    const m = line.match(/^([46]) (filter|nat) (-[PA]) (\S+) ?(.*)$/);
    if (!m) continue;
    const v = Number(m[1]) as 4 | 6;
    const table = m[2] as IpRule['table'];
    const [, , , kind, chain, rest] = m;
    if (kind === '-P') {
      if (table === 'filter' && chain === 'INPUT') res.input[v] = rest.split(' ')[0];
      continue;
    }
    const key = `${v} ${table} ${chain}`;
    const num = (counts.get(key) ?? 0) + 1;
    counts.set(key, num);
    const packets = Number(rest.match(/(?:^| )-c (\d+) \d+(?= |$)/)?.[1] ?? 0);
    const spec = rest.replace(/(^| )-c \d+ \d+(?= |$)/, '').trim();
    const text = `-A ${chain}${spec ? ` ${spec}` : ''}`;
    res.rules.push({ v, table, chain, num, text, packets, owner: ruleOwner(chain, text) });
  }
  return res;
}

/** A rule in words: what it does and to whom. */
export function describeRule(text: string, mask: (ip: string) => string = (x) => x) {
  const t = text.match(/"(?:\\.|[^"])*"|\S+/g) ?? [];
  const get = (...names: string[]) => {
    const i = t.findIndex((x) => names.includes(x));
    if (i < 0) return '';
    const v = (t[i + 1] ?? '').replace(/^"|"$/g, '');
    return t[i - 1] === '!' ? `${tr('кроме', 'except')} ${v}` : v;
  };
  const ip = (s: string) =>
    s.replace(/[0-9a-f.:]+(\/\d+)?$/i, (x) =>
      mask(x.replace(/^([^:]+)\/32$/, '$1').replace(/\/128$/, '')),
    );
  const target = get('-j', '-g');
  const proto = get('-p');
  const port = get('--dport', '--dports', '--ctorigdstport');
  const what = port
    ? `${tr('порт', 'port')} ${port.replace(/:/g, '-').replace(/,/g, ', ')}${proto ? `/${proto}` : ''}`
    : proto
      ? proto.toUpperCase()
      : tr('всё', 'everything');
  const verb: Record<string, string> = {
    ACCEPT: tr('Разрешить', 'Allow'),
    DROP: tr('Запретить', 'Drop'),
    REJECT: tr('Отклонить', 'Reject'),
    LOG: tr('Писать в журнал', 'Log'),
    DNAT: tr('Перенаправить', 'Forward'),
    REDIRECT: tr('Перенаправить', 'Redirect'),
    MASQUERADE: tr('Подменить адрес', 'Masquerade'),
    SNAT: tr('Подменить адрес', 'Rewrite the source'),
    RETURN: tr('Пропустить дальше', 'Return'),
  };
  const src = get('-s');
  const dst = get('-d');
  const iif = get('-i');
  const oif = get('-o');
  const state = get('--ctstate', '--state');
  const to = get('--to-destination', '--to-ports', '--to-source');
  const comment = get('--comment');
  return {
    title: verb[target] ? `${verb[target]}: ${what}` : `${what} → ${target || '?'}`,
    details: [
      src && tr(`от ${ip(src)}`, `from ${ip(src)}`),
      dst && tr(`на ${ip(dst)}`, `to ${ip(dst)}`),
      to && `→ ${mask(to)}`,
      iif && tr(`входит через ${iif}`, `in via ${iif}`),
      oif && tr(`выходит через ${oif}`, `out via ${oif}`),
      state && state.toLowerCase().replace(/,/g, ', '),
      comment,
    ].filter(Boolean),
    blocks: target === 'DROP' || target === 'REJECT',
    allows: target === 'ACCEPT',
  };
}

/** Deletes a rule by its position, if it is still the same; also from the saved rules. */
export function deleteRuleCommands(r: IpRule) {
  const x = r.v === 4 ? 'iptables' : 'ip6tables';
  const files =
    r.v === 4
      ? '/etc/iptables/rules.v4 /etc/sysconfig/iptables'
      : '/etc/iptables/rules.v6 /etc/sysconfig/ip6tables';
  const insert = r.text.replace(/^-A \S+/, `-I ${r.chain} ${r.num}`);
  return {
    work: [
      `R=${shq(r.text)}; export R`,
      'rm -f $D/saved.prev $D/saved.path $D/deleted',
      `[ "$(${x} -w -t ${r.table} -S ${r.chain} ${r.num} 2>/dev/null)" = "$R" ] || { echo __CHANGED__; return 1; }`,
      `${x} -w -t ${r.table} -D ${r.chain} ${r.num} || return 1`,
      ': > $D/deleted',
      // ENVIRON, not -v: awk would eat the backslashes.
      `for f in ${files}; do`,
      '  [ -f $f ] && grep -Fxq -- "$R" $f || continue',
      '  cp -p $f $D/saved.prev && echo $f > $D/saved.path || return 1',
      `  awk -v t='*${r.table}' '/^\\*/ { on = $0 == t } on && !gone && $0 == ENVIRON["R"] { gone = 1; next } { print }' $D/saved.prev > $f || return 1`,
      '  echo saved=1',
      'done',
      'return 0',
    ].join('\n'),
    undo: [
      // Only what was deleted here: someone else may have removed it on purpose.
      `[ ! -f $D/deleted ] || printf '%s\\n' '*${r.table}' ${shq(insert)} COMMIT | ${x}-restore -w --noflush`,
      'rm -f $D/deleted',
      'if [ -f $D/saved.path ]; then cat $D/saved.prev > "$(cat $D/saved.path)"; fi',
    ].join('\n'),
  };
}

export function deleteRule(server: Server, r: IpRule) {
  return logged(
    server,
    tr(`iptables: удалено ${r.text}`, `iptables: deleted ${r.text}`),
    async () => {
      if (r.owner || !/^[\w.-]+$/.test(r.chain))
        throw new Error(tr('Это правило удалять нельзя', 'This rule can’t be deleted'));
      const { work, undo } = deleteRuleCommands(r);
      await guarded(server, work, undo);
    },
  );
}
