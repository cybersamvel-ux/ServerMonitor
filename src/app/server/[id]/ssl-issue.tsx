import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { Alert, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { InstallWebServer } from '@/components/install-web';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Field, Input } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import {
  CADDY_SITES_COMMAND,
  caddyHttpsOn,
  caddyInDocker,
  canUse,
  createContainerSite,
  parseCaddySites,
  parseWebDetect,
  WEB_DETECT,
} from '@/lib/docker-extras';
import { IPS_COMMAND, lookup, serverIps, type DnsView } from '@/lib/domains';
import { getServer } from '@/lib/servers';
import { toUnicode } from '@/lib/idn';
import { parseDomainList } from '@/lib/site-batch';
import { useShellQuery } from '@/lib/shell-query';
import {
  installCertbot,
  ISSUE_PRECHECK,
  selfTlsProxy,
  issueCert,
  parsePrecheck,
  validDomain,
  type IssuePlugin,
} from '@/lib/ssl';
import { parseWeb, WEB_COMMAND } from '@/lib/webserver';
import { tr } from '@/lib/i18n';
import { useBusyState } from '@/lib/refresh-tracker';

const pre = (r: { stdout: string }) => parsePrecheck(r.stdout);
const web = (r: { stdout: string }) => parseWeb(r.stdout);
const text = (r: { stdout: string }) => r.stdout;

/** certbot plugins, plus proxies that get Let's Encrypt certificates themselves. */
type Method = IssuePlugin | 'caddy' | 'traefik';

const PLUGIN_TEXT: Record<Method, string> = {
  nginx: 'nginx',
  apache: 'Apache',
  caddy: 'Caddy',
  traefik: 'Traefik',
  standalone: tr('Отдельно', 'Standalone'),
};

const isProxy = (m: Method): m is 'caddy' | 'traefik' => m === 'caddy' || m === 'traefik';

export default function SslIssueScreen() {
  const params = useLocalSearchParams<{ id: string; domains?: string }>();
  const id = params.id;
  const theme = useTheme();
  const p = useShellQuery(id, ISSUE_PRECHECK, pre, { root: true });
  const w = useShellQuery(id, WEB_COMMAND, web, { root: true });
  const ips = useShellQuery(id, IPS_COMMAND, text);
  const det = useShellQuery(id, WEB_DETECT, (r) => parseWebDetect(r.stdout), { root: true });
  const caddySites = useShellQuery(id, CADDY_SITES_COMMAND, (r) => parseCaddySites(r.stdout), {
    root: true,
  });
  const [port, setPort] = useState('');
  const [input, setInput] = useState(params.domains?.replace(/,/g, ', ') ?? '');
  const [email, setEmail] = useState('');
  const [plugin, setPlugin] = useState<Method | null>(null);
  const [redirect, setRedirect] = useState(true);
  const [busy, setBusy] = useBusyState<'install' | 'issue' | null>(null, 'busy');
  const [dnsMap, setDnsMap] = useState<Record<string, DnsView>>({});

  const { domains } = parseDomainList(input);
  const bad = domains.filter((d) => !validDomain(d));

  // Domains in web server configs that serve plain http only.
  const suggest = [
    ...new Set(
      (w.data?.sites ?? [])
        .filter((s) => s.enabled && !s.ssl && s.kind !== 'caddy')
        .flatMap((s) => s.names)
        .filter((n) => validDomain(n)),
    ),
  ].filter((d) => !domains.includes(d));

  const pc = p.data;
  const webKind = w.data?.servers.find((s) => s.active)?.kind;
  const dd = det.data;
  // Caddy / Traefik, on the host or in Docker.
  const caddyHere =
    !!dd && (dd.have.includes('caddy') || dd.docker.some((c) => c.kind === 'caddy'));
  const traefikHere = !!dd && dd.docker.some((c) => c.kind === 'traefik');
  const auto: Method =
    webKind === 'nginx'
      ? 'nginx'
      : webKind === 'apache2' || webKind === 'httpd'
        ? 'apache'
        : dd?.running === 'caddy' || (caddyHere && /caddy/.test(dd?.port80 ?? ''))
          ? 'caddy'
          : traefikHere && /traefik|docker-proxy/.test(dd?.port80 ?? '')
            ? 'traefik'
            : caddyHere
              ? 'caddy'
              : traefikHere
                ? 'traefik'
                : 'standalone';
  const chosen: Method = plugin ?? auto;
  const pluginOptions = (['nginx', 'apache', 'caddy', 'traefik', 'standalone'] as Method[]).filter(
    (x) =>
      x === auto ||
      (x === 'caddy' ? caddyHere : x === 'traefik' ? traefikHere : pc?.plugins.includes(x)),
  );
  // Traefik that the app didn't start: routes come from its own labels.
  const proxyProblem = dd && isProxy(chosen) ? canUse(dd, chosen) : null;
  const foreignTraefik = chosen === 'traefik' && proxyProblem && !proxyProblem.ok;
  const inCaddy = (d: string) => (chosen === 'caddy' ? caddySites.data?.[d] : undefined);
  const needPort = isProxy(chosen) && domains.some((d) => !inCaddy(d));
  // Standalone needs a free port 80; say who holds it and what to do instead.
  const blocked = !!pc && chosen === 'standalone' && pc.port80;
  const proxy = pc ? selfTlsProxy(pc) : null;
  const holder = pc?.port80Docker
    ? tr(
        `контейнер ${pc.port80Docker.name} (${pc.port80Docker.image})`,
        `container ${pc.port80Docker.name} (${pc.port80Docker.image})`,
      )
    : pc?.port80By
      ? pc.port80By === 'docker-proxy'
        ? tr('Docker-контейнер', 'a Docker container')
        : pc.port80By
      : tr('другая программа', 'another program');
  // Nothing that serves sites: offer to install one.
  const noWeb = !!w.data && !w.data.servers.length && !!dd && !caddyHere && !traefikHere;
  const needInstall =
    pc &&
    !isProxy(chosen) &&
    (!pc.certbot || (chosen !== 'standalone' && !pc.plugins.includes(chosen)));

  // DNS check of what's typed, from the phone.
  const key = domains.filter(validDomain).join(',');
  const ipText = ips.data ?? null;
  useEffect(() => {
    if (!key || ipText == null) return;
    let alive = true;
    const t = setTimeout(async () => {
      const s = getServer(id);
      if (!s) return;
      const mine = await serverIps(s, ipText);
      const list = key.split(',');
      const res = await Promise.all(list.map((d) => lookup(d, mine)));
      if (alive)
        setDnsMap((m) => ({ ...m, ...Object.fromEntries(list.map((d, i) => [d, res[i]])) }));
    }, 600);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [key, ipText, id]);

  const install = async () => {
    const s = getServer(id);
    if (!s || !pc) return;
    setBusy('install');
    try {
      if (isProxy(chosen)) return;
      await installCertbot(s, pc.pm, chosen);
      p.refresh();
    } catch (e) {
      Alert.alert(tr('Не установлен', 'Not installed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  /** Caddy / Traefik: put the domain in them; they fetch the certificate on the first request. */
  const viaProxy = async () => {
    const s = getServer(id);
    if (!s || !dd || !isProxy(chosen)) return;
    const n = Number(port);
    setBusy('issue');
    try {
      const done: string[] = [];
      for (const d of domains) {
        const site = inCaddy(d);
        if (site?.https) {
          done.push(tr(`${d}: уже с HTTPS`, `${d}: already HTTPS`));
          continue;
        }
        if (site) await caddyHttpsOn(s, d, site.file);
        else {
          const r = await createContainerSite(s, chosen, {
            domain: d,
            port: n,
            https: true,
            email: email.trim() || undefined,
            docker: chosen === 'caddy' && caddyInDocker(dd),
          });
          if (r.httpsError) throw new Error(`${d}: ${r.httpsError}`);
        }
        done.push(d);
      }
      caddySites.refresh();
      Alert.alert(
        tr('Готово', 'Done'),
        tr(
          `${done.join('\n')}\n\n${PLUGIN_TEXT[chosen]} получит сертификат Let’s Encrypt при первом заходе на сайт (до минуты) и будет продлевать его сам.`,
          `${done.join('\n')}\n\n${PLUGIN_TEXT[chosen]} gets the Let’s Encrypt certificate on the first visit (up to a minute) and renews it itself.`,
        ),
        [{ text: 'OK', onPress: () => router.back() }],
      );
    } catch (e) {
      Alert.alert(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const issue = async () => {
    const s = getServer(id);
    if (!s) return;
    if (isProxy(chosen)) return viaProxy();
    setBusy('issue');
    try {
      await issueCert(s, { domains, email, plugin: chosen, redirect });
      Alert.alert(
        tr('Сертификат выпущен', 'Certificate issued'),
        tr(
          `${domains.join(', ')}\nДействует 90 дней, certbot продлит его сам.`,
          `${domains.join(', ')}\nValid for 90 days; certbot will renew it automatically.`,
        ),
        [{ text: 'OK', onPress: () => router.back() }],
      );
    } catch (e) {
      Alert.alert(tr('Не выпущен', 'Not issued'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  if (!pc || !w.data)
    return (
      <Screen>
        <ErrorText error={p.error ?? w.error} />
        {(p.loading || w.loading) && <ScreenSkeleton sections={[3]} />}
      </Screen>
    );

  const notHere = domains.filter((d) => {
    const v = dnsMap[d];
    return !!v && !v.failed && (v.here === false || !(v.a.length + v.aaaa.length));
  });

  return (
    <Screen>
      <ListSection
        header={tr('Домены', 'Domains')}
        footer={tr(
          'Бесплатный сертификат Let’s Encrypt на 90 дней с автопродлением. Домен должен уже смотреть на этот сервер (A-запись), а порт 80 — быть открыт.',
          'A free 90-day Let’s Encrypt certificate with auto-renewal. The domain must already point to this server (A record), and port 80 must be open.',
        )}>
        <View style={styles.pad}>
          <Input
            value={input}
            onChangeText={setInput}
            placeholder="example.com, www.example.com"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
          />
        </View>
        {domains.map((d) => {
          const v = dnsMap[d];
          return (
            <ListRow
              key={d}
              icon={{ ios: 'network', android: 'language', web: 'language' }}
              iconColor={
                !validDomain(d)
                  ? '#FF3B30'
                  : !v
                    ? '#8E8E93'
                    : v.stray.length
                      ? '#FF9500'
                      : v.here || v.cdn
                        ? '#34C759'
                        : v.here === false || !v.a.length
                          ? '#FF9500'
                          : '#8E8E93'
              }
              title={toUnicode(d)}
              subtitle={
                !validDomain(d)
                  ? tr('некорректное имя', 'invalid name')
                  : !v
                    ? tr('проверяю DNS…', 'checking DNS…')
                    : v.failed
                      ? tr('DNS не проверить', 'couldn’t check DNS')
                      : !v.a.length && !v.aaaa.length
                        ? tr(
                            'нет A-записи — Let’s Encrypt не найдёт сервер',
                            'no A record — Let’s Encrypt won’t find the server',
                          )
                        : v.cdn
                          ? tr(
                              'через Cloudflare: проверка дойдёт, если за ним этот сервер',
                              'via Cloudflare: the check gets through if this server is behind it',
                            )
                          : v.stray.length
                            ? tr(
                                `кроме этого сервера ведёт на ${v.stray.join(', ')}: выпуск может сорваться`,
                                `besides this server points to ${v.stray.join(', ')}: issuing may fail`,
                              )
                            : v.here
                              ? tr(
                                  `смотрит на этот сервер (${[...v.a, ...v.aaaa][0]})`,
                                  `points to this server (${[...v.a, ...v.aaaa][0]})`,
                                )
                              : v.here === false
                                ? tr(
                                    `смотрит на ${[...v.a, ...v.aaaa].join(', ')} — не на этот сервер`,
                                    `points to ${[...v.a, ...v.aaaa].join(', ')} — not this server`,
                                  )
                                : [...v.a, ...v.aaaa].join(', ')
              }
            />
          );
        })}
      </ListSection>

      {suggest.length > 0 && (
        <ListSection header={tr('Сайты без HTTPS', 'Sites without HTTPS')}>
          {suggest.slice(0, 15).map((d) => (
            <ListRow
              key={d}
              icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
              iconColor="#007AFF"
              title={d}
              onPress={() =>
                setInput((v) => (v.trim() ? `${v.trim().replace(/,$/, '')}, ${d}` : d))
              }
            />
          ))}
        </ListSection>
      )}

      <ListSection
        header={tr('Как подключить', 'How to install')}
        footer={
          isProxy(chosen)
            ? foreignTraefik
              ? undefined
              : tr(
                  `${PLUGIN_TEXT[chosen]}${chosen === 'caddy' && dd && caddyInDocker(dd) ? ' (Docker)' : chosen === 'traefik' ? ' (Docker)' : ''} сам получает и продлевает сертификаты Let’s Encrypt — certbot не нужен. Домены, которых в нём ещё нет, он будет проксировать на порт приложения.`,
                  `${PLUGIN_TEXT[chosen]}${chosen === 'caddy' && dd && caddyInDocker(dd) ? ' (Docker)' : chosen === 'traefik' ? ' (Docker)' : ''} gets and renews Let’s Encrypt certificates itself — no certbot. Domains it doesn’t have yet are proxied to the app’s port.`,
                )
            : chosen === 'standalone'
              ? blocked
                ? undefined
                : tr(
                    'certbot сам ненадолго займёт порт 80. Сертификат появится в /etc/letsencrypt/live — подключите его к своей программе.',
                    'certbot will briefly take over port 80. The certificate will appear in /etc/letsencrypt/live — point your program at it.',
                  )
              : tr(
                  `certbot сам пропишет сертификат в конфиг ${PLUGIN_TEXT[chosen]} и перезагрузит его.`,
                  `certbot will add the certificate to the ${PLUGIN_TEXT[chosen]} config and reload it.`,
                )
        }>
        {pluginOptions.length > 1 ? (
          <View style={styles.pad}>
            <SegmentedControl<Method>
              value={chosen}
              options={pluginOptions.map((x) => ({ value: x, label: PLUGIN_TEXT[x] }))}
              onChange={setPlugin}
            />
          </View>
        ) : (
          <ListRow
            icon={
              chosen === 'standalone'
                ? { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' }
                : { ios: 'server.rack', android: 'dns', web: 'dns' }
            }
            iconColor="#8E8E93"
            title={
              chosen === 'standalone'
                ? tr('Отдельно (certbot сам на порту 80)', 'Standalone (certbot on port 80)')
                : PLUGIN_TEXT[chosen]
            }
            subtitle={
              chosen === 'standalone'
                ? tr(
                    'веб-сервера на сервере нет — можно поставить ниже',
                    'no web server on the server — you can install one below',
                  )
                : undefined
            }
          />
        )}
        {blocked && (
          <View style={[styles.pad, styles.blocked, { backgroundColor: `${theme.warning}22` }]}>
            <ThemedText style={[styles.blockedTitle, { color: theme.warning }]}>
              {tr(`Порт 80 занят: ${holder}`, `Port 80 is taken: ${holder}`)}
            </ThemedText>
            <ThemedText style={styles.small}>
              {proxy
                ? tr(
                    `Это ${proxy} — он сам получает и продлевает сертификаты Let’s Encrypt. certbot тут не нужен: добавьте домен в ${proxy}, например через «Сайт для контейнера».`,
                    `That is ${proxy}, which gets and renews Let’s Encrypt certificates itself. No certbot needed: add the domain to ${proxy}, e.g. with “Website for a container”.`,
                  )
                : tr(
                    'certbot в отдельном режиме должен сам занять порт 80 на минуту. Остановите эту программу на время выпуска или откройте сайт через nginx/Apache — тогда certbot подключится к ним.',
                    'Standalone certbot has to take port 80 for a minute. Stop that program while issuing, or serve the site with nginx/Apache so certbot can plug into it.',
                  )}
            </ThemedText>
          </View>
        )}
        {foreignTraefik && (
          <View style={[styles.pad, styles.blocked, { backgroundColor: `${theme.warning}22` }]}>
            <ThemedText style={[styles.blockedTitle, { color: theme.warning }]}>
              {tr('Traefik запущен не приложением', 'Traefik was not set up by the app')}
            </ThemedText>
            <ThemedText style={styles.small}>
              {tr(
                'Его маршруты задаются метками контейнера приложения. Добавьте их в docker-compose.yml и перезапустите контейнер:',
                'Its routes come from the app container’s labels. Add them to docker-compose.yml and restart the container:',
              )}
            </ThemedText>
            <ThemedText type="code" style={styles.small} selectable>
              {`traefik.http.routers.app.rule=Host(\`${domains[0] ?? 'example.com'}\`)\ntraefik.http.routers.app.entrypoints=websecure\ntraefik.http.routers.app.tls.certresolver=<resolver>`}
            </ThemedText>
          </View>
        )}
        {isProxy(chosen) && !foreignTraefik && domains.length > 0 && (
          <>
            {domains.map((d) => {
              const site = inCaddy(d);
              return (
                <ListRow
                  key={`m-${d}`}
                  icon={
                    site?.https
                      ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                      : {
                          ios: 'arrow.right.circle',
                          android: 'arrow_circle_right',
                          web: 'arrow_circle_right',
                        }
                  }
                  iconColor={site?.https ? '#34C759' : '#8E8E93'}
                  title={d}
                  subtitle={
                    site?.https
                      ? tr('уже с HTTPS в Caddy', 'already HTTPS in Caddy')
                      : site
                        ? tr(
                            'есть в Caddy только по http — включу HTTPS',
                            'in Caddy over http only — HTTPS will be turned on',
                          )
                        : tr('новый сайт: прокси на порт ниже', 'new site: proxy to the port below')
                  }
                />
              );
            })}
            {needPort && (
              <View style={styles.pad}>
                <Field label={tr('Порт приложения на этом сервере', 'App port on this server')}>
                  <Input
                    value={port}
                    onChangeText={setPort}
                    placeholder="3000"
                    keyboardType="number-pad"
                  />
                </Field>
              </View>
            )}
          </>
        )}
        {!isProxy(chosen) && chosen !== 'standalone' && (
          <View style={[styles.pad, styles.switchRow]}>
            <ThemedText style={styles.flex}>
              {tr('Перенаправлять http на https', 'Redirect http to https')}
            </ThemedText>
            <Switch value={redirect} onValueChange={setRedirect} />
          </View>
        )}
      </ListSection>

      {noWeb && (
        <InstallWebServer
          serverId={id}
          header={tr('Или поставьте веб-сервер', 'Or install a web server')}
          footer={tr(
            'С nginx или Apache certbot сам пропишет сертификат в конфиг, а Caddy получает HTTPS без certbot.',
            'With nginx or Apache certbot adds the certificate to the config itself; Caddy gets HTTPS without certbot.',
          )}
          onDone={(web) => {
            setPlugin(web);
            w.refresh();
            det.refresh();
            p.refresh();
            caddySites.refresh();
          }}
        />
      )}

      {!pc.account && (
        <ListSection
          footer={tr(
            'Let’s Encrypt пришлёт письмо, если продление сломается. Можно оставить пустым.',
            'Let’s Encrypt will email you if renewal breaks. Can be left empty.',
          )}>
          <View style={styles.pad}>
            <Field label={tr('Email для уведомлений', 'Email for notices')}>
              <Input
                value={email}
                onChangeText={setEmail}
                placeholder="you@example.com"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
              />
            </Field>
          </View>
        </ListSection>
      )}

      <View style={styles.actions}>
        {foreignTraefik ? null : blocked ? (
          proxy || pc.port80Docker ? (
            <Button
              title={tr('Сайт для контейнера', 'Website for a container')}
              variant="secondary"
              onPress={() => router.push({ pathname: '/server/[id]/site-edit', params: { id } })}
            />
          ) : null
        ) : needInstall ? (
          <>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {pc.certbot
                ? tr(
                    `У certbot нет модуля для ${PLUGIN_TEXT[chosen]}.`,
                    `certbot has no plugin for ${PLUGIN_TEXT[chosen]}.`,
                  )
                : tr('certbot не установлен.', 'certbot isn’t installed.')}
            </ThemedText>
            <Button
              title={
                pc.certbot
                  ? tr('Установить модуль', 'Install plugin')
                  : tr('Установить certbot', 'Install certbot')
              }
              loading={busy === 'install'}
              disabled={!!busy || !pc.pm}
              onPress={install}
            />
          </>
        ) : (
          <>
            {notHere.length > 0 && (
              <ThemedText style={[styles.small, { color: theme.warning }]}>
                {tr(
                  `${notHere.join(', ')} не смотрит на этот сервер — выпуск, скорее всего, не пройдёт.`,
                  `${notHere.join(', ')} doesn’t point to this server — issuing will most likely fail.`,
                )}
              </ThemedText>
            )}
            <Button
              title={
                isProxy(chosen)
                  ? tr(
                      `Подключить HTTPS в ${PLUGIN_TEXT[chosen]}`,
                      `Turn on HTTPS in ${PLUGIN_TEXT[chosen]}`,
                    )
                  : tr('Выпустить сертификат', 'Issue certificate')
              }
              loading={busy === 'issue'}
              disabled={
                !!busy ||
                !domains.length ||
                bad.length > 0 ||
                (needPort && !(Number(port) >= 1 && Number(port) <= 65535))
              }
              onPress={issue}
            />
            <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
              {tr(
                'Нажимая, вы принимаете условия Let’s Encrypt (Subscriber Agreement). Выпуск занимает до минуты.',
                'By tapping, you accept the Let’s Encrypt Subscriber Agreement. Issuing takes up to a minute.',
              )}
            </ThemedText>
          </>
        )}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  blocked: { gap: 6, borderRadius: 12, margin: 12 },
  blockedTitle: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  loader: { marginTop: 40 },
  pad: { padding: 12 },
  flex: { flex: 1 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  actions: { gap: 10, paddingHorizontal: 4 },
  small: { fontSize: 13, lineHeight: 18 },
  center: { textAlign: 'center' },
});
