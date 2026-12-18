import { Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Linking } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { showSheet, type SheetOption } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  deactivateAllPlugins,
  detailsCommand,
  extensionAction,
  fetchVulns,
  parseDetails,
  updateSite,
  type ExtAction,
  type Vuln,
  type WpPlugin,
} from '@/lib/wp';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';

const COLORS = { active: '#34C759', inactive: '#8E8E93', parent: '#0A84FF', vuln: '#FF3B30' };

/** Plugins or themes of a site: on/off, update, auto-update, delete, known vulnerabilities. */
export default function WpExtScreen() {
  const { id, path, kind } = useLocalSearchParams<{
    id: string;
    path: string;
    kind: 'plugin' | 'theme';
  }>();
  const q = useShellQuery(id, path ? detailsCommand(path) : null, (r) => parseDetails(r.stdout), {
    root: true,
  });
  const list = (kind === 'theme' ? q.data?.themes : q.data?.plugins) ?? [];
  const [vulns, setVulns] = useState<Record<string, Vuln[]>>({});
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);

  // Known vulnerabilities for the installed versions (wpvulnerability.net).
  const key = list.map((p) => `${p.name}@${p.version}`).join(',');
  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    void (async () => {
      const found: Record<string, Vuln[]> = {};
      for (const item of key.split(',')) {
        const [name, version] = item.split('@');
        try {
          const v = await fetchVulns(kind, name, version);
          if (v.length) found[name] = v;
        } catch {
          // offline or the service is down: no badge
        }
      }
      if (!cancelled) setVulns(found);
    })();
    return () => {
      cancelled = true;
    };
  }, [key, kind]);

  const act = async (p: WpPlugin, a: ExtAction) => {
    const s = getServer(id);
    if (!s) return;
    if (
      a === 'delete' &&
      !(await confirmAction(
        tr(`Удалить ${p.title}?`, `Delete ${p.title}?`),
        tr(
          'Файлы будут удалены с сервера. Настройки в базе могут остаться.',
          'Files are removed from the server. Settings in the database may stay.',
        ),
        tr('Удалить', 'Delete'),
      ))
    )
      return;
    setBusy(p.name);
    try {
      await extensionAction(s, path, kind, p.name, a);
      q.refresh();
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const update = async (p: WpPlugin) => {
    const s = getServer(id);
    if (!s) return;
    setBusy(p.name);
    setJob(null);
    try {
      await updateSite(
        s,
        path,
        kind === 'theme'
          ? { core: false, plugins: [], themes: [p.name] }
          : { core: false, plugins: [p.name], themes: [] },
        setJob,
      );
      q.refresh();
    } catch (e) {
      notify(
        tr('Обновление не удалось', 'Update failed'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
    }
  };

  const menu = (p: WpPlugin) => {
    const v = vulns[p.name] ?? [];
    const opts: SheetOption[] = [];
    if (p.update)
      opts.push({
        text: tr(`Обновить до ${p.updateVersion}`, `Update to ${p.updateVersion}`),
        run: () => void update(p),
      });
    if (kind === 'plugin')
      opts.push(
        p.status === 'active'
          ? { text: tr('Выключить', 'Deactivate'), run: () => void act(p, 'deactivate') }
          : { text: tr('Включить', 'Activate'), run: () => void act(p, 'activate') },
      );
    else if (p.status !== 'active')
      opts.push({ text: tr('Сделать активной', 'Activate'), run: () => void act(p, 'activate') });
    opts.push(
      p.autoUpdate
        ? {
            text: tr('Выключить автообновление', 'Turn auto-update off'),
            run: () => void act(p, 'auto-off'),
          }
        : {
            text: tr('Включить автообновление', 'Turn auto-update on'),
            run: () => void act(p, 'auto-on'),
          },
    );
    for (const x of v.slice(0, 3))
      if (x.link)
        opts.push({ text: `⚠︎ ${x.title.slice(0, 60)}`, run: () => void Linking.openURL(x.link) });
    if (p.status !== 'active')
      opts.push({
        text: tr('Удалить', 'Delete'),
        destructive: true,
        run: () => void act(p, 'delete'),
      });
    showSheet(
      p.title,
      [
        `${p.name} ${p.version}`,
        v.length
          ? tr(
              `Известных уязвимостей в этой версии: ${v.length}`,
              `Known vulnerabilities in this version: ${v.length}`,
            )
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
      opts,
    );
  };

  const disableAll = async () => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr('Выключить все плагины?', 'Deactivate all plugins?'),
        tr(
          'Спасение «белого экрана»: сайт заработает без плагинов, потом их можно включать по одному и найти виновника.',
          'White-screen rescue: the site runs without plugins, then turn them on one by one to find the culprit.',
        ),
        tr('Выключить все', 'Deactivate all'),
      ))
    )
      return;
    setBusy('all');
    try {
      await deactivateAllPlugins(s, path);
      q.refresh();
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const color = (p: WpPlugin) =>
    vulns[p.name]?.length
      ? COLORS.vuln
      : p.status === 'active'
        ? COLORS.active
        : p.status === 'parent'
          ? COLORS.parent
          : COLORS.inactive;
  const icon =
    kind === 'theme'
      ? ({ ios: 'paintbrush.fill', android: 'palette', web: 'palette' } as const)
      : ({ ios: 'puzzlepiece.extension.fill', android: 'extension', web: 'extension' } as const);
  const vulnCount = Object.keys(vulns).length;

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen
        options={{ title: kind === 'theme' ? tr('Темы', 'Themes') : tr('Плагины', 'Plugins') }}
      />
      {q.loading && !q.data && <ScreenSkeleton sections={[6]} />}
      <ErrorText error={q.error} />
      {q.data && (
        <ListSection
          header={`${list.length}`}
          footer={
            vulnCount
              ? tr(
                  `С известными уязвимостями: ${vulnCount} (данные wpvulnerability.net). Обновите или удалите их.`,
                  `With known vulnerabilities: ${vulnCount} (data: wpvulnerability.net). Update or remove them.`,
                )
              : tr(
                  'Уязвимости сверяются с базой wpvulnerability.net.',
                  'Vulnerabilities are checked against wpvulnerability.net.',
                )
          }>
          {list.map((p) => (
            <ListRow
              key={p.name}
              icon={icon}
              iconColor={color(p)}
              title={p.title}
              subtitle={[
                p.version,
                p.status === 'active'
                  ? tr('активен', 'active')
                  : p.status === 'parent'
                    ? tr('родительская', 'parent')
                    : tr('выключен', 'inactive'),
                p.update ? tr(`есть ${p.updateVersion}`, `${p.updateVersion} available`) : '',
                p.autoUpdate ? tr('автообновление', 'auto-update') : '',
                vulns[p.name]?.length
                  ? tr(
                      `уязвимостей: ${vulns[p.name].length}`,
                      `vulnerabilities: ${vulns[p.name].length}`,
                    )
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')}
              onPress={busy ? undefined : () => menu(p)}
              right={busy === p.name ? <ActivityIndicator /> : undefined}
            />
          ))}
        </ListSection>
      )}
      {kind === 'plugin' && q.data && list.some((p) => p.status === 'active') && (
        <ListSection>
          <ListRow
            icon={{
              ios: 'power.circle.fill',
              android: 'power_settings_new',
              web: 'power_settings_new',
            }}
            iconColor="#FF3B30"
            title={tr('Выключить все плагины', 'Deactivate all plugins')}
            subtitle={tr('Если сайт показывает белый экран', 'When the site shows a white screen')}
            onPress={busy ? undefined : disableAll}
            right={busy === 'all' ? <ActivityIndicator /> : undefined}
          />
        </ListSection>
      )}
      {job && <JobLog title={tr('Обновление', 'Update')} job={job} running={!!busy} />}
    </Screen>
  );
}
