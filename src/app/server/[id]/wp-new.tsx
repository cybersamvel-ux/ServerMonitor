import * as Clipboard from 'expo-clipboard';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Alert, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, Input } from '@/components/ui';
import { SkeletonLines } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { parseWebDetect, WEB_DETECT } from '@/lib/docker-extras';
import { isEn, tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { validDomain } from '@/lib/ssl';
import { createWpSite, validEmail, validLogin, type NewWpOpts } from '@/lib/wp';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';
import { wpSitesChanged } from '@/lib/wp-events';

type Web = NewWpOpts['web'];
const WEBS: { key: Web; label: string }[] = [
  { key: 'nginx', label: 'nginx' },
  { key: 'apache', label: 'Apache' },
  { key: 'caddy', label: 'Caddy' },
];

/** A new WordPress site in one go: PHP-FPM, MariaDB, WordPress, web server, certificate. */
export default function WpNewScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const detect = useShellQuery(id, WEB_DETECT, (r) => parseWebDetect(r.stdout), { root: true });
  const [domain, setDomain] = useState('');
  const [title, setTitle] = useState('');
  const [admin, setAdmin] = useState('');
  const [email, setEmail] = useState('');
  const [locale, setLocale] = useState<NewWpOpts['locale']>(isEn ? 'en_US' : 'ru_RU');
  const [chosen, setChosen] = useState<Web | null>(null);
  const [https, setHttps] = useState(true);
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [busy, setBusy] = useBusyState(false, 'busy');
  const [error, setError] = useState<string | null>(null);

  const d = detect.data;
  const running =
    d?.running === 'apache'
      ? 'apache'
      : d?.running === 'nginx' || d?.running === 'caddy'
        ? d.running
        : null;
  const web: Web = chosen ?? running ?? 'nginx';
  // Another web server on :80 would clash with a new one.
  const clash = running && running !== web;
  const dom = domain.trim().toLowerCase();
  const ok =
    validDomain(dom) &&
    title.trim().length > 0 &&
    validLogin(admin.trim()) &&
    validEmail(email.trim()) &&
    !clash;

  const create = async () => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr('Создать сайт?', 'Create the site?'),
        tr(
          `${dom} в /var/www/${dom}: при необходимости поставятся PHP-FPM, MariaDB и ${web}, создастся база и пользователь, установится WordPress${https ? ' и сертификат Let’s Encrypt' : ''}. Домен уже должен указывать на этот сервер.`,
          `${dom} in /var/www/${dom}: PHP-FPM, MariaDB and ${web} are installed if needed, a database and user created, WordPress installed${https ? ' with a Let’s Encrypt certificate' : ''}. The domain must already point to this server.`,
        ),
        tr('Создать', 'Create'),
        false,
      ))
    )
      return;
    setBusy(true);
    setJob(null);
    setError(null);
    try {
      const r = await createWpSite(
        s,
        {
          domain: dom,
          title: title.trim(),
          admin: admin.trim(),
          email: email.trim(),
          locale,
          web,
          https,
        },
        setJob,
      );
      wpSitesChanged(id);
      // Either way the next screen is the new site; back from it leads to the list.
      const openSite = () =>
        router.replace({ pathname: '/server/[id]/wp-site', params: { id, path: r.path } });
      Alert.alert(
        tr('Сайт готов', 'The site is ready'),
        `${r.url}/wp-admin/\n${tr('Логин', 'Login')}: ${admin.trim()}\n${tr('Пароль', 'Password')}: ${r.password}\n\n${tr('Пароль показывается один раз.', 'The password is shown only once.')}${r.httpsError ? `\n\n${tr('HTTPS не настроился', 'HTTPS failed')}: ${r.httpsError}` : ''}`,
        [
          {
            text: tr('Скопировать пароль', 'Copy the password'),
            onPress: () => {
              void Clipboard.setStringAsync(r.password);
              openSite();
            },
          },
          { text: tr('Открыть сайт', 'Open the site'), onPress: openSite },
        ],
        { cancelable: false },
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <Stack.Screen options={{ title: tr('Новый сайт', 'New site') }} />
      <ListSection header={tr('Сайт', 'Site')}>
        <View style={styles.form}>
          <Input
            value={domain}
            onChangeText={setDomain}
            placeholder={tr('Домен, например blog.example.com', 'Domain, e.g. blog.example.com')}
            keyboardType="url"
          />
          <Input
            value={title}
            onChangeText={setTitle}
            placeholder={tr('Название сайта', 'Site title')}
            autoCapitalize="sentences"
          />
          <View style={styles.chips}>
            <Chip label="Русский" active={locale === 'ru_RU'} onPress={() => setLocale('ru_RU')} />
            <Chip label="English" active={locale === 'en_US'} onPress={() => setLocale('en_US')} />
          </View>
        </View>
      </ListSection>

      <ListSection
        header={tr('Администратор', 'Administrator')}
        footer={tr(
          'Пароль сгенерируется на сервере и покажется в конце.',
          'The password is generated on the server and shown at the end.',
        )}>
        <View style={styles.form}>
          <Input
            value={admin}
            onChangeText={setAdmin}
            placeholder={tr('Логин (не admin)', 'Login (not admin)')}
          />
          <Input
            value={email}
            onChangeText={setEmail}
            placeholder="Email"
            keyboardType="email-address"
          />
        </View>
      </ListSection>

      <ListSection
        header={tr('Веб-сервер', 'Web server')}
        footer={
          clash
            ? tr(
                `На порту 80 уже работает ${running} — выберите его.`,
                `${running} already runs on port 80 — pick it.`,
              )
            : tr(
                'Поддерживаются Debian/Ubuntu и RHEL-подобные системы. Caddy выпускает сертификат сам.',
                'Debian/Ubuntu and RHEL-like systems are supported. Caddy gets the certificate by itself.',
              )
        }>
        <View style={styles.form}>
          {detect.loading && !d ? (
            <SkeletonLines lines={2} />
          ) : (
            <View style={styles.chips}>
              {WEBS.map((w) => (
                <Chip
                  key={w.key}
                  label={running === w.key ? `${w.label} ✓` : w.label}
                  active={web === w.key}
                  onPress={() => setChosen(w.key)}
                />
              ))}
            </View>
          )}
          <View style={styles.chips}>
            <Chip
              label={tr('HTTPS (Let’s Encrypt)', 'HTTPS (Let’s Encrypt)')}
              active={https}
              onPress={() => setHttps((v) => !v)}
            />
          </View>
        </View>
      </ListSection>

      <Button
        title={tr('Создать сайт', 'Create the site')}
        loading={busy}
        disabled={!ok || busy}
        onPress={create}
      />
      {error && (
        <ThemedText style={styles.error} type="small">
          {error}
        </ThemedText>
      )}
      {(job || busy) && <JobLog title="WordPress" job={job} running={busy} />}
    </Screen>
  );
}

const styles = StyleSheet.create({
  form: { padding: Spacing.three, gap: Spacing.two },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  error: { color: '#FF3B30', marginTop: Spacing.two },
});
