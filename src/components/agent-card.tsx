import { useEffect, useState } from 'react';
import { StyleSheet } from 'react-native';

import { Button } from '@/components/button';
import { ThemedText } from '@/components/themed-text';
import { Badge, Card, ErrorText, Row, confirmAction } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { AGENT_REPO, agentStatus, installAgent, type AgentStatus } from '@/lib/agent';
import type { Server } from '@/lib/servers';
import { usePrivacy } from '@/lib/privacy';

/** Shows whether smagent is on the server and installs/updates it from GitHub. */
export function AgentCard({ server, onChange }: { server: Server; onChange?: (s: AgentStatus) => void }) {
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string | null>(null);
  const privacy = usePrivacy();
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    agentStatus(server).then(
      (s) => {
        if (cancelled) return;
        setStatus(s);
        setError(null);
        onChange?.(s);
      },
      (e) => !cancelled && setError(e),
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [server.id, nonce]);

  const install = async (uninstall = false) => {
    if (uninstall && !(await confirmAction('Удалить агент?', 'Сервис smagent, бинарник и правила алертов будут удалены.', 'Удалить'))) {
      return;
    }
    setBusy(true);
    setError(null);
    setLog(null);
    try {
      setLog(await installAgent(server, uninstall));
      setNonce((n) => n + 1);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <Row style={styles.header}>
        <ThemedText type="smallBold">Агент smagent</ThemedText>
        {status == null ? (
          <Badge label="проверка…" tone="muted" />
        ) : status.installed ? (
          <Badge label={`v${status.version}`} tone="success" />
        ) : (
          <Badge label="не установлен" tone="warning" />
        )}
      </Row>
      {status && !status.installed && (
        <ThemedText type="small" themeColor="textSecondary">
          Агент даёт управление Docker, файрволом, swap и сервисами, а также алерты 24/7. Он
          скачивается из релизов github.com/{AGENT_REPO} и ставится как systemd-сервис.
        </ThemedText>
      )}
      <ErrorText error={error} />
      {log && (
        <ThemedText type="code" themeColor="textSecondary" numberOfLines={8} selectable>
          {privacy.text(log)}
        </ThemedText>
      )}
      <Row style={styles.actions}>
        {status?.installed ? (
          <>
            <Button title="Обновить" variant="secondary" loading={busy} onPress={() => install()} />
            <Button title="Удалить" variant="secondary" disabled={busy} onPress={() => install(true)} />
          </>
        ) : (
          <Button title="Установить агент" loading={busy} disabled={status == null} onPress={() => install()} />
        )}
      </Row>
    </Card>
  );
}

const styles = StyleSheet.create({
  header: { justifyContent: 'space-between' },
  actions: { flexWrap: 'wrap', marginTop: Spacing.one },
});
