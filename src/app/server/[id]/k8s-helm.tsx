import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, Input, notify } from '@/components/ui';
import { ScreenSkeleton, skeletonRows } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { showSheet } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import {
  helmHistoryCommand,
  helmListCommand,
  helmRollback,
  helmUninstall,
  helmUpgrade,
  installHelm,
  uninstallHelm,
  kubeSelection,
  parseHelmHistory,
  parseHelmList,
  STATUS_COLOR,
  type HelmRelease,
} from '@/lib/k8s';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

const statusColor = (s: string) =>
  s === 'deployed'
    ? STATUS_COLOR.ok
    : s.startsWith('pending')
      ? STATUS_COLOR.warn
      : s === 'superseded'
        ? STATUS_COLOR.muted
        : STATUS_COLOR.bad;

/** Helm releases: history, roll back, upgrade with the same values. */
export default function KubeHelmScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { context, ns } = kubeSelection(id);
  const q = useShellQuery(id, helmListCommand(context), (r) => parseHelmList(r.stdout), {
    root: true,
  });
  const [open, setOpen] = useState<HelmRelease | null>(null);
  const hist = useShellQuery(
    id,
    open ? helmHistoryCommand(context, open.ns, open.name) : null,
    (r) => parseHelmHistory(r.stdout),
    { root: true },
  );
  const [chart, setChart] = useState('');
  const [version, setVersion] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');

  const releases = (q.data ?? []).filter((r) => !ns || r.ns === ns);

  const select = (r: HelmRelease) => {
    if (open?.name === r.name && open.ns === r.ns) return setOpen(null);
    setOpen(r);
    setChart('');
    setVersion('');
    setRepoUrl('');
    setJob(null);
  };

  const install = async () => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr('Установить Helm?', 'Install Helm?'),
        tr(
          'Официальный скрипт get-helm-3 положит helm в /usr/local/bin.',
          'The official get-helm-3 script puts helm into /usr/local/bin.',
        ),
        tr('Установить', 'Install'),
        false,
      ))
    )
      return;
    setBusy('install');
    try {
      await installHelm(s, setJob);
      q.refresh();
    } catch (e) {
      notify(
        tr('Helm не установлен', 'Helm not installed'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
    }
  };

  const removeRelease = async () => {
    const s = getServer(id);
    if (!s || !open) return;
    if (
      !(await confirmAction(
        tr(`Удалить релиз ${open.name}?`, `Uninstall release ${open.name}?`),
        tr(
          `helm uninstall удалит всё, что поставил чарт ${open.chart}, в пространстве ${open.ns}. Тома (PVC) обычно остаются — их удаляют отдельно.`,
          `helm uninstall removes everything chart ${open.chart} created in namespace ${open.ns}. Volumes (PVCs) usually stay and are removed separately.`,
        ),
        tr('Удалить', 'Uninstall'),
      ))
    )
      return;
    setBusy('rm-release');
    try {
      await helmUninstall(s, context, open.ns, open.name);
      setOpen(null);
      q.refresh();
    } catch (e) {
      notify(
        tr('Не удалось удалить', 'Uninstall failed'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
    }
  };

  const removeHelm = () => {
    const s = getServer(id);
    if (!s) return;
    const go = async (withData: boolean) => {
      setBusy('rm-helm');
      try {
        await uninstallHelm(s, withData);
        q.refresh();
      } catch (e) {
        notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(null);
      }
    };
    showSheet(
      tr('Удалить Helm?', 'Remove Helm?'),
      tr(
        'Релизы в кластере продолжат работать, но управлять ими отсюда будет нельзя, пока Helm не поставите снова.',
        'Releases in the cluster keep running, but you cannot manage them here until Helm is installed again.',
      ),
      [
        {
          text: tr('Удалить helm и его репозитории', 'Remove helm and its repositories'),
          destructive: true,
          run: () => go(true),
        },
        { text: tr('Удалить только helm', 'Remove only helm'), run: () => go(false) },
      ],
    );
  };

  const rollback = async (rev: number) => {
    const s = getServer(id);
    if (!s || !open) return;
    if (
      !(await confirmAction(
        tr(`Откатить ${open.name} к #${rev}?`, `Roll ${open.name} back to #${rev}?`),
        tr(
          'Helm вернёт манифесты и values этой ревизии.',
          'Helm restores the manifests and values of that revision.',
        ),
        tr('Откатить', 'Roll back'),
      ))
    )
      return;
    setBusy(`rb${rev}`);
    try {
      await helmRollback(s, context, open.ns, open.name, rev);
      q.refresh();
      hist.refresh();
    } catch (e) {
      notify(tr('Откат не удался', 'Rollback failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const upgrade = async () => {
    const s = getServer(id);
    if (!s || !open) return;
    const c = chart.trim();
    if (
      !(await confirmAction(
        tr(`Обновить ${open.name}?`, `Upgrade ${open.name}?`),
        tr(
          `helm upgrade ${open.name} ${c}${version ? ` --version ${version}` : ''}. Ваши values сохранятся, новые параметры чарта получат значения по умолчанию; при ошибке можно откатиться.`,
          `helm upgrade ${open.name} ${c}${version ? ` --version ${version}` : ''}. Your values are kept, new chart parameters get their defaults; you can roll back on failure.`,
        ),
        tr('Обновить', 'Upgrade'),
        false,
      ))
    )
      return;
    setBusy('upgrade');
    setJob(null);
    try {
      await helmUpgrade(
        s,
        context,
        {
          ns: open.ns,
          name: open.name,
          chart: c,
          version: version.trim() || undefined,
          repoUrl: repoUrl.trim() || undefined,
        },
        setJob,
      );
      q.refresh();
      hist.refresh();
    } catch (e) {
      notify(
        tr('Обновление не удалось', 'Upgrade failed'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: 'Helm' }} />
      {q.loading && q.data === null && !q.error && <ScreenSkeleton sections={[5]} />}
      <ErrorText error={q.error} />
      {!q.loading && !q.error && q.data === null && (
        <ListSection
          header={tr('Helm не установлен', 'Helm is not installed')}
          footer={tr(
            'Helm — менеджер пакетов для Kubernetes.',
            'Helm is the package manager for Kubernetes.',
          )}>
          <ListRow
            icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
            iconColor="#0F1689"
            title={tr('Установить Helm', 'Install Helm')}
            onPress={busy ? undefined : install}
            right={busy === 'install' ? <ActivityIndicator /> : undefined}
          />
        </ListSection>
      )}

      {q.data && (
        <ListSection header={tr(`Релизы · ${releases.length}`, `Releases · ${releases.length}`)}>
          {releases.map((r) => (
            <ListRow
              key={`${r.ns}/${r.name}`}
              icon={{ ios: 'helm', android: 'sailing', web: 'sailing' }}
              iconColor={statusColor(r.status)}
              title={r.name}
              subtitle={[
                ns ? '' : r.ns,
                r.chart,
                r.appVersion ? `app ${r.appVersion}` : '',
                r.managed ? tr('управляет k3s', 'managed by k3s') : '',
                r.status,
                `#${r.revision}`,
              ]
                .filter(Boolean)
                .join(' · ')}
              onPress={() => select(r)}
              right={
                open?.name === r.name && open.ns === r.ns ? <ThemedText>▾</ThemedText> : undefined
              }
            />
          ))}
        </ListSection>
      )}
      {q.data && releases.length === 0 && (
        <ThemedText themeColor="textSecondary" style={styles.center}>
          {tr('Релизов нет', 'No releases')}
        </ThemedText>
      )}

      {open && (
        <>
          <ListSection header={tr(`История · ${open.name}`, `History · ${open.name}`)}>
            {hist.loading && !hist.data && skeletonRows(3, { icon: false })}
            {(hist.data ?? []).map((h, i) => (
              <ListRow
                key={h.revision}
                icon={{
                  ios: i === 0 ? 'checkmark.circle.fill' : 'clock',
                  android: i === 0 ? 'check_circle' : 'history',
                  web: i === 0 ? 'check_circle' : 'history',
                }}
                iconColor={statusColor(h.status)}
                title={`#${h.revision} · ${h.chart}`}
                subtitle={`${h.status} · ${h.updated.slice(0, 16).replace('T', ' ')}${h.description ? ` · ${h.description}` : ''}`}
                onPress={i === 0 || busy ? undefined : () => rollback(h.revision)}
                right={
                  busy === `rb${h.revision}` ? (
                    <ActivityIndicator />
                  ) : i ? (
                    <ThemedText type="small">{tr('откатить', 'roll back')}</ThemedText>
                  ) : undefined
                }
              />
            ))}
          </ListSection>
          <ErrorText error={hist.error} />

          {open.managed && (
            <ThemedText type="small" themeColor="textSecondary" style={styles.note}>
              {tr(
                `Этот релиз поставил сам k3s (ресурс HelmChart ${open.name}). Обновлять или удалять его через helm бесполезно — k3s вернёт как было. Настройки меняют через HelmChartConfig (кнопка «Применить манифест»), отключают — флагом --disable при установке k3s.`,
                `k3s itself installed this release (HelmChart ${open.name}). Upgrading or uninstalling it with helm is pointless — k3s puts it back. Change settings with a HelmChartConfig (Apply a manifest), turn it off with --disable when installing k3s.`,
              )}
            </ThemedText>
          )}
          {!open.managed && (
            <>
              <ListSection
                header={tr('Обновить', 'Upgrade')}
                footer={tr(
                  `Сейчас: ${open.chart}. Укажите чарт как репозиторий/имя (например bitnami/redis) или oci://… Если репозитория на сервере нет, добавьте его адрес.`,
                  `Now: ${open.chart}. Give the chart as repo/name (e.g. bitnami/redis) or oci://… If the server lacks the repo, add its URL.`,
                )}>
                <View style={styles.form}>
                  <Input
                    value={chart}
                    onChangeText={setChart}
                    placeholder={tr('репозиторий/чарт или oci://…', 'repo/chart or oci://…')}
                  />
                  <Input
                    value={version}
                    onChangeText={setVersion}
                    placeholder={tr(
                      'Версия чарта (пусто — последняя)',
                      'Chart version (empty: latest)',
                    )}
                  />
                  <Input
                    value={repoUrl}
                    onChangeText={setRepoUrl}
                    placeholder={tr(
                      'Адрес репозитория (необязательно)',
                      'Repository URL (optional)',
                    )}
                    keyboardType="url"
                  />
                  <Button
                    title={tr('Обновить', 'Upgrade')}
                    loading={busy === 'upgrade'}
                    disabled={!chart.trim() || !!busy}
                    onPress={upgrade}
                  />
                </View>
              </ListSection>
              <ListSection>
                <ListRow
                  icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
                  iconColor="#FF3B30"
                  title={tr(`Удалить релиз ${open.name}`, `Uninstall release ${open.name}`)}
                  titleColor="#FF3B30"
                  onPress={busy ? undefined : removeRelease}
                  right={busy === 'rm-release' ? <ActivityIndicator /> : undefined}
                />
              </ListSection>
            </>
          )}
        </>
      )}

      {q.data && !open && (
        <ListSection>
          <ListRow
            icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
            iconColor="#FF3B30"
            title={tr('Удалить Helm с сервера', 'Remove Helm from the server')}
            titleColor="#FF3B30"
            onPress={busy ? undefined : removeHelm}
            right={busy === 'rm-helm' ? <ActivityIndicator /> : undefined}
          />
        </ListSection>
      )}

      {(job || busy === 'install' || busy === 'upgrade') && (
        <JobLog title="Helm" job={job} running={busy === 'install' || busy === 'upgrade'} />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  center: { textAlign: 'center', marginTop: Spacing.four },
  form: { padding: Spacing.three, gap: Spacing.two },
  note: { marginHorizontal: Spacing.three, marginBottom: Spacing.three },
});
