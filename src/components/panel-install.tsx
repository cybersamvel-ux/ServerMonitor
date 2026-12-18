import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, ErrorText, Field, Input, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import {
  busyServer,
  INSTALL_INFO,
  installPanel,
  supportedText,
  supportsInstall,
  type InstallablePanel,
} from '@/lib/panel-install';
import { useServerPlatform } from '@/lib/platform';
import { getServer } from '@/lib/servers';

const ORDER: InstallablePanel[] = ['hestia', 'fastpanel', 'ispmanager'];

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
  const [job, setJob] = useState<JobProgress | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const ok = panel && supportsInstall(panel, platform);
  const ready =
    ok &&
    (panel === 'hestia'
      ? hostname.includes('.') &&
        email.includes('@') &&
        password.length >= 8 &&
        username.length >= 2
      : panel === 'ispmanager'
        ? key.length >= 8
        : true);

  const install = async () => {
    const s = getServer(serverId);
    if (!s || !panel) return;
    setError(null);
    const found = await busyServer(s).catch(() => []);
    const info = INSTALL_INFO[panel];
    const yes = await confirmAction(
      tr(`Установить ${info.name}?`, `Install ${info.name}?`),
      [
        tr(
          `Панель возьмёт на себя веб-сервер, базы данных и почту. Установка займёт до ${info.minutes} минут, сервер всё это время будет занят.`,
          `The panel takes over the web server, databases and mail. It takes up to ${info.minutes} minutes and keeps the server busy.`,
        ),
        found.length
          ? tr(
              `⚠️ На сервере уже есть: ${found.join(', ')}. Установщики панелей рассчитаны на чистый сервер — он может отказаться или перенастроить эти программы.`,
              `⚠️ The server already has: ${found.join(', ')}. Panel installers expect a clean server — it may refuse or reconfigure these.`,
            )
          : tr('Сервер выглядит чистым.', 'The server looks clean.'),
      ].join('\n\n'),
      tr('Установить', 'Install'),
      found.length > 0,
    );
    if (!yes) return;
    setRunning(true);
    setJob(null);
    try {
      await installPanel(s, panel, { hostname, email, password, key, username }, setJob);
      notify(
        tr(`${info.name} установлена`, `${info.name} installed`),
        [
          tr(
            'Панель появится на этом экране. Вход — через туннель, без открытия порта.',
            'The panel shows up on this screen. Log in through the tunnel, no open port needed.',
          ),
          panel === 'hestia'
            ? tr(
                'Hestia просит перезагрузить сервер, прежде чем работать с ней: это кнопка «Перезагрузить» на главном экране сервера.',
                'Hestia asks for a server restart before you use it: the Reboot button on the server’s main screen.',
              )
            : '',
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
          'Искали ISPmanager, FASTPANEL, Hestia, Vesta, aaPanel, cPanel, Plesk, CyberPanel и Webmin. Без панели сайты, сертификаты и базы управляются разделами приложения напрямую.',
          'Looked for ISPmanager, FASTPANEL, Hestia, Vesta, aaPanel, cPanel, Plesk, CyberPanel and Webmin. Without a panel, the app’s own screens manage sites, certificates and databases directly.',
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
                'Только на чистый сервер: панель настраивает веб-сервер, базы и почту под себя.',
                'Clean servers only: the panel sets up the web server, databases and mail its own way.',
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
          {ok && panel === 'hestia' && (
            <>
              <Field
                label={tr('Имя сервера', 'Host name')}
                hint={tr(
                  'Полное, с точкой: panel.example.com',
                  'Fully qualified: panel.example.com',
                )}>
                <Input
                  value={hostname}
                  onChangeText={(t) => setHostname(t.trim())}
                  placeholder="panel.example.com"
                />
              </Field>
              <Field label="E-mail">
                <Input
                  value={email}
                  onChangeText={(t) => setEmail(t.trim())}
                  keyboardType="email-address"
                />
              </Field>
              <Field
                label={tr('Имя администратора', 'Administrator name')}
                hint={tr(
                  'Латиница; не должно совпадать с существующим пользователем системы (на облачных Debian часто уже есть admin)',
                  'Latin letters; must not match an existing system user (cloud Debian images often already have admin)',
                )}>
                <Input
                  value={username}
                  onChangeText={(t) => setUsername(t.trim())}
                  placeholder="hestia"
                />
              </Field>
              <Field label={tr('Пароль администратора', 'Administrator password')}>
                <Input
                  value={password}
                  onChangeText={setPassword}
                  secureTextEntry
                  textContentType="newPassword"
                />
              </Field>
            </>
          )}
          {ok && panel === 'ispmanager' && (
            <Field label={tr('Ключ активации', 'Activation key')}>
              <Input value={key} onChangeText={(t) => setKey(t.trim())} />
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
