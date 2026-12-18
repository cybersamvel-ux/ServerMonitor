import { ActivityIndicator, Alert } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { confirmAction } from '@/components/ui';
import { tr } from '@/lib/i18n';
import { getServer } from '@/lib/servers';
import { installTraefik } from '@/lib/docker-extras';
import { INSTALL_WEB_TEXT, installWebServer, type InstallableWeb } from '@/lib/webserver';
import { useBusyState } from '@/lib/refresh-tracker';

const ROWS: { web: InstallableWeb; color: string; about: string }[] = [
  {
    web: 'nginx',
    color: '#34C759',
    about: tr(
      'Самый популярный. HTTPS через certbot — приложение настроит',
      'The most popular. HTTPS via certbot, set up by the app',
    ),
  },
  {
    web: 'caddy',
    color: '#007AFF',
    about: tr(
      'Сам получает и продлевает HTTPS, простой конфиг',
      'Gets and renews HTTPS itself, simple config',
    ),
  },
  {
    web: 'apache',
    color: '#FF9500',
    about: tr('Нужен для .htaccess и старых сайтов на PHP', 'For .htaccess and older PHP sites'),
  },
  {
    web: 'traefik',
    color: '#24A1C1',
    about: tr(
      'В Docker-контейнере, сам получает HTTPS. Нужен установленный Docker',
      'In a Docker container, gets HTTPS itself. Needs Docker installed',
    ),
  },
];

/** "No web server": offers to install nginx, Caddy or Apache from the system's packages. */
export function InstallWebServer({
  serverId,
  header,
  footer,
  onDone,
}: {
  serverId: string;
  header?: string;
  footer?: string;
  onDone: (web: InstallableWeb) => void;
}) {
  const [busy, setBusy] = useBusyState<InstallableWeb | null>(null, 'InstallWebServer.busy');

  const install = async (web: InstallableWeb) => {
    const s = getServer(serverId);
    if (!s || busy) return;
    const ok = await confirmAction(
      tr(`Установить ${INSTALL_WEB_TEXT[web]}?`, `Install ${INSTALL_WEB_TEXT[web]}?`),
      tr(
        web === 'traefik'
          ? 'Запущу контейнер sm-traefik (traefik:v3) на портах 80 и 443, конфиг в /opt/traefik. Сайты добавляются через «Добавить сайт».'
          : 'Пакет из репозитория системы; сервис включится и запустится. Займёт до пары минут.',
        web === 'traefik'
          ? 'Starts the sm-traefik container (traefik:v3) on ports 80 and 443, config in /opt/traefik. Add sites with “Add a site”.'
          : 'A package from the system repositories; the service is enabled and started. Takes up to a couple of minutes.',
      ),
      tr('Установить', 'Install'),
      false,
    );
    if (!ok) return;
    setBusy(web);
    try {
      if (web === 'traefik') await installTraefik(s);
      else await installWebServer(s, web);
      onDone(web);
    } catch (e) {
      Alert.alert(tr('Не установлен', 'Not installed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <ListSection
      header={header ?? tr('Установить веб-сервер', 'Install a web server')}
      footer={footer}>
      {ROWS.map((r) => (
        <ListRow
          key={r.web}
          icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
          iconColor={r.color}
          title={INSTALL_WEB_TEXT[r.web]}
          subtitle={r.about}
          right={busy === r.web ? <ActivityIndicator /> : undefined}
          onPress={busy ? undefined : () => install(r.web)}
          chevron={false}
        />
      ))}
    </ListSection>
  );
}
