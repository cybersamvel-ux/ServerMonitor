import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Platform, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { ListRow, ListSection } from '@/components/grouped-list';
import { HeaderActions } from '@/components/header-actions';
import { RowActions, type RowAction } from '@/components/row-actions';
import { Screen } from '@/components/screen';
import { SkeletonSection } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import {
  AddUsersSheet,
  BulkKeySheet,
  CredentialsSheet,
  randomPassword,
  sudoWarning,
  UserSheet,
  usersWord,
  type Credential,
} from '@/components/user-sheet';
import { MaxContentWidth } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { runEach } from '@/lib/bulk-users';
import { locale, pl, tr } from '@/lib/i18n';
import { useNow } from '@/lib/maintenance';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import {
  addUserKey,
  databaseOf,
  deleteUser,
  lastLoginDate,
  parseUsers,
  removeUserKey,
  setBlocked,
  setDocker,
  setPassword,
  setSudo,
  USERS_COMMAND,
  type ServerUser,
  type UsersInfo,
} from '@/lib/server-users';
import { getServer, type Server } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { setDockHidden } from '@/lib/terminal/sessions';

const parse = (r: { stdout: string }) => parseUsers(r.stdout);
const haptic = (ok: boolean) => {
  if (Platform.OS !== 'web')
    Haptics.notificationAsync(
      ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Error,
    ).catch(() => {});
};

function ago(ms: number, now: number) {
  const d = Math.max(0, now - ms) / 1000;
  if (d < 3600)
    return tr(
      `${Math.max(1, Math.round(d / 60))} мин назад`,
      `${Math.max(1, Math.round(d / 60))} min ago`,
    );
  if (d < 86400) return tr(`${Math.round(d / 3600)} ч назад`, `${Math.round(d / 3600)} h ago`);
  if (d < 86400 * 60)
    return tr(`${Math.round(d / 86400)} д назад`, `${Math.round(d / 86400)} d ago`);
  return new Date(ms).toLocaleDateString(locale);
}

function statusOf(u: ServerUser, now: number) {
  const parts: string[] = [];
  if (u.expired) parts.push(tr('заблокирован', 'blocked'));
  else if (!u.canLogin) parts.push(tr('без входа', 'no login'));
  else if (u.sshDenied) parts.push(tr('SSH не пускает', 'refused by SSH'));
  else {
    const auth = [
      u.keys ? `${u.keys} ${pl(u.keys, 'ключ', 'ключа', 'ключей', 'key', 'keys')}` : '',
      u.passwordState === 'P' ? tr('пароль', 'password') : '',
      u.passwordState === 'NP' ? tr('пустой пароль!', 'empty password!') : '',
    ].filter(Boolean);
    parts.push(auth.length ? auth.join(' + ') : tr('нет ключей и пароля', 'no keys or password'));
  }
  const last = lastLoginDate(u.lastLogin);
  if (last) parts.push(tr(`входил ${ago(last, now)}`, `logged in ${ago(last, now)}`));
  else if (u.lastLoginKnown && u.canLogin && u.uid !== 0)
    parts.push(tr('ещё не входил', 'never logged in'));
  return parts.join(' · ');
}

const names = (list: ServerUser[]) =>
  list.length > 8
    ? `${list
        .slice(0, 8)
        .map((u) => u.name)
        .join(', ')} ${tr(`и ещё ${list.length - 8}`, `and ${list.length - 8} more`)}`
    : list.map((u) => u.name).join(', ');

/** "pm2, node run as deploy": what stopping the users would take down. */
const programsText = (list: ServerUser[]) =>
  list
    .filter((u) => u.programs.length)
    .map((u) => `${u.name}: ${u.programs.slice(0, 5).join(', ')}`)
    .join('\n');

/** Three buttons at most: Android shows no more. */
function ask(title: string, message: string, a: string, b: string) {
  return new Promise<'a' | 'b' | null>((done) =>
    Alert.alert(
      title,
      message,
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel', onPress: () => done(null) },
        { text: a, onPress: () => done('a') },
        { text: b, style: 'destructive', onPress: () => done('b') },
      ],
      { cancelable: true, onDismiss: () => done(null) },
    ),
  );
}

export default function UsersScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const insets = useSafeAreaInsets();
  const now = useNow(60_000);
  const q = useShellQuery(id, USERS_COMMAND, parse, { root: true });
  /** What is being done right now, in words; null when nothing is. */
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [adding, setAdding] = useState(false);
  const [openName, setOpenName] = useState<string | null>(null);
  /** null: normal list; a set: several users being chosen. */
  const [selected, setSelected] = useState<Set<string> | null>(null);
  const [keyForAll, setKeyForAll] = useState(false);
  const [credentials, setCredentials] = useState<Credential[] | null>(null);
  const [barHeight, setBarHeight] = useState(0);
  const info = q.data;
  const selecting = selected != null;

  // The bar takes the bottom of the screen: the terminal dock steps aside.
  useEffect(() => {
    setDockHidden(selecting);
    return () => setDockHidden(false);
  }, [selecting]);

  const free = (info?.users ?? []).filter((u) => !u.isMe && u.uid !== 0);
  const chosen = free.filter((u) => selected?.has(u.name));
  const opened = info?.users.find((u) => u.name === openName);

  /** Runs one thing for each of the users; what failed is told and stays selected. */
  const each = async (
    list: ServerUser[],
    verb: string,
    fn: (s: Server, info: UsersInfo, u: ServerUser) => Promise<unknown>,
  ) => {
    const s = getServer(id);
    if (!s || !info || busy || !list.length) return false;
    const r = await runEach(
      list,
      async (u) => fn(s, info, u),
      (done, total, u) =>
        setBusy(total > 1 ? `${verb} ${u.name}: ${done + 1}/${total}` : `${verb} ${u.name}`),
    );
    setBusy(null);
    q.refresh();
    const failed = r.filter((x) => x.error);
    haptic(!failed.length);
    if (selected) setSelected(failed.length ? new Set(failed.map((x) => x.item.name)) : null);
    if (failed.length)
      notify(
        list.length > failed.length
          ? tr(
              `Не получилось: ${failed.length} из ${list.length}`,
              `Failed: ${failed.length} of ${list.length}`,
            )
          : tr('Не получилось', 'Didn’t work'),
        privacy.text(
          list.length > 1
            ? failed.map((x) => `${x.item.name}: ${x.error}`).join('\n')
            : (failed[0].error ?? ''),
        ),
      );
    return !failed.length;
  };

  const doSudo = async (list: ServerUser[], on: boolean) => {
    if (
      !(await confirmAction(
        on
          ? tr(`Дать sudo: ${names(list)}?`, `Give sudo to ${names(list)}?`)
          : tr(`Забрать sudo: ${names(list)}?`, `Take sudo from ${names(list)}?`),
        on
          ? sudoWarning(list)
          : [
              tr(
                'Команды от имени root станут недоступны. Вход и файлы останутся.',
                'Commands as root stop working. Login and files stay.',
              ),
              list.some((u) => u.docker)
                ? tr(
                    `Останется доступ к Docker, а это тоже права root: ${names(list.filter((u) => u.docker))}.`,
                    `Docker access stays, which is root rights as well: ${names(list.filter((u) => u.docker))}.`,
                  )
                : '',
            ]
              .filter(Boolean)
              .join('\n\n'),
        on ? tr('Дать', 'Grant') : tr('Забрать', 'Remove'),
        !on,
      ))
    )
      return;
    await each(
      list,
      on ? tr('Даю sudo', 'Granting sudo') : tr('Забираю sudo', 'Removing sudo'),
      (s, i, u) => setSudo(s, i, u, on),
    );
  };

  const doDocker = async (list: ServerUser[], on: boolean) => {
    if (
      !(await confirmAction(
        on
          ? tr(`Дать доступ к Docker: ${names(list)}?`, `Give Docker access to ${names(list)}?`)
          : tr(
              `Забрать доступ к Docker: ${names(list)}?`,
              `Take Docker access from ${names(list)}?`,
            ),
        on
          ? tr(
              'Можно будет управлять всеми контейнерами. Через контейнер можно получить и права root. Заработает после нового входа.',
              'They will manage all containers, and a container can give root rights. Works after the next login.',
            )
          : tr(
              'Контейнеры продолжат работать. Уже открытые сессии сохранят доступ до выхода.',
              'Containers keep running. Sessions already open keep the access until they end.',
            ),
        on ? tr('Дать', 'Grant') : tr('Забрать', 'Remove'),
        !on,
      ))
    )
      return;
    await each(
      list,
      on ? tr('Даю Docker', 'Granting Docker') : tr('Забираю Docker', 'Removing Docker'),
      (s, _i, u) => setDocker(s, u, on),
    );
  };

  const doBlock = async (list: ServerUser[], on: boolean) => {
    const verb = on ? tr('Блокирую', 'Blocking') : tr('Разблокирую', 'Unblocking');
    if (!on) return void (await each(list, verb, (s, i, u) => setBlocked(s, i, u, false)));
    const title = tr(`Заблокировать: ${names(list)}?`, `Block ${names(list)}?`);
    const text = tr(
      'Войти не получится ни по паролю, ни по ключу, открытые SSH-сессии закроются. Файлы останутся.',
      'Neither a password nor a key will work, and open SSH sessions close. Files stay.',
    );
    const programs = programsText(list);
    if (!programs) {
      if (await confirmAction(title, text, tr('Заблокировать', 'Block')))
        await each(list, verb, (s, i, u) => setBlocked(s, i, u, true, true));
      return;
    }
    const a = await ask(
      title,
      `${text}\n\n${tr('Сейчас работают программы:', 'Programs running now:')}\n${programs}`,
      tr('Программы оставить', 'Keep programs'),
      tr('И остановить программы', 'Stop programs too'),
    );
    if (a) await each(list, verb, (s, i, u) => setBlocked(s, i, u, true, a === 'b'));
  };

  const doDelete = async (list: ServerUser[]) => {
    const db = list.filter(databaseOf);
    if (db.length) {
      notify(
        tr('Удалить нельзя', 'Can’t delete'),
        tr(
          `Под этими пользователями работает база данных: ${db.map((u) => `${u.name} (${databaseOf(u)})`).join(', ')}. Сначала остановите её или уберите их из выбранных.`,
          `A database runs as: ${db.map((u) => `${u.name} (${databaseOf(u)})`).join(', ')}. Stop it first or leave them out.`,
        ),
      );
      return;
    }
    const programs = programsText(list);
    const a = await ask(
      list.length > 1
        ? tr(
            `Удалить ${list.length} ${usersWord(list.length)}?`,
            `Delete ${list.length} ${usersWord(list.length)}?`,
          )
        : tr(`Удалить ${list[0].name}?`, `Delete ${list[0].name}?`),
      [
        list.length > 1 ? names(list) : '',
        programs ? `${tr('Остановятся программы:', 'These programs will stop:')}\n${programs}` : '',
        tr(
          'Домашние папки с файлами можно оставить или удалить насовсем. Папку с базой данных или с данными контейнеров приложение не удалит.',
          'Home folders with files can stay or be deleted for good. A folder with a database or container data is never deleted.',
        ),
      ]
        .filter(Boolean)
        .join('\n\n'),
      list.length > 1 ? tr('Папки оставить', 'Keep folders') : tr('Папку оставить', 'Keep folder'),
      list.length > 1
        ? tr('Удалить с папками', 'Delete with folders')
        : tr('Удалить с папкой', 'Delete with folder'),
    );
    if (!a) return;
    if (
      a === 'b' &&
      list.length > 1 &&
      !(await confirmAction(
        tr('Удалить и все их файлы?', 'Delete all their files too?'),
        `${list.map((u) => privacy.text(u.home)).join('\n')}\n\n${tr('Вернуть их будет нельзя.', 'They can’t be brought back.')}`,
        tr('Удалить', 'Delete'),
      ))
    )
      return;
    // Closed first: its user is about to disappear.
    if (await each(list, tr('Удаляю', 'Deleting'), (s, i, u) => deleteUser(s, i, u, a === 'b')))
      setOpenName(null);
  };

  const doPasswords = async (list: ServerUser[]) => {
    if (
      !(await confirmAction(
        tr(`Новые пароли: ${names(list)}?`, `New passwords for ${names(list)}?`),
        tr(
          'Каждый получит свой случайный пароль, старые перестанут работать. Пароли покажутся один раз.',
          'Each gets a random password of their own and the old ones stop working. They are shown once.',
        ),
        tr('Сменить', 'Change'),
      ))
    )
      return;
    const made: Credential[] = [];
    await each(list, tr('Меняю пароль', 'Changing the password of'), async (s, _i, u) => {
      const password = randomPassword();
      await setPassword(s, u, password);
      made.push({ name: u.name, password });
    });
    if (made.length) setCredentials(made);
  };

  const bulkActions = (): RowAction[] => {
    const out: RowAction[] = [];
    const part = (
      list: ServerUser[],
      icon: RowAction['icon'],
      label: string,
      run: (l: ServerUser[]) => Promise<void>,
      danger = false,
    ) =>
      list.length &&
      out.push({
        icon,
        label: list.length < chosen.length ? `${label}: ${list.length}` : label,
        danger,
        onPress: () => void run(list),
      });
    const shield = { ios: 'shield', android: 'shield', web: 'shield' } as const;
    const box = { ios: 'shippingbox', android: 'deployed_code', web: 'deployed_code' } as const;
    if (info?.sudoGroup)
      part(
        chosen.filter((u) => !u.sudo),
        shield,
        tr('Дать sudo', 'Grant sudo'),
        (l) => doSudo(l, true),
      );
    part(
      chosen.filter((u) => u.sudo),
      shield,
      tr('Забрать sudo', 'Remove sudo'),
      (l) => doSudo(l, false),
    );
    if (info?.dockerGroup)
      part(
        chosen.filter((u) => !u.docker),
        box,
        tr('Дать Docker', 'Grant Docker'),
        (l) => doDocker(l, true),
      );
    part(
      chosen.filter((u) => u.docker),
      box,
      tr('Забрать Docker', 'Remove Docker'),
      (l) => doDocker(l, false),
    );
    part(
      chosen,
      { ios: 'key', android: 'key', web: 'key' },
      tr('Добавить ключ', 'Add key'),
      async () => setKeyForAll(true),
    );
    part(
      chosen,
      { ios: 'lock.rotation', android: 'password', web: 'password' },
      tr('Новые пароли', 'New passwords'),
      doPasswords,
    );
    part(
      chosen.filter((u) => u.expired),
      { ios: 'lock.open', android: 'lock_open', web: 'lock_open' },
      tr('Разблокировать', 'Unblock'),
      (l) => doBlock(l, false),
    );
    part(
      chosen.filter((u) => !u.expired),
      { ios: 'lock', android: 'lock', web: 'lock' },
      tr('Заблокировать', 'Block'),
      (l) => doBlock(l, true),
      true,
    );
    part(
      chosen,
      { ios: 'trash', android: 'delete', web: 'delete' },
      tr('Удалить', 'Delete'),
      doDelete,
      true,
    );
    return out;
  };

  const toggle = (name: string) => {
    if (Platform.OS !== 'web') Haptics.selectionAsync().catch(() => {});
    setSelected((s) => {
      const n = new Set(s);
      if (!n.delete(name)) n.add(name);
      return n;
    });
  };
  const all = free.length > 0 && chosen.length === free.length;

  return (
    <View style={styles.flex}>
      <HeaderActions
        actions={
          selecting
            ? [
                {
                  icon: { ios: 'xmark', android: 'close' },
                  label: tr('Закончить выбор', 'Stop selecting'),
                  disabled: !!busy,
                  onPress: () => setSelected(null),
                },
              ]
            : [
                {
                  icon: { ios: 'checklist', android: 'checklist' },
                  label: tr('Выбрать несколько', 'Select several'),
                  disabled: !info || !!busy,
                  onPress: () =>
                    free.length
                      ? setSelected(new Set())
                      : notify(
                          tr('Выбирать пока некого', 'Nobody to select yet'),
                          tr(
                            'На сервере есть только root или пользователь, под которым входит приложение. Их массовые действия не трогают.',
                            'The server only has root or the user the app logs in as. Bulk actions leave them alone.',
                          ),
                        ),
                },
                {
                  icon: { ios: 'person.badge.plus', android: 'person_add' },
                  label: tr('Добавить пользователей', 'Add users'),
                  disabled: !info || !!busy,
                  onPress: () => setAdding(true),
                },
              ]
        }
      />
      <Screen skeleton={false} refreshing={q.loading && !!info} onRefresh={q.refresh}>
        <ErrorText error={q.error && privacy.text(q.error.message)} />
        {q.loading && !info && <SkeletonSection rows={4} />}
        {info && (
          <ListSection
            header={tr('Пользователи', 'Users')}
            footer={
              selecting
                ? tr(
                    'root и пользователь, под которым входит приложение, в массовых действиях не участвуют.',
                    'root and the user the app logs in as are left out of bulk actions.',
                  )
                : tr(
                    'Служебные учётные записи (www-data, mysql и другие) не показаны.',
                    'Service accounts (www-data, mysql and the like) aren’t shown.',
                  )
            }>
            {info.users.map((u) => {
              const fixed = u.isMe || u.uid === 0;
              const tags = [
                u.isMe ? tr('вы', 'you') : '',
                u.sudo && u.uid !== 0 ? 'sudo' : '',
                u.docker && u.uid !== 0 ? 'docker' : '',
              ].filter(Boolean);
              return (
                <ListRow
                  key={u.name}
                  icon={
                    u.uid === 0
                      ? { ios: 'crown.fill', android: 'shield_person', web: 'shield_person' }
                      : { ios: 'person.fill', android: 'person', web: 'person' }
                  }
                  iconColor={
                    u.expired ? '#C7C7CC' : u.uid === 0 ? '#FF9500' : u.sudo ? '#5856D6' : '#8E8E93'
                  }
                  title={[u.name, ...tags].join(' · ')}
                  titleColor={u.expired || (selecting && fixed) ? theme.textSecondary : undefined}
                  subtitle={statusOf(u, now)}
                  onPress={
                    busy || (selecting && fixed)
                      ? undefined
                      : () => (selecting ? toggle(u.name) : setOpenName(u.name))
                  }
                  chevron={!selecting}
                  right={
                    selecting && !fixed ? (
                      <SymbolView
                        name={
                          selected.has(u.name)
                            ? {
                                ios: 'checkmark.circle.fill',
                                android: 'check_circle',
                                web: 'check_circle',
                              }
                            : {
                                ios: 'circle',
                                android: 'radio_button_unchecked',
                                web: 'radio_button_unchecked',
                              }
                        }
                        size={22}
                        tintColor={selected.has(u.name) ? theme.accent : theme.textSecondary}
                      />
                    ) : undefined
                  }
                />
              );
            })}
            {!selecting && (
              <ListRow
                key="+"
                icon={{ ios: 'person.badge.plus', android: 'person_add', web: 'person_add' }}
                iconColor="#34C759"
                title={tr('Добавить пользователей', 'Add users')}
                subtitle={tr('Одного или списком', 'One or a whole list')}
                titleColor={theme.accent}
                onPress={busy ? undefined : () => setAdding(true)}
              />
            )}
          </ListSection>
        )}
        {selecting && <View style={{ height: barHeight }} />}
      </Screen>

      {selecting && (
        <View
          pointerEvents="box-none"
          style={[styles.barPlace, { paddingBottom: insets.bottom + 10 }]}>
          <View
            onLayout={(e) => setBarHeight(e.nativeEvent.layout.height)}
            style={[styles.bar, { backgroundColor: theme.backgroundElement }]}>
            <View style={styles.barHead}>
              {busy && <ActivityIndicator size="small" />}
              <ThemedText style={[styles.flex, styles.barTitle]} numberOfLines={1}>
                {busy ??
                  (chosen.length
                    ? `${tr('Выбрано', 'Selected')}: ${chosen.length}`
                    : tr('Выберите пользователей', 'Choose users'))}
              </ThemedText>
              {!busy && (
                <Pressable
                  hitSlop={10}
                  accessibilityRole="button"
                  onPress={() => setSelected(new Set(all ? [] : free.map((u) => u.name)))}>
                  <ThemedText style={[styles.link, { color: theme.accent }]}>
                    {all ? tr('Снять все', 'None') : tr('Выбрать все', 'All')}
                  </ThemedText>
                </Pressable>
              )}
            </View>
            {chosen.length > 0 && <RowActions actions={bulkActions()} disabled={!!busy} />}
          </View>
        </View>
      )}

      {info && opened && (
        <UserSheet
          serverId={id}
          user={opened}
          info={info}
          status={statusOf(opened, now)}
          busy={!!busy}
          onClose={() => setOpenName(null)}
          actions={{
            sudo: (on) => void doSudo([opened], on),
            docker: (on) => void doDocker([opened], on),
            block: (on) => void doBlock([opened], on),
            remove: () => void doDelete([opened]),
            addKey: (key) =>
              each([opened], tr('Добавляю ключ', 'Adding the key for'), (s, _i, u) =>
                addUserKey(s, u, key),
              ),
            removeKey: (key) =>
              each([opened], tr('Отзываю ключ', 'Revoking the key of'), (s, _i, u) =>
                removeUserKey(s, u, key),
              ),
            setPassword: (password) =>
              each([opened], tr('Меняю пароль', 'Changing the password of'), (s, _i, u) =>
                setPassword(s, u, password),
              ),
          }}
        />
      )}
      {keyForAll && (
        <BulkKeySheet
          count={chosen.length}
          progress={busy}
          onClose={() => setKeyForAll(false)}
          onSave={async (key) => {
            if (
              await each(chosen, tr('Добавляю ключ', 'Adding the key for'), (s, _i, u) =>
                addUserKey(s, u, key),
              )
            )
              setKeyForAll(false);
          }}
        />
      )}
      {adding && info && (
        <AddUsersSheet
          serverId={id}
          info={info}
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            haptic(true);
            q.refresh();
          }}
        />
      )}
      {credentials && <CredentialsSheet list={credentials} onClose={() => setCredentials(null)} />}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  link: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  barPlace: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: 16,
    alignItems: 'center',
  },
  bar: {
    width: '100%',
    maxWidth: MaxContentWidth - 32,
    borderRadius: 20,
    padding: 14,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
  },
  barHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  barTitle: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
});
