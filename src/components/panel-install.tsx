import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, ErrorText, Field, Input, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';
import type { JobProgress } from '@/lib/jobs';
import {
  busyServer,
  INSTALL_FIELDS,
  INSTALL_INFO,
  installPanel,
  supportedText,
  supportsInstall,
  type InstallablePanel,
} from '@/lib/panel-install';
import { useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';

// Free ones first; Webmin last among them, as it hosts nothing.
const ORDER: InstallablePanel[] = [
  'hestia',
  'fastpanel',
  'aapanel',
  'cyberpanel',
  'virtualmin',
  'webmin',
  'ispmanager',
  'plesk',
  'cpanel',
];

/** Notes shown once the install is done: where to log in, what to do next. */
function afterInstall(panel: InstallablePanel, username: string) {
  switch (panel) {
    case 'hestia':
      return tr(
        'Hestia просит перезагрузить сервер, прежде чем работать с ней: это кнопка «Перезагрузить» на главном экране сервера.',
        'Hestia asks for a server restart before you use it: the Reboot button on the server’s main screen.',
      );
    case 'aapanel':
      return tr(
        `Логин — ${username}, пароль — заданный вами. Веб-сервер, PHP и базы выберите в самой панели при первом входе.`,
        `Login is ${username} with the password you set. Pick the web server, PHP and databases in the panel on first login.`,
      );
    case 'cyberpanel':
      return tr(
        'Логин — admin, пароль — заданный вами.',
        'Login is admin with the password you set.',
      );
    case 'webmin':
      return tr(
        'Логин — root, пароль — заданный вами.',
        'Login is root with the password you set.',
      );
    case 'plesk':
    case 'virtualmin':
      return tr(
        '«Войти без пароля» откроет панель по одноразовой ссылке. Plesk при первом входе попросит задать пароль администратора и e-mail.',
        '“Log in without a password” opens the panel with a one-time link. Plesk asks for an admin password and e-mail on first login.',
      );
    case 'cpanel':
      return tr(
        '«Войти без пароля» откроет WHM по одноразовой ссылке. При первом входе WHM попросит принять лицензию и настроить серверы имён.',
        '“Log in without a password” opens WHM with a one-time link. On first login WHM asks you to accept the license and set name servers.',
      );
    default:
      return '';
  }
}

/** No panel on the server: offer to install one (clean servers only). */
export function PanelInstall({
  serverId,
  onInstalled,
}: {
  serverId: string;
  onInstalled?: () => void;
}) {
  const theme = useTheme();
  const platform = useServerPlatform(serverId);
  const [panel, setPanel] = useState<InstallablePanel | null>(null);
  const [hostname, setHostname] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [username, setUsername] = useState('');
  const [key, setKey] = useState('');
  const [bundle, setBundle] = useState<'LAMP' | 'LEMP'>('LAMP');
  const [job, setJob] = useTaskState<JobProgress | null>('PanelInstall.job', null);
  const [running, setRunning] = useBusyState(false, 'PanelInstall.running');
  const [error, setError] = useState<unknown>(null);

  const ok = panel && supportsInstall(panel, platform);
  const fields = panel ? INSTALL_FIELDS[panel] : [];
  const has = (f: (typeof fields)[number]) => !!ok && fields.includes(f);
  const ready =
    ok &&
    (!has('hostname') || hostname.includes('.')) &&
    (!has('email') || email.includes('@')) &&
    (!has('username') || username.length >= 2) &&
    (!has('password') || password.length >= 8) &&
    (!has('key') || key.length >= 8);

  const install = async () => {
    const s = getServer(serverId);
    if (!s || !panel) return;
    setError(null);
    // Webmin leaves the web stack and mail alone.
    const takesOver = panel !== 'webmin';
    const found = takesOver ? await busyServer(s).catch(() => []) : [];
    const info = INSTALL_INFO[panel];
    const yes = await confirmAction(
      tr(`Установить ${info.name}?`, `Install ${info.name}?`),
      [
        takesOver
          ? tr(
              `Панель возьмёт на себя веб-сервер, базы данных и почту. Установка займёт до ${info.minutes} минут, сервер всё это время будет занят.`,
              `The panel takes over the web server, databases and mail. It takes up to ${info.minutes} minutes and keeps the server busy.`,
            )
          : tr(
              `Webmin ставится из своего репозитория и ничего на сервере не перенастраивает. Займёт пару минут.`,
              `Webmin installs from its own repository and reconfigures nothing on the server. Takes a couple of minutes.`,
            ),
        found.length
          ? tr(
              `⚠️ На сервере уже есть: ${found.join(', ')}. Установщики панелей рассчитаны на чистый сервер — он может отказаться или перенастроить эти программы.`,
              `⚠️ The server already has: ${found.join(', ')}. Panel installers expect a clean server — it may refuse or reconfigure these.`,
            )
          : takesOver
            ? tr('Сервер выглядит чистым.', 'The server looks clean.')
            : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      tr('Установить', 'Install'),
      found.length > 0,
    );
    if (!yes) return;
    setRunning(true);
    setJob(null);
    try {
      await installPanel(s, panel, { hostname, email, password, key, username, bundle }, setJob);
      notify(
        tr(`${info.name} установлена`, `${info.name} installed`),
        [
          tr(
            'Панель появится на этом экране. Вход — через туннель, без открытия порта.',
            'The panel shows up on this screen. Log in through the tunnel, no open port needed.',
          ),
          afterInstall(panel, username),
        ]
          .filter(Boolean)
          .join('\n\n'),
      );
      setPassword('');
      setKey('');
      onInstalled?.();
    } catch (e) {
      setError(e);
    } finally {
      setRunning(false);
    }
  };

  return (
    <>
      <ListSection
        header={tr('Панель управления не найдена', 'No control panel found')}
        footer={tr(
          'Искали ISPmanager, FASTPANEL, Hestia, Vesta, aaPanel, cPanel, Plesk, CyberPanel, Webmin и Virtualmin. Без панели сайты, сертификаты и базы управляются разделами приложения напрямую.',
          'Looked for ISPmanager, FASTPANEL, Hestia, Vesta, aaPanel, cPanel, Plesk, CyberPanel, Webmin and Virtualmin. Without a panel, the app’s own screens manage sites, certificates and databases directly.',
        )}>
        <ListRow
          icon={{ ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }}
          iconColor="#34C759"
          title={tr('Сервером управляет приложение', 'The app manages this server')}
        />
      </ListSection>

      <ListSection
        header={tr('Установить панель', 'Install a panel')}
        footer={
          panel
            ? `${INSTALL_INFO[panel].text}\n${tr('Поддерживаются:', 'Supported:')} ${supportedText(panel)}.`
            : tr(
                'Только на чистый сервер: панель настраивает веб-сервер, базы и почту под себя (кроме Webmin — он ничего не меняет). Vesta не предлагается: она заброшена и не ставится на нынешние системы.',
                'Clean servers only: the panel sets up the web server, databases and mail its own way (except Webmin, which changes nothing). Vesta isn’t offered: it’s abandoned and doesn’t install on current systems.',
              )
        }>
        <View style={styles.form}>
          <View style={styles.chips}>
            {ORDER.map((p) => (
              <Chip
                key={p}
                label={INSTALL_INFO[p].name}
                active={panel === p}
                onPress={() => setPanel(p)}
              />
            ))}
          </View>
          {panel && !ok && (
            <ThemedText style={[styles.small, { color: theme.danger }]}>
              {tr(
                `${INSTALL_INFO[panel].name} не ставится на ${platform?.pretty ?? 'эту систему'}.`,
                `${INSTALL_INFO[panel].name} doesn’t install on ${platform?.pretty ?? 'this system'}.`,
              )}
            </ThemedText>
          )}
          {has('hostname') && (
            <Field
              label={tr('Имя сервера', 'Host name')}
              hint={tr(
                'Полное, с точкой: panel.example.com. Станет именем хоста сервера.',
                'Fully qualified: panel.example.com. Becomes the server’s host name.',
              )}>
              <Input
                value={hostname}
                onChangeText={(t) => setHostname(t.trim())}
                placeholder="panel.example.com"
                autoCapitalize="none"
              />
            </Field>
          )}
          {has('email') && (
            <Field label="E-mail">
              <Input
                value={email}
                onChangeText={(t) => setEmail(t.trim())}
                keyboardType="email-address"
                autoCapitalize="none"
              />
            </Field>
          )}
          {has('username') && (
            <Field
              label={tr('Логин администратора', 'Administrator login')}
              hint={
                panel === 'hestia'
                  ? tr(
                      'Латиница; не должно совпадать с существующим пользователем системы (на облачных Debian часто уже есть admin)',
                      'Latin letters; must not match an existing system user (cloud Debian images often already have admin)',
                    )
                  : tr('Латиница и цифры', 'Latin letters and digits')
              }>
              <Input
                value={username}
                onChangeText={(t) => setUsername(t.trim())}
                placeholder={panel === 'hestia' ? 'hestia' : 'admin'}
                autoCapitalize="none"
              />
            </Field>
          )}
          {has('password') && (
            <Field
              label={tr('Пароль администратора', 'Administrator password')}
              hint={tr('От 8 символов', '8+ characters')}>
              <Input
                value={password}
                onChangeText={setPassword}
                secureTextEntry
                textContentType="newPassword"
              />
            </Field>
          )}
          {has('key') && (
            <Field label={tr('Ключ активации', 'Activation key')}>
              <Input value={key} onChangeText={(t) => setKey(t.trim())} autoCapitalize="none" />
            </Field>
          )}
          {has('bundle') && (
            <Field label={tr('Веб-сервер', 'Web server')}>
              <View style={styles.chips}>
                <Chip
                  label="Apache (LAMP)"
                  active={bundle === 'LAMP'}
                  onPress={() => setBundle('LAMP')}
                />
                <Chip
                  label="Nginx (LEMP)"
                  active={bundle === 'LEMP'}
                  onPress={() => setBundle('LEMP')}
                />
              </View>
            </Field>
          )}
          {ok && (
            <Button
              title={tr(
                `Установить ${INSTALL_INFO[panel!].name}`,
                `Install ${INSTALL_INFO[panel!].name}`,
              )}
              loading={running}
              disabled={!ready || running}
              onPress={install}
            />
          )}
          <ErrorText error={error} />
        </View>
      </ListSection>
      {(running || job) && (
        <JobLog
          title={tr('Установка панели', 'Installing the panel')}
          job={job}
          running={running}
        />
      )}
    </>
  );
}

const styles = StyleSheet.create({
  form: { padding: 12, gap: 10 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  small: { fontSize: 13 },
});
