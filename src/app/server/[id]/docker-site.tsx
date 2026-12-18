import { Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Linking, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, Input, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  CONTAINER_SITES_COMMAND,
  createContainerSite,
  parseContainerSites,
  removeContainerSite,
  type ContainerSite,
  parseWebDetect,
  canUse,
  caddyInDocker,
  pickWeb,
  type WebDetect,
  WEB_DETECT,
  type ProxyWeb,
  type SiteResult,
} from '@/lib/docker-extras';
import { showSheet } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { validDomain } from '@/lib/ssl';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseWebDetect(r.stdout);

const WEB_LABEL: Record<ProxyWeb, string> = {
  nginx: 'nginx',
  caddy: 'Caddy',
  traefik: 'Traefik',
  apache: 'Apache',
};

/** What happens with each choice, in one line. */
function webHint(w: ProxyWeb, d: WebDetect) {
  const running = d.running === w;
  switch (w) {
    case 'nginx':
      return running
        ? tr(
            'nginx уже работает — добавлю сайт в его конфиг.',
            'nginx is running — the site goes into its config.',
          )
        : d.have.includes('nginx')
          ? tr(
              'nginx установлен — запущу и добавлю сайт.',
              'nginx is installed — it will be started with the site.',
            )
          : tr(
              'Поставлю nginx из пакетов системы, сертификат — certbot.',
              'nginx will be installed from system packages; certificate via certbot.',
            );
    case 'caddy':
      return caddyInDocker(d)
        ? tr(
            'Caddy в Docker (контейнер sm-caddy, конфиг /opt/caddy/Caddyfile): сам получает и продлевает сертификаты.',
            'Caddy in Docker (container sm-caddy, config /opt/caddy/Caddyfile): gets and renews certificates itself.',
          )
        : tr(
            'Caddy на сервере: блок в /etc/caddy/Caddyfile, сертификат — автоматически.',
            'Caddy on the server: a block in /etc/caddy/Caddyfile, certificate automatic.',
          );
    case 'traefik':
      return tr(
        'Traefik в Docker (контейнер sm-traefik, маршруты в /opt/traefik/dynamic): сертификаты Let’s Encrypt сам.',
        'Traefik in Docker (container sm-traefik, routes in /opt/traefik/dynamic): Let’s Encrypt certificates itself.',
      );
    case 'apache':
      return tr(
        'Apache на сервере: виртуальный хост с прокси, сертификат — certbot.',
        'Apache on the server: a proxy virtual host; certificate via certbot.',
      );
  }
}

/** Domain → reverse proxy (nginx / Caddy / Apache) → container port, with a Let's Encrypt certificate. */
export default function DockerSiteScreen() {
  const {
    id,
    port: portParam,
    name,
  } = useLocalSearchParams<{
    id: string;
    port?: string;
    name?: string;
  }>();
  const theme = useTheme();
  const q = useShellQuery(id, WEB_DETECT, parse, { root: true });
  const [domain, setDomain] = useState('');
  const [port, setPort] = useState(portParam ?? '');
  const [https, setHttps] = useState(true);
  const [email, setEmail] = useState('');
  const [web, setWeb] = useState<ProxyWeb | null>(null);
  const [busy, setBusy] = useBusyState(false);
  const [job, setJob] = useState<JobProgress | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<SiteResult | null>(null);
  const sites = useShellQuery(id, CONTAINER_SITES_COMMAND, (r) => parseContainerSites(r.stdout), {
    root: true,
  });
  const [removing, setRemoving] = useBusyState<string | null>(null);

  const removeSite = (x: ContainerSite) => {
    const s = id ? getServer(id) : undefined;
    if (!s) return;
    const run = async (withCert: boolean) => {
      setRemoving(x.file + x.domain);
      try {
        await removeContainerSite(s, x, withCert);
        sites.refresh();
      } catch (e) {
        notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
      } finally {
        setRemoving(null);
      }
    };
    showSheet(
      tr(`Удалить сайт ${x.domain}?`, `Remove site ${x.domain}?`),
      tr(
        `Домен перестанет открывать порт ${x.port}. Сам контейнер не тронется.`,
        `The domain stops opening port ${x.port}. The container itself is not touched.`,
      ),
      x.kind === 'nginx' || x.kind === 'apache'
        ? [
            {
              text: tr('Удалить сайт и сертификат', 'Remove the site and certificate'),
              destructive: true,
              run: () => void run(true),
            },
            {
              text: tr(
                'Удалить сайт, сертификат оставить',
                'Remove the site, keep the certificate',
              ),
              run: () => void run(false),
            },
          ]
        : [
            {
              text: tr('Удалить сайт', 'Remove the site'),
              destructive: true,
              run: () => void run(false),
            },
          ],
    );
  };

  const chosen = web ?? (q.data ? pickWeb(q.data) : null);
  const d = domain.trim().toLowerCase();
  const ok =
    validDomain(d) &&
    Number(port) >= 1 &&
    Number(port) <= 65535 &&
    !!chosen &&
    !!q.data &&
    canUse(q.data, chosen).ok;

  const create = async () => {
    const s = id ? getServer(id) : undefined;
    if (!s || !ok || !chosen) return;
    setBusy(true);
    setError(null);
    setDone(null);
    setJob(null);
    try {
      setDone(
        await createContainerSite(
          s,
          chosen,
          {
            domain: d,
            port: Number(port),
            https,
            email: email.trim() || undefined,
            docker: chosen === 'caddy' && !!q.data && caddyInDocker(q.data),
          },
          setJob,
        ),
      );
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Stack.Screen options={{ title: tr('Сайт для контейнера', 'Website for a container') }} />
      <ThemedText type="small" themeColor="textSecondary">
        {tr(
          `Домен будет открывать ${name ? `контейнер «${name}»` : 'контейнер'} через веб-сервер. Сначала направьте A-запись домена на IP этого сервера и откройте порты 80 и 443.`,
          `The domain will open ${name ? `the container “${name}”` : 'the container'} through the web server. First point the domain’s A record at this server’s IP and open ports 80 and 443.`,
        )}
      </ThemedText>
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton sections={[3, 3]} />}

      {!!sites.data?.length && (
        <ListSection header={tr('Уже настроены', 'Already set up')}>
          {sites.data.map((x) => (
            <ListRow
              key={x.file + x.domain}
              icon={{ ios: 'globe', android: 'language', web: 'language' }}
              iconColor="#34C759"
              title={x.domain}
              subtitle={`→ 127.0.0.1:${x.port} · ${WEB_LABEL[x.kind === 'caddy-docker' ? 'caddy' : x.kind]}`}
              onPress={removing ? undefined : () => removeSite(x)}
              right={
                removing === x.file + x.domain ? (
                  <ActivityIndicator />
                ) : (
                  <ThemedText type="small" style={{ color: '#FF3B30' }}>
                    {tr('удалить', 'remove')}
                  </ThemedText>
                )
              }
            />
          ))}
        </ListSection>
      )}

      <ListSection header={tr('Домен и порт', 'Domain and port')}>
        <View style={styles.pad}>
          <Input
            value={domain}
            onChangeText={setDomain}
            placeholder="app.example.com"
            keyboardType="url"
          />
          <Input
            value={port}
            onChangeText={(v) => setPort(v.replace(/\D/g, ''))}
            placeholder={tr('Порт контейнера на сервере', 'Container port on the server')}
            keyboardType="number-pad"
          />
          <ThemedText type="small" themeColor="textSecondary">
            {tr(
              'После этого порт контейнера можно сделать «только сервер» — снаружи сайт будет доступен лишь по домену.',
              'Then the container port can be made “server only” — from outside the site is reachable only by the domain.',
            )}
          </ThemedText>
        </View>
      </ListSection>

      {q.data && (
        <ListSection
          header={tr('Веб-сервер', 'Web server')}
          footer={chosen ? (canUse(q.data, chosen).why ?? webHint(chosen, q.data)) : undefined}>
          <View style={[styles.pad, styles.row]}>
            {(['nginx', 'caddy', 'traefik', 'apache'] as ProxyWeb[])
              .filter((w) => w !== 'apache' || q.data!.have.includes('apache'))
              .map((w) => (
                <Chip
                  key={w}
                  label={`${WEB_LABEL[w]}${q.data!.running === w ? ' ✓' : ''}`}
                  active={chosen === w}
                  onPress={() => setWeb(w)}
                />
              ))}
          </View>
        </ListSection>
      )}

      <ListSection
        header="HTTPS"
        footer={
          chosen === 'caddy' || chosen === 'traefik'
            ? tr(
                `${chosen === 'caddy' ? 'Caddy' : 'Traefik'} сам получает и продлевает сертификат Let’s Encrypt.`,
                `${chosen === 'caddy' ? 'Caddy' : 'Traefik'} gets and renews the Let’s Encrypt certificate itself.`,
              )
            : tr(
                'Сертификат Let’s Encrypt через certbot (поставлю, если нет), с редиректом на https и автопродлением.',
                'A Let’s Encrypt certificate via certbot (installed if missing), with an https redirect and auto-renewal.',
              )
        }>
        <View style={styles.pad}>
          <View style={styles.switchRow}>
            <ThemedText style={styles.flex}>
              {tr('Сертификат и HTTPS', 'Certificate and HTTPS')}
            </ThemedText>
            <Switch value={https} onValueChange={setHttps} />
          </View>
          {https && chosen !== 'caddy' && (
            <Input
              value={email}
              onChangeText={setEmail}
              placeholder={tr(
                'Email для уведомлений (необязательно)',
                'Email for notices (optional)',
              )}
              keyboardType="email-address"
            />
          )}
        </View>
      </ListSection>

      {busy && <JobLog title={tr('Настраиваю сайт…', 'Setting up the site…')} job={job} running />}
      <ErrorText error={error} />
      {done && (
        <View style={[styles.note, { backgroundColor: theme.backgroundElement }]}>
          <ThemedText style={{ color: theme.success }}>
            {done.https
              ? tr(`Готово: https://${d}`, `Done: https://${d}`)
              : tr(`Сайт работает: http://${d}`, `The site works: http://${d}`)}
          </ThemedText>
          {done.httpsError && (
            <ThemedText type="small" style={{ color: theme.warning }}>
              {tr('Сертификат не выпущен', 'Certificate not issued')}: {done.httpsError}
            </ThemedText>
          )}
          {done.file && (
            <ThemedText type="small" themeColor="textSecondary">
              {tr('Конфиг', 'Config')}: {done.file}
            </ThemedText>
          )}
          <Chip
            label={tr('Открыть', 'Open')}
            tone="accent"
            onPress={() =>
              Linking.openURL(`${done.https ? 'https' : 'http'}://${d}`).catch(() => {})
            }
          />
        </View>
      )}
      <Button
        title={tr('Создать сайт', 'Create site')}
        loading={busy}
        disabled={busy || !ok}
        onPress={create}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { padding: Spacing.three, gap: Spacing.two },
  row: { flexDirection: 'row', flexWrap: 'wrap' },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  flex: { flex: 1 },
  note: { borderRadius: 12, padding: Spacing.three, gap: 6 },
});
