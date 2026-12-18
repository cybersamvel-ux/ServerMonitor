import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Linking, Pressable, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { BulkResults } from '@/components/panel-bulk';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, Field, Input, notify } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import {
  caddyInDocker,
  canUse,
  parseWebDetect,
  pickWeb,
  WEB_DETECT,
  type ProxyWeb,
} from '@/lib/docker-extras';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';
import { getServer } from '@/lib/servers';
import {
  applySite,
  MANAGED_SITES_COMMAND,
  parseManagedSites,
  removeManagedSite,
  type ApplyResult,
} from '@/lib/site-apply';
import { serverChanged } from '@/lib/site-events';
import {
  HASH_PH,
  newSpec,
  normPath,
  specErrors,
  webSupports,
  type Route,
  type SiteKind,
  type SiteSpec,
  type SiteWeb,
} from '@/lib/site-spec';
import { useShellQuery } from '@/lib/shell-query';

const parseDet = (r: { stdout: string }) => parseWebDetect(r.stdout);
const parseSites = (r: { stdout: string }) => parseManagedSites(r.stdout);

const KINDS: { k: SiteKind; label: string; hint: string }[] = [
  {
    k: 'proxy',
    label: tr('Прокси', 'Proxy'),
    hint: tr(
      'Домен открывает приложение на порту: Node, Python, контейнер, панель. Разные пути — на разные порты.',
      'The domain opens an app on a port: Node, Python, a container, a panel. Different paths can go to different ports.',
    ),
  },
  {
    k: 'static',
    label: tr('Статика', 'Static'),
    hint: tr(
      'Файлы из папки: HTML, собранный React/Vue/Angular, лендинг.',
      'Files from a folder: HTML, a built React/Vue/Angular app, a landing page.',
    ),
  },
  {
    k: 'php',
    label: 'PHP',
    hint: tr(
      'Папка с PHP-сайтом через PHP-FPM (поставлю, если нет).',
      'A folder with a PHP site through PHP-FPM (installed if missing).',
    ),
  },
  {
    k: 'redirect',
    label: tr('Редирект', 'Redirect'),
    hint: tr(
      'Домен пересылает на другой адрес — например, старый домен на новый.',
      'The domain sends visitors elsewhere — for example an old domain to the new one.',
    ),
  },
];

const WEB_LABEL: Record<SiteWeb, string> = {
  nginx: 'nginx',
  apache: 'Apache',
  caddy: 'Caddy',
  'caddy-docker': 'Caddy (Docker)',
  traefik: 'Traefik',
};

const splitList = (s: string) =>
  s
    .split(/[\s,;]+/)
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

/** Proxy / static / PHP / redirect site with paths, password, address list and HTTPS. */
export default function SiteEditScreen() {
  const {
    id,
    domain: editDomain,
    port: portParam,
    name: forName,
  } = useLocalSearchParams<{ id: string; domain?: string; port?: string; name?: string }>();
  const theme = useTheme();
  const det = useShellQuery(id, WEB_DETECT, parseDet, { root: true });
  const sites = useShellQuery(id, MANAGED_SITES_COMMAND, parseSites, { root: true });
  const [current, setCurrent] = useState(editDomain ?? '');
  const existing = current ? sites.data?.find((x) => x.domain === current) : undefined;
  const isNew = !current;

  const [spec, setSpec] = useState<SiteSpec>(() => {
    const s = newSpec();
    const p = Number(portParam);
    return p ? { ...s, routes: [{ ...s.routes[0], port: p }] } : s;
  });
  const [loaded, setLoaded] = useState(false);
  const [aliasText, setAliasText] = useState('');
  /** New site only: more domains, each becomes its own site with the same settings. */
  const [batchText, setBatchText] = useState('');
  const [batch, setBatch] = useState<{ domain: string; ok: boolean; message: string }[]>([]);
  const [allowText, setAllowText] = useState('');
  const [authOn, setAuthOn] = useState(false);
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [webPick, setWebPick] = useState<ProxyWeb | null>(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useBusyState(false, 'busy');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<ApplyResult | null>(null);

  if (existing && !loaded) {
    setLoaded(true);
    setSpec(existing.spec);
    setAliasText(existing.spec.aliases.join(', '));
    setAllowText(existing.spec.allow.join(', '));
    setAuthOn(!!existing.spec.auth);
    setMore(!!existing.spec.auth || existing.spec.allow.length > 0);
  }

  const d = det.data;
  const chosenProxy = webPick ?? (d ? pickWeb(d) : null);
  const web: SiteWeb | null = existing
    ? existing.web
    : chosenProxy === 'caddy'
      ? d && caddyInDocker(d)
        ? 'caddy-docker'
        : 'caddy'
      : chosenProxy;
  const webBlocked = !existing && d && chosenProxy ? canUse(d, chosenProxy) : { ok: true };

  const set = (patch: Partial<SiteSpec>) => setSpec((s) => ({ ...s, ...patch }));
  const setRoute = (i: number, patch: Partial<Route>) =>
    setSpec((s) => ({ ...s, routes: s.routes.map((r, j) => (j === i ? { ...r, ...patch } : r)) }));

  const full: SiteSpec = {
    ...spec,
    domain: spec.domain.trim().toLowerCase(),
    aliases: splitList(aliasText),
    allow: splitList(allowText),
    routes: spec.routes.map((r) => ({ ...r, path: normPath(r.path), host: r.host.trim() })),
    target: spec.target.trim(),
    root: spec.root.trim(),
    auth: authOn
      ? {
          user: (spec.auth?.user ?? 'admin').trim(),
          hash: password ? HASH_PH : (existing?.spec.auth?.hash ?? ''),
        }
      : null,
  };
  const batchDomains = [
    ...new Set(
      batchText
        .split(/[\s,;]+/)
        .map((x) =>
          x
            .trim()
            .toLowerCase()
            .replace(/^https?:\/\//, '')
            .replace(/\/.*$/, ''),
        )
        .filter((x) => x && x !== spec.domain.trim().toLowerCase()),
    ),
  ];
  const badBatch = batchDomains.filter(
    (x) => !/^[a-z0-9*]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9-]+)+$/.test(x),
  );
  const errs = web ? specErrors(full, web) : [];
  const authNeedsPw = authOn && !password && !existing?.spec.auth?.hash;
  // Other managed sites already serving these names.
  const clash = (sites.data ?? []).find(
    (x) =>
      x.domain !== current &&
      [x.domain, ...x.spec.aliases].some((n) =>
        [full.domain, ...full.aliases, ...(full.www ? [`www.${full.domain}`] : [])].includes(n),
      ),
  );
  const certless = web === 'nginx' || web === 'apache';

  const save = async () => {
    const s = getServer(id);
    if (!s || !web || busy) return;
    setBusy(true);
    setError(null);
    setDone(null);
    setJob(null);
    try {
      const r = await applySite(
        s,
        web,
        full,
        {
          file: existing?.file,
          password: authOn && password ? password : undefined,
          email: email.trim() || undefined,
        },
        setJob,
      );
      setDone(r);
      setPassword('');
      serverChanged('sites', id);
      if (isNew) {
        setCurrent(full.domain);
        setLoaded(true);
      }
      // The same site for each extra domain; a folder named after the domain follows it.
      const extra = isNew ? batchDomains : [];
      const got: typeof batch = [];
      for (const dom of extra) {
        const one: SiteSpec = {
          ...full,
          domain: dom,
          aliases: [],
          root: full.root.split(full.domain).join(dom),
        };
        try {
          const x = await applySite(s, web, one, { email: email.trim() || undefined }, setJob);
          got.push({
            domain: dom,
            ok: true,
            message: x.httpsError
              ? tr('сайт есть, сертификат не выпущен', 'site saved, no certificate')
              : x.https
                ? 'HTTPS'
                : 'HTTP',
          });
        } catch (e) {
          got.push({
            domain: dom,
            ok: false,
            message: (e instanceof Error ? e.message : String(e)).split('\n').slice(-1)[0],
          });
        }
        setBatch([...got]);
      }
      if (extra.length) serverChanged('sites', id);
      sites.refresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const remove = () => {
    const s = getServer(id);
    if (!s || !existing) return;
    const go = async (withCert: boolean) => {
      setBusy(true);
      try {
        await removeManagedSite(s, existing, withCert);
        serverChanged('sites', id);
        router.back();
      } catch (e) {
        notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
        setBusy(false);
      }
    };
    showSheet(
      tr(`Удалить сайт ${existing.domain}?`, `Remove site ${existing.domain}?`),
      tr(
        'Домен перестанет открываться. Приложения, папки и файлы не тронутся.',
        'The domain stops opening. Apps, folders and files are not touched.',
      ),
      certless && existing.cert.length
        ? [
            {
              text: tr('Удалить сайт и сертификат', 'Remove the site and certificate'),
              destructive: true,
              run: () => void go(true),
            },
            {
              text: tr(
                'Удалить сайт, сертификат оставить',
                'Remove the site, keep the certificate',
              ),
              run: () => void go(false),
            },
          ]
        : [
            {
              text: tr('Удалить сайт', 'Remove the site'),
              destructive: true,
              run: () => void go(false),
            },
          ],
    );
  };

  const switchKind = (k: SiteKind) => {
    const patch: Partial<SiteSpec> = { kind: k };
    if ((k === 'static' || k === 'php') && !spec.root)
      patch.root = `/var/www/${spec.domain.trim().toLowerCase() || 'site'}`;
    set(patch);
  };

  const loading = (!det.data && !det.error) || (!!editDomain && !sites.data && !sites.error);
  const kindInfo = KINDS.find((k) => k.k === spec.kind)!;
  const url = `${done?.https ? 'https' : 'http'}://${full.domain}`;

  return (
    <Screen>
      <Stack.Screen options={{ title: isNew ? tr('Новый сайт', 'New site') : current }} />
      <ErrorText error={det.error ?? sites.error} />
      {loading && <ActivityIndicator style={styles.pad} />}
      {!loading && editDomain && !existing && sites.data && (
        <ThemedText themeColor="textSecondary" style={styles.pad}>
          {tr(
            'Этот сайт настроен не приложением — его конфиг можно править в «Веб-сервер».',
            'This site wasn’t set up by the app — edit its config in Web server.',
          )}
        </ThemedText>
      )}
      {!loading && (isNew || existing) && (
        <>
          {isNew && (
            <ThemedText type="small" themeColor="textSecondary" style={styles.pad}>
              {forName
                ? tr(
                    `Домен для «${forName}». Сначала направьте A-запись домена на IP этого сервера и откройте порты 80 и 443.`,
                    `A domain for “${forName}”. First point the domain’s A record at this server’s IP and open ports 80 and 443.`,
                  )
                : tr(
                    'Сначала направьте A-запись домена на IP этого сервера и откройте порты 80 и 443.',
                    'First point the domain’s A record at this server’s IP and open ports 80 and 443.',
                  )}
            </ThemedText>
          )}

          <ListSection
            header={tr('Что открывает домен', 'What the domain opens')}
            footer={kindInfo.hint}>
            <View style={[styles.form, styles.chips]}>
              {KINDS.map((k) => (
                <Chip
                  key={k.k}
                  label={k.label}
                  active={spec.kind === k.k}
                  disabled={!!web && !webSupports(web, k.k)}
                  onPress={() => switchKind(k.k)}
                />
              ))}
            </View>
          </ListSection>

          <ListSection header={tr('Домен', 'Domain')}>
            <View style={styles.form}>
              <Input
                value={spec.domain}
                onChangeText={(v) => set({ domain: v.trim().toLowerCase() })}
                editable={isNew}
                placeholder="app.example.com"
                keyboardType="url"
              />
              <Input
                value={aliasText}
                onChangeText={setAliasText}
                placeholder={tr(
                  'Другие домены через запятую (необязательно)',
                  'More domains, comma separated (optional)',
                )}
                keyboardType="url"
              />
              <SwitchRow
                label={tr(
                  `И www.${spec.domain || 'домен'} → на основной`,
                  `And www.${spec.domain || 'domain'} → to the main one`,
                )}
                value={spec.www}
                onChange={(www) => set({ www })}
              />
              {isNew && (
                <>
                  <Input
                    multiline
                    value={batchText}
                    onChangeText={setBatchText}
                    placeholder={tr(
                      'Ещё сайты с такими же настройками — по домену в строке (необязательно)',
                      'More sites with the same settings — one domain per line (optional)',
                    )}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="url"
                    style={styles.batch}
                    textAlignVertical="top"
                  />
                  {batchDomains.length > 0 && (
                    <ThemedText
                      type="small"
                      style={{ color: badBatch.length ? theme.danger : theme.textSecondary }}>
                      {badBatch.length
                        ? tr(`Неверный домен: ${badBatch[0]}`, `Invalid domain: ${badBatch[0]}`)
                        : tr(
                            `Будет создано сайтов: ${batchDomains.length + 1}. Каждый — отдельно, со своим сертификатом.`,
                            `Sites to create: ${batchDomains.length + 1}. Each separately, with its own certificate.`,
                          )}
                    </ThemedText>
                  )}
                </>
              )}
              {clash && (
                <ThemedText type="small" style={{ color: theme.danger }}>
                  {tr(
                    `Это имя уже у сайта ${clash.domain}`,
                    `This name already belongs to ${clash.domain}`,
                  )}
                </ThemedText>
              )}
            </View>
          </ListSection>

          {spec.kind === 'proxy' && (
            <ListSection
              header={tr('Куда ведёт', 'Where it goes')}
              footer={tr(
                'Путь «/» — весь сайт. Например /api/ → порт 3001, остальное → 5173. «Убрать путь»: приложение получит /users вместо /api/users.',
                'Path “/” is the whole site. For example /api/ → port 3001, the rest → 5173. “Strip path”: the app gets /users instead of /api/users.',
              )}>
              {spec.routes.map((r, i) => (
                <View
                  key={i}
                  style={[
                    styles.route,
                    i > 0 && {
                      borderTopColor: theme.border,
                      borderTopWidth: StyleSheet.hairlineWidth,
                    },
                  ]}>
                  <View style={styles.routeLine}>
                    <Input
                      value={r.path}
                      onChangeText={(path) => setRoute(i, { path })}
                      placeholder="/"
                      style={styles.pathInput}
                    />
                    <ThemedText themeColor="textSecondary">→</ThemedText>
                    <Input
                      value={r.host}
                      onChangeText={(host) => setRoute(i, { host })}
                      placeholder="127.0.0.1"
                      style={styles.flex}
                    />
                    <Input
                      value={r.port ? String(r.port) : ''}
                      onChangeText={(v) => setRoute(i, { port: Number(v.replace(/\D/g, '')) || 0 })}
                      placeholder={tr('порт', 'port')}
                      keyboardType="number-pad"
                      style={styles.portInput}
                    />
                  </View>
                  <View style={styles.routeLine}>
                    {normPath(r.path) !== '/' && (
                      <Chip
                        label={tr('Убрать путь', 'Strip path')}
                        active={r.strip}
                        onPress={() => setRoute(i, { strip: !r.strip })}
                      />
                    )}
                    {spec.routes.length > 1 && (
                      <Chip
                        label={tr('Удалить', 'Remove')}
                        tone="danger"
                        onPress={() => set({ routes: spec.routes.filter((_, j) => j !== i) })}
                      />
                    )}
                  </View>
                </View>
              ))}
              <ListRow
                icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
                iconColor="#34C759"
                title={tr('Добавить путь', 'Add a path')}
                onPress={() =>
                  set({
                    routes: [
                      ...spec.routes,
                      {
                        path: spec.routes.some((x) => normPath(x.path) === '/api/') ? '/' : '/api/',
                        host: '127.0.0.1',
                        port: 0,
                        strip: false,
                      },
                    ],
                  })
                }
              />
            </ListSection>
          )}

          {(spec.kind === 'static' || spec.kind === 'php') && (
            <ListSection
              header={tr('Папка сайта', 'Site folder')}
              footer={tr(
                'Если папки нет — создам с заглушкой index.html. Файлы .env, .git и другие скрытые снаружи не отдаются.',
                'If the folder doesn’t exist it is created with a placeholder index.html. .env, .git and other hidden files are never served.',
              )}>
              <View style={styles.form}>
                <Input
                  value={spec.root}
                  onChangeText={(root) => set({ root })}
                  placeholder="/var/www/site"
                />
                {spec.kind === 'static' && (
                  <SwitchRow
                    label={tr(
                      'Одностраничное приложение (React, Vue…)',
                      'Single-page app (React, Vue…)',
                    )}
                    hint={tr(
                      'Неизвестные пути отдают index.html',
                      'Unknown paths serve index.html',
                    )}
                    value={spec.spa}
                    onChange={(spa) => set({ spa })}
                  />
                )}
              </View>
            </ListSection>
          )}

          {spec.kind === 'redirect' && (
            <ListSection header={tr('Куда пересылать', 'Where to send')}>
              <View style={styles.form}>
                <Input
                  value={spec.target}
                  onChangeText={(target) => set({ target })}
                  placeholder="https://new.example.com"
                  keyboardType="url"
                />
                <SwitchRow
                  label={tr('Сохранять путь', 'Keep the path')}
                  hint={tr('/blog/1 → https://new…/blog/1', '/blog/1 → https://new…/blog/1')}
                  value={spec.keepPath}
                  onChange={(keepPath) => set({ keepPath })}
                />
                <SwitchRow
                  label={tr('Постоянный (301)', 'Permanent (301)')}
                  hint={tr(
                    'Выключите, если редирект временный (302)',
                    'Turn off for a temporary redirect (302)',
                  )}
                  value={spec.permanent}
                  onChange={(permanent) => set({ permanent })}
                />
              </View>
            </ListSection>
          )}

          {isNew && d && (
            <ListSection
              header={tr('Веб-сервер', 'Web server')}
              footer={
                webBlocked.ok
                  ? web === 'traefik' || web === 'caddy-docker'
                    ? tr(
                        'В Docker — только прокси и редиректы.',
                        'In Docker — proxy and redirects only.',
                      )
                    : undefined
                  : webBlocked.why
              }>
              <View style={[styles.form, styles.chips]}>
                {(['nginx', 'caddy', 'traefik', 'apache'] as ProxyWeb[])
                  .filter((w) => w !== 'apache' || d.have.includes('apache'))
                  .map((w) => (
                    <Chip
                      key={w}
                      label={`${WEB_LABEL[w]}${d.running === w ? ' ✓' : ''}`}
                      active={chosenProxy === w}
                      onPress={() => setWebPick(w)}
                    />
                  ))}
              </View>
            </ListSection>
          )}
          {!isNew && web && (
            <ThemedText type="small" themeColor="textSecondary" style={styles.pad}>
              {tr('Веб-сервер', 'Web server')}: {WEB_LABEL[web]} · {existing?.file}
            </ThemedText>
          )}

          <ListSection
            header="HTTPS"
            footer={
              certless
                ? tr(
                    'Сертификат Let’s Encrypt через certbot, с редиректом на https и автопродлением. Не вышло — сайт останется на http.',
                    'A Let’s Encrypt certificate via certbot, with an https redirect and auto-renewal. If it fails the site stays on http.',
                  )
                : tr(
                    `${web ? WEB_LABEL[web] : ''} сам получает и продлевает сертификат.`,
                    `${web ? WEB_LABEL[web] : ''} gets and renews the certificate itself.`,
                  )
            }>
            <View style={styles.form}>
              <SwitchRow
                label={tr('Сертификат и HTTPS', 'Certificate and HTTPS')}
                value={spec.https}
                onChange={(https) => set({ https })}
              />
              {spec.https && certless && !existing?.cert.length && (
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

          <Pressable onPress={() => setMore(!more)} style={styles.pad}>
            <ThemedText style={{ color: theme.accent }}>
              {more
                ? tr('Скрыть дополнительное', 'Hide extra settings')
                : tr('Пароль, доступ по IP, лимиты…', 'Password, IP access, limits…')}
            </ThemedText>
          </Pressable>

          {more && (
            <>
              <ListSection
                header={tr('Пароль на сайт', 'Site password')}
                footer={tr(
                  'Браузер спросит логин и пароль (Basic Auth). Удобно для админок и тестовых сайтов.',
                  'The browser asks for a login and password (Basic Auth). Handy for admin panels and staging.',
                )}>
                <View style={styles.form}>
                  <SwitchRow
                    label={tr('Закрыть паролем', 'Password-protect')}
                    value={authOn}
                    onChange={setAuthOn}
                  />
                  {authOn && (
                    <>
                      <Input
                        value={spec.auth?.user ?? 'admin'}
                        onChangeText={(user) =>
                          set({ auth: { user, hash: spec.auth?.hash ?? '' } })
                        }
                        placeholder={tr('Логин', 'Login')}
                      />
                      <Input
                        value={password}
                        onChangeText={setPassword}
                        secureTextEntry
                        placeholder={
                          existing?.spec.auth?.hash
                            ? tr(
                                'Новый пароль (пусто — оставить прежний)',
                                'New password (empty: keep)',
                              )
                            : tr('Пароль', 'Password')
                        }
                      />
                    </>
                  )}
                </View>
              </ListSection>

              <ListSection
                header={tr('Доступ только с адресов', 'Access only from addresses')}
                footer={tr(
                  'IP или подсети через запятую (например офис и VPN). Пусто — открыт всем. Проверка сертификата остаётся открытой.',
                  'IPs or subnets, comma separated (e.g. office and VPN). Empty: open to all. The certificate check stays open.',
                )}>
                <View style={styles.form}>
                  <Input
                    value={allowText}
                    onChangeText={setAllowText}
                    placeholder="203.0.113.5, 10.0.0.0/8"
                  />
                </View>
              </ListSection>

              <ListSection header={tr('Лимиты', 'Limits')}>
                <View style={styles.form}>
                  <Field label={tr('Максимальный размер загрузки, МБ', 'Max upload size, MB')}>
                    <Input
                      value={String(spec.maxBodyMb || '')}
                      onChangeText={(v) => set({ maxBodyMb: Number(v.replace(/\D/g, '')) || 0 })}
                      keyboardType="number-pad"
                    />
                  </Field>
                  {spec.kind === 'proxy' && (
                    <>
                      <Field label={tr('Ожидание ответа, сек', 'Response timeout, sec')}>
                        <Input
                          value={String(spec.timeoutSec || '')}
                          onChangeText={(v) =>
                            set({ timeoutSec: Number(v.replace(/\D/g, '')) || 0 })
                          }
                          keyboardType="number-pad"
                        />
                      </Field>
                      <SwitchRow
                        label="WebSocket"
                        hint={tr(
                          'Нужен для чатов, live-обновлений, Socket.IO',
                          'Needed for chats, live updates, Socket.IO',
                        )}
                        value={spec.websocket}
                        onChange={(websocket) => set({ websocket })}
                      />
                    </>
                  )}
                </View>
              </ListSection>
            </>
          )}

          {busy && (
            <JobLog title={tr('Настраиваю сайт…', 'Setting up the site…')} job={job} running />
          )}
          <ErrorText error={error} />
          {batch.length > 0 && (
            <BulkResults
              rows={batch.map((b) => ({ line: b.domain, ok: b.ok, message: b.message }))}
            />
          )}
          {done && (
            <View style={[styles.note, { backgroundColor: theme.backgroundElement }]}>
              <ThemedText style={{ color: theme.success }}>
                {tr(`Сохранено: ${url}`, `Saved: ${url}`)}
              </ThemedText>
              {done.httpsError && (
                <ThemedText type="small" style={{ color: theme.warning }}>
                  {tr('Сертификат не выпущен', 'Certificate not issued')}: {done.httpsError}
                </ThemedText>
              )}
              <Chip
                label={tr('Открыть', 'Open')}
                tone="accent"
                onPress={() => Linking.openURL(url).catch(() => {})}
              />
            </View>
          )}
          {!busy && (errs.length > 0 || authNeedsPw) && (full.domain || !isNew) ? (
            <ThemedText type="small" themeColor="textSecondary" style={styles.pad}>
              {authNeedsPw ? tr('Введите пароль', 'Enter a password') : errs[0]}
            </ThemedText>
          ) : null}
          <Button
            title={
              isNew
                ? batchDomains.length
                  ? tr(
                      `Создать сайты: ${batchDomains.length + 1}`,
                      `Create sites: ${batchDomains.length + 1}`,
                    )
                  : tr('Создать сайт', 'Create site')
                : tr('Сохранить', 'Save')
            }
            loading={busy}
            disabled={
              busy ||
              !web ||
              !webBlocked.ok ||
              errs.length > 0 ||
              authNeedsPw ||
              !!clash ||
              (isNew && badBatch.length > 0)
            }
            onPress={save}
          />
          {existing && (
            <ListSection>
              <ListRow
                icon={{ ios: 'trash.fill', android: 'delete', web: 'delete' }}
                iconColor="#FF3B30"
                title={tr('Удалить сайт', 'Remove site')}
                titleColor="#FF3B30"
                onPress={busy ? undefined : remove}
              />
            </ListSection>
          )}
        </>
      )}
    </Screen>
  );
}

function SwitchRow({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint?: string;
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <View style={styles.switchRow}>
      <View style={styles.flex}>
        <ThemedText>{label}</ThemedText>
        {hint ? (
          <ThemedText type="small" themeColor="textSecondary">
            {hint}
          </ThemedText>
        ) : null}
      </View>
      <Switch value={value} onValueChange={onChange} />
    </View>
  );
}

const styles = StyleSheet.create({
  batch: { minHeight: 80 },
  pad: { paddingHorizontal: Spacing.three },
  form: { padding: Spacing.three, gap: Spacing.two },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  route: { padding: Spacing.three, gap: Spacing.two },
  routeLine: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two, flexWrap: 'wrap' },
  pathInput: { width: 96 },
  portInput: { width: 76 },
  flex: { flex: 1 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  note: { borderRadius: 12, padding: Spacing.three, gap: 6 },
});
