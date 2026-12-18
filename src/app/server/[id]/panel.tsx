import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { PanelInstall } from '@/components/panel-install';
import { openPanelPage } from '@/components/panel-open';
import { Screen } from '@/components/screen';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { tr } from '@/lib/i18n';
import { ADAPTERS, TESTED } from '@/lib/panel-adapters';
import { PANELS_COMMAND, parsePanels, type Panel } from '@/lib/panels';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parsePanels(r.stdout);

/** Hosting panels on the server: login, and what the app can do through each panel's CLI. */
export default function PanelScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const platform = useServerPlatform(id);
  const q = useShellQuery(id, isWindows(platform) ? null : PANELS_COMMAND, parse, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [about, setAbout] = useState<Record<string, string[]>>({});

  const login = async (p: Panel) => {
    const s = getServer(id);
    const a = ADAPTERS[p.id];
    if (!s) return;
    if (!a.login) return openPanelPage(id, p, null);
    setBusy(p.id);
    try {
      openPanelPage(id, p, await a.login(s, p));
    } catch (e) {
      Alert.alert(
        tr('Не удалось получить ссылку входа', 'Couldn’t get a login link'),
        `${e instanceof Error ? e.message : String(e)}\n\n${tr('Откройте панель и войдите паролем.', 'Open the panel and sign in with a password.')}`,
        [
          { text: tr('Отмена', 'Cancel'), style: 'cancel' },
          {
            text: tr('Открыть панель', 'Open the panel'),
            onPress: () => openPanelPage(id, p, null),
          },
        ],
      );
    } finally {
      setBusy(null);
    }
  };

  // License and edition lines, once per panel.
  useEffect(() => {
    const s = getServer(id);
    if (!s) return;
    for (const p of q.data ?? []) {
      const a = ADAPTERS[p.id];
      if (!a.about) continue;
      a.about(s)
        .then((lines) => setAbout((x) => ({ ...x, [p.id]: lines })))
        .catch(() => {});
    }
  }, [id, q.data]);

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton sections={[4, 3]} />}
      {q.data && !q.data.length && <PanelInstall serverId={id} onInstalled={q.refresh} />}
      {q.data?.map((p) => {
        const a = ADAPTERS[p.id];
        return (
          <PanelBlock
            key={p.id}
            p={p}
            busy={busy === p.id}
            note={a.loginNote}
            about={about[p.id]}
            hasLink={!!a.login}
            onLogin={() => login(p)}
            onOpen={() => openPanelPage(id, p, null)}
            onSection={(key) =>
              router.push({
                pathname: '/server/[id]/panel-list',
                params: { id, panel: p.id, section: key },
              })
            }
          />
        );
      })}
    </Screen>
  );
}

function PanelBlock({
  p,
  busy,
  note,
  about,
  hasLink,
  onLogin,
  onOpen,
  onSection,
}: {
  p: Panel;
  busy: boolean;
  note?: string;
  about?: string[];
  hasLink: boolean;
  onLogin: () => void;
  onOpen: () => void;
  onSection: (key: string) => void;
}) {
  const a = ADAPTERS[p.id];
  return (
    <>
      <ListSection
        header={`${p.name}${p.version ? ` ${p.version}` : ''}`}
        footer={[
          note,
          tr(
            `Панель открывается через SSH-туннель — порт ${p.port} не нужно открывать в интернет.`,
            `The panel opens through an SSH tunnel — port ${p.port} needn’t be open to the internet.`,
          ),
          ...(about ?? []),
        ]
          .filter(Boolean)
          .join('\n')}>
        <ListRow
          icon={{ ios: 'circle.fill', android: 'circle', web: 'circle' }}
          iconColor={p.running ? '#34C759' : '#FF3B30'}
          title={
            p.running
              ? tr('Работает', 'Running')
              : tr('Веб-интерфейс не отвечает', 'Web UI not listening')
          }
          subtitle={`${p.https ? 'https' : 'http'} · ${tr('порт', 'port')} ${p.port}`}
        />
        {hasLink && (
          <ListRow
            icon={{ ios: 'key.fill', android: 'key', web: 'key' }}
            iconColor="#FF9F0A"
            title={
              p.id === 'aapanel'
                ? tr('Данные для входа', 'Login details')
                : tr('Войти без пароля', 'Log in without a password')
            }
            right={busy ? <ActivityIndicator /> : undefined}
            onPress={busy ? undefined : onLogin}
            chevron
          />
        )}
        <ListRow
          icon={{ ios: 'safari.fill', android: 'open_in_browser', web: 'open_in_browser' }}
          iconColor="#007AFF"
          title={tr('Открыть панель', 'Open the panel')}
          subtitle={tr('Вход своим логином и паролем', 'Sign in with your login and password')}
          onPress={onOpen}
          chevron
        />
      </ListSection>
      {a.sections.length > 0 && (
        <ListSection
          header={tr(`Через ${p.name}`, `Through ${p.name}`)}
          footer={
            TESTED[p.id]
              ? undefined
              : tr(
                  'Действия идут через командную строку панели, поэтому панель видит все изменения. Команды взяты из документации панели; на живом сервере с этой панелью не проверялись — если что-то не сработает, будет показан ответ панели.',
                  'Actions go through the panel’s command line, so the panel sees every change. The commands follow the panel’s documentation and weren’t tried on a live server with it — if something fails, the panel’s answer is shown.',
                )
          }>
          {a.sections.map((s) => (
            <ListRow
              key={s.key}
              icon={s.icon as never}
              iconColor={s.color}
              title={s.title}
              onPress={() => onSection(s.key)}
              chevron
            />
          ))}
        </ListSection>
      )}
    </>
  );
}
