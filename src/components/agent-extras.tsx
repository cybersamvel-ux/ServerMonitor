import { useEffect, useState } from 'react';
import { StyleSheet, Switch, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { confirmAction, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { AGENT_BIN, AgentError, agentAtLeast, runAgent, runShell, shq } from '@/lib/agent';
import { tr } from '@/lib/i18n';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { updateServer, useServer, type Server } from '@/lib/servers';
import { useBusyState } from '@/lib/refresh-tracker';

/** Login names the sudoers/doas rule may contain. */
const SAFE_USER = /^[a-z_][a-z0-9_.-]{0,31}$/;

/**
 * Under the agent card: the agent updating itself on a schedule (0.3.2+),
 * and a sudo rule that lets the login user run only smagent as root.
 */
export function AgentExtras({ server, version }: { server: Server; version: string }) {
  const theme = useTheme();
  const platform = useServerPlatform(server.id);
  const live = useServer(server.id) ?? server;
  const [auto, setAuto] = useState<boolean | null>(null);
  const [busy, setBusy] = useBusyState(false, `AgentExtras.busy:${server.id}`);
  const modern = agentAtLeast(version, '0.3.2');

  useEffect(() => {
    if (!modern || server.host === 'demo') return;
    let cancelled = false;
    runAgent<{ enabled: boolean }>(server, ['autoupdate', 'status'])
      .then((r) => !cancelled && setAuto(r.enabled))
      .catch(() => !cancelled && setAuto(null));
    return () => {
      cancelled = true;
    };
  }, [server, modern]);

  const toggleAuto = async (on: boolean) => {
    setBusy(true);
    try {
      const r = await runAgent<{ enabled: boolean }>(server, ['autoupdate', on ? 'on' : 'off'], {
        root: true,
      });
      setAuto(r.enabled);
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // The limited rule makes sense for a non-root login on Linux/FreeBSD with sudo or doas.
  const canLimit =
    server.host !== 'demo' &&
    server.username !== 'root' &&
    !isWindows(platform) &&
    !!platform?.sudo &&
    SAFE_USER.test(server.username);

  const setLimited = async (on: boolean) => {
    if (
      on &&
      !(await confirmAction(
        tr('Права только для агента', 'Rights for the agent only'),
        tr(
          `Пользователь ${server.username} сможет запускать от root только smagent, без пароля. Для этой настройки сейчас нужен полный sudo; после неё его можно убрать — агент продолжит работать.`,
          `${server.username} will be able to run only smagent as root, without a password. Setting it up needs full sudo now; afterwards you can take full sudo away and the agent keeps working.`,
        ),
        tr('Настроить', 'Set up'),
      ))
    )
      return;
    setBusy(true);
    try {
      await runShell(
        server,
        limitedRuleScript(server.username, platform?.sudo === 'doas' ? 'doas' : 'sudo', on),
        {
          root: true,
        },
      ).then((r) => {
        if (r.exitCode !== 0) throw new Error(r.stderr.trim() || r.stdout.trim());
      });
      updateServer(server.id, { agentSudo: on });
      if (on) {
        // Check the rule really works without a password.
        await runAgent(server, ['autoupdate', 'status'], { root: true }).catch((e) => {
          updateServer(server.id, { agentSudo: false });
          throw e instanceof AgentError ? e : new Error(String(e));
        });
      }
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (!modern && !canLimit) return null;

  return (
    <View style={styles.box}>
      {modern && auto != null && (
        <Row
          title={tr('Автообновление на сервере', 'Auto-update on the server')}
          hint={tr(
            'Раз в сутки агент сам ставит новую версию, только с проверенной подписью',
            'Once a day the agent installs a new version itself, only with a valid signature',
          )}
          value={auto}
          disabled={busy}
          onChange={toggleAuto}
        />
      )}
      {canLimit && (
        <Row
          title={tr('Права только для агента', 'Rights for the agent only')}
          hint={tr(
            `Правило ${platform?.sudo === 'doas' ? 'doas' : 'sudoers'}: ${server.username} запускает от root только smagent`,
            `${platform?.sudo === 'doas' ? 'doas' : 'sudoers'} rule: ${server.username} runs only smagent as root`,
          )}
          value={!!live.agentSudo}
          disabled={busy}
          onChange={setLimited}
        />
      )}
      {busy && (
        <ThemedText style={[styles.hint, { color: theme.textSecondary }]}>
          {tr('Применяю…', 'Applying…')}
        </ThemedText>
      )}
    </View>
  );
}

/**
 * Writes or removes the rule. sudoers is checked with `visudo -c` before it
 * goes live (a broken sudoers file would lock sudo out).
 */
function limitedRuleScript(user: string, tool: 'sudo' | 'doas', on: boolean) {
  if (tool === 'doas') {
    const file = '/etc/doas.d/smagent.conf';
    if (!on) return `rm -f ${file}`;
    const rule = `permit nopass setenv { SMAGENT_LANG } ${user} as root cmd ${AGENT_BIN}`;
    return [
      'mkdir -p /etc/doas.d',
      // Alpine's doas reads /etc/doas.d/*.conf; the rule is checked before it stays.
      `printf '%s\\n' ${shq(rule)} > ${file}`,
      `chmod 0400 ${file}`,
      `if ! doas -C ${file} >/dev/null 2>&1; then rm -f ${file}; echo "doas: invalid rule" >&2; exit 1; fi`,
    ].join('\n');
  }
  const dir =
    '$( [ -d /usr/local/etc/sudoers.d ] && echo /usr/local/etc/sudoers.d || echo /etc/sudoers.d )';
  if (!on) return `rm -f /etc/sudoers.d/smagent /usr/local/etc/sudoers.d/smagent`;
  const body = [
    `# ServerMonitor: ${user} may run only smagent as root`,
    `Defaults!${AGENT_BIN} env_keep += "SMAGENT_LANG"`,
    `${user} ALL=(root) NOPASSWD: ${AGENT_BIN}`,
  ].join('\n');
  return [
    `d=${dir}`,
    'mkdir -p "$d"',
    't=$(mktemp)',
    `printf '%s\\n' ${shq(body)} > "$t"`,
    'chmod 0440 "$t"',
    'if command -v visudo >/dev/null 2>&1 && ! visudo -cf "$t" >/dev/null; then rm -f "$t"; echo "visudo: invalid rule" >&2; exit 1; fi',
    'mv -f "$t" "$d/smagent"',
  ].join('\n');
}

function Row({
  title,
  hint,
  value,
  disabled,
  onChange,
}: {
  title: string;
  hint: string;
  value: boolean;
  disabled: boolean;
  onChange: (v: boolean) => void;
}) {
  const theme = useTheme();
  return (
    <View style={styles.row}>
      <View style={styles.flex}>
        <ThemedText style={styles.title}>{title}</ThemedText>
        <ThemedText style={[styles.hint, { color: theme.textSecondary }]}>{hint}</ThemedText>
      </View>
      <Switch value={value} disabled={disabled} onValueChange={onChange} />
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  flex: { flex: 1 },
  title: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  hint: { fontSize: 12, lineHeight: 16 },
});
