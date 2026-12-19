import * as Clipboard from 'expo-clipboard';
import { useState, type ReactNode } from 'react';
import { ActivityIndicator, Modal, Pressable, Share, StyleSheet, Switch, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';

import { Button } from '@/components/button';
import { InfoRow, ListSection } from '@/components/grouped-list';
import { RowActions, type RowAction } from '@/components/row-actions';
import { Skeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, ErrorText, Input, notify } from '@/components/ui';
import { ALL_ORIENTATIONS } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { parseKeyLine, TYPE_LABEL, type AuthorizedKey } from '@/lib/authorized-keys';
import { MAX_NEW_USERS, parseNewUsers, runEach } from '@/lib/bulk-users';
import { useDeviceKey } from '@/lib/device-key';
import { genPassword } from '@/lib/docker-run';
import { pl, tr } from '@/lib/i18n';
import { formatBytes } from '@/lib/metrics';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import {
  addUser,
  databaseOf,
  needsNopasswd,
  parseUserDetail,
  sshRefuses,
  userDetailCommand,
  type ServerUser,
  type UsersInfo,
} from '@/lib/server-users';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

/** Long enough for an internet-facing SSH login, short enough to type from paper. */
const PASSWORD_LENGTH = 16;

export type Credential = { name: string; password: string };
export const randomPassword = () => {
  const p = genPassword(PASSWORD_LENGTH);
  if (!p)
    throw new Error(
      tr('Не удалось создать случайный пароль', 'Could not generate a random password'),
    );
  return p;
};

export const usersWord = (n: number) =>
  pl(n, 'пользователь', 'пользователя', 'пользователей', 'user', 'users');

function Sheet({
  title,
  subtitle,
  close,
  locked,
  onClose,
  children,
}: {
  title: string;
  subtitle?: string;
  close: string;
  /** Work in progress: the sheet stays. */
  locked?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      supportedOrientations={ALL_ORIENTATIONS}
      onRequestClose={locked ? () => {} : onClose}>
      <KeyboardAwareScrollView
        bottomOffset={24}
        style={{ backgroundColor: theme.background }}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled">
        <View style={styles.head}>
          <View style={styles.flex}>
            <ThemedText style={styles.title}>{title}</ThemedText>
            {!!subtitle && (
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {subtitle}
              </ThemedText>
            )}
          </View>
          <Pressable onPress={onClose} disabled={locked} hitSlop={12} accessibilityRole="button">
            <ThemedText style={[styles.close, { color: theme.accent }, locked && styles.dim]}>
              {close}
            </ThemedText>
          </Pressable>
        </View>
        {children}
      </KeyboardAwareScrollView>
    </Modal>
  );
}

/** What can be done with one user; the screen runs it and reports failures. */
export type UserActions = {
  sudo: (on: boolean) => void;
  docker: (on: boolean) => void;
  block: (on: boolean) => void;
  remove: () => void;
  /** Resolve to true when it worked: the input closes then. */
  addKey: (key: string) => Promise<boolean>;
  removeKey: (key: AuthorizedKey) => Promise<boolean>;
  setPassword: (password: string) => Promise<boolean>;
};

/** One account: how it gets in, what it may do, its keys, and everything to change. */
export function UserSheet({
  serverId,
  user: u,
  info,
  status,
  busy,
  actions,
  onClose,
}: {
  serverId: string;
  user: ServerUser;
  info: UsersInfo;
  /** The same line as in the list. */
  status: string;
  busy: boolean;
  actions: UserActions;
  onClose: () => void;
}) {
  const theme = useTheme();
  const privacy = usePrivacy();
  const [input, setInput] = useState<'key' | 'password' | null>(null);
  const detail = useShellQuery(serverId, userDetailCommand(u.name), parseDetail, { root: true });
  const root = u.uid === 0;
  const locked = u.isMe || root;
  const db = databaseOf(u);
  const rootGroup = u.groups.find((g) => ['docker', 'lxd', 'incus-admin'].includes(g));

  const list: RowAction[] = [];
  if (!root && (u.sudo ? !u.isMe : !!info.sudoGroup))
    list.push({
      icon: { ios: 'shield', android: 'shield', web: 'shield' },
      label: u.sudo ? tr('Забрать sudo', 'Remove sudo') : tr('Дать sudo', 'Grant sudo'),
      onPress: () => actions.sudo(!u.sudo),
    });
  if (!root && (u.docker ? !u.isMe : info.dockerGroup))
    list.push({
      icon: { ios: 'shippingbox', android: 'deployed_code', web: 'deployed_code' },
      label: u.docker ? tr('Забрать Docker', 'Remove Docker') : tr('Дать Docker', 'Grant Docker'),
      onPress: () => actions.docker(!u.docker),
    });
  list.push({
    icon: { ios: 'key', android: 'key', web: 'key' },
    label: tr('Добавить ключ', 'Add key'),
    onPress: () => setInput((v) => (v === 'key' ? null : 'key')),
  });
  if (!root)
    list.push({
      icon: { ios: 'lock.rotation', android: 'password', web: 'password' },
      label: tr('Задать пароль', 'Set password'),
      onPress: () => setInput((v) => (v === 'password' ? null : 'password')),
    });
  if (!locked)
    list.push(
      {
        icon: u.expired
          ? { ios: 'lock.open', android: 'lock_open', web: 'lock_open' }
          : { ios: 'lock', android: 'lock', web: 'lock' },
        label: u.expired ? tr('Разблокировать', 'Unblock') : tr('Заблокировать', 'Block'),
        danger: !u.expired,
        onPress: () => actions.block(!u.expired),
      },
      {
        icon: { ios: 'trash', android: 'delete', web: 'delete' },
        label: tr('Удалить', 'Delete'),
        danger: true,
        onPress: actions.remove,
      },
    );

  const revoke = async (k: AuthorizedKey) => {
    if (
      !(await confirmAction(
        tr('Отозвать ключ?', 'Revoke the key?'),
        tr(
          `${k.comment || k.fingerprint}\n\nС ним больше не получится войти как ${u.name}.${
            detail.data?.keys.length === 1 && u.passwordState !== 'P'
              ? ' Это последний ключ, пароля нет: войти будет нечем.'
              : ''
          }`,
          `${k.comment || k.fingerprint}\n\nIt will no longer log in as ${u.name}.${
            detail.data?.keys.length === 1 && u.passwordState !== 'P'
              ? ' It is the last key and there is no password: nothing will be left to log in with.'
              : ''
          }`,
        ),
        tr('Отозвать', 'Revoke'),
      ))
    )
      return;
    if (await actions.removeKey(k)) detail.refresh();
  };

  const rights = [
    ...u.groups
      .filter((g) => ['sudo', 'wheel', 'admin'].includes(g))
      .map((g) => tr(`группа ${g}`, `group ${g}`)),
    ...u.sudoFiles.map((f) => f.split('/').pop()!),
  ].join(', ');

  return (
    <Sheet
      title={u.name}
      subtitle={[u.fullName, status].filter((x) => x && x !== u.name).join('\n')}
      close={tr('Готово', 'Done')}
      locked={busy}
      onClose={onClose}>
      {u.isMe && (
        <Note tone="muted">
          {tr(
            'Под этим пользователем входит приложение, поэтому удалить его, заблокировать или забрать права нельзя.',
            'The app logs in as this user, so it can’t be deleted, blocked or stripped of its rights.',
          )}
        </Note>
      )}
      {u.sshDenied && (
        <Note tone="warning">
          {tr(
            'SSH его не пускает: в настройках sshd (AllowUsers, AllowGroups или Deny…) вход ему закрыт.',
            'SSH does not let this user in: the sshd settings (AllowUsers, AllowGroups or Deny…) keep them out.',
          )}
        </Note>
      )}
      {!u.sudo && rootGroup && (
        <Note tone="warning">
          {tr(
            `Через группу ${rootGroup} можно получить права root без sudo.`,
            `The ${rootGroup} group gives root rights without sudo.`,
          )}
        </Note>
      )}
      <View style={styles.actions}>
        <View style={styles.flex}>
          <RowActions actions={list} disabled={busy} />
        </View>
        {busy && <ActivityIndicator style={styles.spin} />}
      </View>
      {input === 'key' && (
        <KeyInput
          label={tr('Добавить ключ', 'Add key')}
          busy={busy}
          onSave={async (k) => {
            if (!(await actions.addKey(k))) return;
            setInput(null);
            detail.refresh();
          }}
        />
      )}
      {input === 'password' && (
        <PasswordInput
          busy={busy}
          onSave={async (p) => (await actions.setPassword(p)) && setInput(null)}
        />
      )}

      <ListSection
        plain
        header={tr('SSH-ключи', 'SSH keys')}
        footer={
          u.isMe
            ? tr(
                'Свои ключи отзывают на экране «SSH-ключи».',
                'Your own keys are revoked on the SSH keys screen.',
              )
            : detail.data?.keys.length
              ? tr('Нажмите на ключ, чтобы отозвать его.', 'Tap a key to revoke it.')
              : undefined
        }>
        {detail.data ? (
          detail.data.keys.length ? (
            detail.data.keys.map((k) => (
              <Pressable
                key={k.blob}
                disabled={busy || u.isMe}
                onPress={() => void revoke(k)}
                style={({ pressed }) => [
                  styles.row,
                  pressed && { backgroundColor: theme.backgroundSelected },
                ]}>
                <ThemedText style={styles.body} numberOfLines={1}>
                  {k.comment ? privacy.text(k.comment) : tr('без подписи', 'no label')}
                </ThemedText>
                <ThemedText
                  style={[styles.small, { color: theme.textSecondary }]}
                  numberOfLines={1}
                  ellipsizeMode="middle">
                  {`${TYPE_LABEL[k.type] ?? k.type} · ${k.fingerprint}`}
                </ThemedText>
              </Pressable>
            ))
          ) : (
            <View style={styles.row}>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {tr('Ключей нет', 'No keys')}
              </ThemedText>
            </View>
          )
        ) : detail.loading ? (
          <View style={styles.row}>
            <Skeleton width="50%" height={15} style={styles.wait} />
            <Skeleton width="80%" height={11} style={styles.wait} />
          </View>
        ) : (
          <View style={styles.row}>
            <ErrorText error={detail.error && privacy.text(detail.error.message)} />
          </View>
        )}
      </ListSection>

      <ListSection plain header={tr('Сведения', 'Details')}>
        <InfoRow label="UID" value={String(u.uid)} />
        <InfoRow
          label={tr('Папка', 'Folder')}
          value={[
            privacy.text(u.home),
            detail.data?.homeBytes != null && formatBytes(detail.data.homeBytes),
          ]
            .filter(Boolean)
            .join(' · ')}
        />
        <InfoRow label={tr('Оболочка', 'Shell')} value={u.shell} />
        {!!rights && !root && <InfoRow label="sudo" value={rights} />}
        {u.programs.length > 0 && !root && (
          <InfoRow
            label={db ? tr('База данных', 'Database') : tr('Запущено', 'Running')}
            value={u.programs.join(', ')}
          />
        )}
      </ListSection>
    </Sheet>
  );
}
const parseDetail = (r: { stdout: string }) => parseUserDetail(r.stdout);

function Note({ tone, children }: { tone: 'muted' | 'warning'; children: ReactNode }) {
  const theme = useTheme();
  return (
    <ThemedText
      style={[styles.small, { color: tone === 'warning' ? theme.warning : theme.textSecondary }]}>
      {children}
    </ThemedText>
  );
}

function KeyInput({
  label,
  busy,
  onSave,
}: {
  label: string;
  busy: boolean;
  onSave: (key: string) => Promise<unknown>;
}) {
  const phone = useDeviceKey().key;
  const [key, setKey] = useState('');
  const bad = !!key.trim() && !parseKeyLine(key);
  return (
    <View style={styles.form}>
      <Input
        multiline
        autoFocus
        value={key}
        onChangeText={setKey}
        placeholder="ssh-ed25519 AAAA… user@laptop"
        style={styles.multi}
        textAlignVertical="top"
      />
      {bad && <ErrorText error={tr('Это не публичный ключ', 'Not a public key')} />}
      {phone && (
        <View style={styles.chips}>
          <Chip
            label={tr('Ключ этого телефона', 'This phone’s key')}
            active={key.trim() === phone.publicKey.trim()}
            onPress={() => setKey(phone.publicKey)}
          />
        </View>
      )}
      <Button
        title={label}
        loading={busy}
        disabled={busy || bad || !key.trim()}
        onPress={() => void onSave(key.trim())}
      />
    </View>
  );
}

function PasswordInput({
  busy,
  onSave,
}: {
  busy: boolean;
  onSave: (password: string) => Promise<unknown>;
}) {
  const [value, setValue] = useState('');
  const [shown, setShown] = useState(false);
  return (
    <View style={styles.form}>
      <Input
        autoFocus
        value={value}
        onChangeText={setValue}
        secureTextEntry={!shown}
        textContentType="newPassword"
        placeholder={tr('Новый пароль', 'New password')}
      />
      <View style={styles.chips}>
        <Chip
          label={tr('Придумать', 'Generate')}
          onPress={() => {
            try {
              setValue(randomPassword());
              setShown(true);
            } catch (e) {
              notify(tr('Не получилось', 'Didn’t work'), (e as Error).message);
            }
          }}
        />
        <Chip
          label={shown ? tr('Скрыть', 'Hide') : tr('Показать', 'Show')}
          onPress={() => setShown((v) => !v)}
        />
        {!!value && (
          <Chip
            label={tr('Скопировать', 'Copy')}
            onPress={() => void Clipboard.setStringAsync(value)}
          />
        )}
      </View>
      <Button
        title={tr('Задать пароль', 'Set password')}
        loading={busy}
        disabled={busy || !value}
        onPress={() => void onSave(value)}
      />
    </View>
  );
}

/** One key for several users at once. */
export function BulkKeySheet({
  count,
  progress,
  onSave,
  onClose,
}: {
  count: number;
  progress: string | null;
  onSave: (key: string) => Promise<unknown>;
  onClose: () => void;
}) {
  return (
    <Sheet
      title={tr('Добавить ключ', 'Add a key')}
      subtitle={
        progress ?? tr(`Получат: ${count} ${usersWord(count)}`, `For ${count} ${usersWord(count)}`)
      }
      close={tr('Отмена', 'Cancel')}
      locked={!!progress}
      onClose={onClose}>
      <KeyInput label={tr('Добавить', 'Add')} busy={!!progress} onSave={onSave} />
    </Sheet>
  );
}

/** New passwords, shown once: the app keeps them nowhere. */
export function CredentialsSheet({ list, onClose }: { list: Credential[]; onClose: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <Sheet {...credentialsHead()} onClose={() => void leaveCredentials(saved, onClose)}>
      <Credentials list={list} onSaved={() => setSaved(true)} />
    </Sheet>
  );
}

const credentialsHead = () => ({
  title: tr('Новые пароли', 'New passwords'),
  subtitle: tr(
    'Показываются один раз, приложение их не хранит.',
    'Shown once; the app does not keep them.',
  ),
  close: tr('Готово', 'Done'),
});

async function leaveCredentials(saved: boolean, leave: () => void) {
  if (
    saved ||
    (await confirmAction(
      tr('Пароли сохранены?', 'Are the passwords saved?'),
      tr(
        'После закрытия посмотреть их снова нельзя, только задать новые.',
        'Once closed they can’t be shown again, only replaced.',
      ),
      tr('Закрыть', 'Close'),
    ))
  )
    leave();
}

function Credentials({ list, onSaved }: { list: Credential[]; onSaved: () => void }) {
  const theme = useTheme();
  const [copied, setCopied] = useState(false);
  const text = list.map((c) => `${c.name}  ${c.password}`).join('\n');
  return (
    <>
      <View style={[styles.credentials, { backgroundColor: theme.backgroundElement }]}>
        {list.map((c) => (
          <View key={c.name} style={styles.credential}>
            <ThemedText style={styles.body}>{c.name}</ThemedText>
            <ThemedText type="code" selectable style={styles.password}>
              {c.password}
            </ThemedText>
          </View>
        ))}
      </View>
      <Button
        title={copied ? tr('Скопировано', 'Copied') : tr('Скопировать всё', 'Copy all')}
        onPress={() =>
          void Clipboard.setStringAsync(text).then(() => {
            setCopied(true);
            onSaved();
          })
        }
      />
      <Button
        title={tr('Поделиться', 'Share')}
        variant="secondary"
        onPress={() =>
          void Share.share({ message: text }).then(
            (r) => r.action === Share.sharedAction && onSaved(),
            () => {},
          )
        }
      />
    </>
  );
}

type PasswordMode = 'none' | 'random' | 'own';

/** One or many new accounts with the same rights. Mounted only while open. */
export function AddUsersSheet({
  serverId,
  info,
  onClose,
  onDone,
}: {
  serverId: string;
  info: UsersInfo;
  onClose: () => void;
  /** Something was created. */
  onDone: () => void;
}) {
  const theme = useTheme();
  const phone = useDeviceKey().key;
  const [text, setText] = useState('');
  const [sudo, setSudo] = useState(false);
  const [docker, setDocker] = useState(false);
  const [usePhone, setUsePhone] = useState(true);
  const [key, setKey] = useState('');
  const [mode, setMode] = useState<PasswordMode>('none');
  const [password, setPassword] = useState('');
  const [progress, setProgress] = useBusyState<string | null>(null, 'AddUsers');
  /** Created before something failed: passwords still to be shown. */
  const [made, setMade] = useState<Credential[]>([]);
  const [created, setCreated] = useState<string[]>([]);
  const [failed, setFailed] = useState<{ name: string; error: string }[]>([]);
  /** Everything asked for is there: the made-up passwords take the form's place. */
  const [showing, setShowing] = useState(false);
  const [saved, setSaved] = useState(false);

  const existing = [...info.users.map((u) => u.name), ...created];
  const rows = parseNewUsers(text, existing);
  const bad = rows.filter((r) => r.problem);
  const shared = [usePhone && phone ? phone.publicKey : '', key.trim()].filter(Boolean);
  const keyBad = !!key.trim() && !parseKeyLine(key);
  const noEntry = mode === 'none' ? rows.filter((r) => !shared.length && !r.key) : [];
  const groups = [sudo && info.sudoGroup, docker && 'docker'].filter((g): g is string => !!g);
  const refused = rows.filter(
    (r) => !r.problem && sshRefuses(info.sshd, r.name, [r.name, ...groups]),
  );
  const passwordOnly = mode !== 'none' && !shared.length && info.sshd.passwords === false;
  const ready =
    rows.length > 0 &&
    rows.length <= MAX_NEW_USERS &&
    !bad.length &&
    !keyBad &&
    !noEntry.length &&
    (mode !== 'own' || !!password);

  const finish = (all: Credential[]) => {
    setMade(all);
    if (all.length) setShowing(true);
    else onDone();
  };
  const close = () => (created.length ? finish(made) : onClose());

  const create = async () => {
    const s = getServer(serverId);
    if (!s || progress) return;
    const ok: Credential[] = [];
    setFailed([]);
    const results = await runEach(
      rows,
      async (r) => {
        const pw = mode === 'random' ? randomPassword() : mode === 'own' ? password : undefined;
        await addUser(s, info, {
          name: r.name,
          sudo,
          docker,
          keys: [...shared, ...(r.key ? [r.key] : [])],
          password: pw,
        });
        if (mode === 'random' && pw) ok.push({ name: r.name, password: pw });
      },
      (done, total, r) =>
        setProgress(
          total > 1
            ? tr(
                `Создаю ${r.name}: ${done + 1} из ${total}`,
                `Creating ${r.name}: ${done + 1} of ${total}`,
              )
            : tr(`Создаю ${r.name}`, `Creating ${r.name}`),
        ),
    );
    setProgress(null);
    const all = [...made, ...ok];
    const errors = results.flatMap((r) => (r.error ? [{ name: r.item.name, error: r.error }] : []));
    if (!errors.length) return finish(all);
    // What failed stays in the field, to fix and try again.
    setMade(all);
    setCreated([...created, ...results.filter((r) => !r.error).map((r) => r.item.name)]);
    setFailed(errors);
    setText(
      results
        .filter((r) => r.error)
        .map((r) => [r.item.name, r.item.key].filter(Boolean).join(' '))
        .join('\n'),
    );
  };

  // The same sheet, not a second one: iOS drops a modal opened while another is closing.
  if (showing)
    return (
      <Sheet {...credentialsHead()} onClose={() => void leaveCredentials(saved, onDone)}>
        <Credentials list={made} onSaved={() => setSaved(true)} />
      </Sheet>
    );

  return (
    <Sheet
      title={tr('Новые пользователи', 'New users')}
      subtitle={tr('Один или сразу несколько', 'One or several at once')}
      close={created.length ? tr('Готово', 'Done') : tr('Отмена', 'Cancel')}
      locked={!!progress}
      onClose={close}>
      <ThemedText style={styles.label}>{tr('Имена', 'Names')}</ThemedText>
      <Input
        multiline
        value={text}
        onChangeText={setText}
        editable={!progress}
        placeholder={'anna, petr\ndeploy ssh-ed25519 AAAA…'}
        style={styles.multi}
        textAlignVertical="top"
      />
      <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
        {tr(
          'Через запятую или по одному в строке. После имени можно вставить личный SSH-ключ.',
          'Separated by commas or one per line. A personal SSH key can follow the name.',
        )}
      </ThemedText>
      {bad.slice(0, 5).map((r, i) => (
        <ErrorText key={`${r.name}${i}`} error={`${r.name || '?'}: ${r.problem}`} />
      ))}
      {rows.length > MAX_NEW_USERS && (
        <ErrorText
          error={tr(`Не больше ${MAX_NEW_USERS} за раз`, `${MAX_NEW_USERS} at a time at most`)}
        />
      )}
      {failed.map((f) => (
        <ErrorText key={f.name} error={`${f.name}: ${f.error}`} />
      ))}
      {failed.length > 0 && created.length > 0 && (
        <Note tone="muted">
          {tr(
            `Созданы: ${created.join(', ')}. Остальные можно попробовать ещё раз.`,
            `Created: ${created.join(', ')}. The rest can be tried again.`,
          )}
        </Note>
      )}

      <ThemedText style={styles.label}>{tr('Права', 'Rights')}</ThemedText>
      <Toggle
        title="sudo"
        note={
          !info.sudoGroup
            ? tr('на сервере нет группы sudo или wheel', 'the server has no sudo or wheel group')
            : mode === 'none'
              ? tr(
                  'любые команды от имени root, без пароля',
                  'any command as root, with no password asked',
                )
              : tr('любые команды от имени root', 'any command as root')
        }
        value={sudo}
        disabled={!info.sudoGroup || !!progress}
        onChange={setSudo}
      />
      {info.dockerGroup && (
        <Toggle
          title="Docker"
          note={tr(
            'контейнеры без sudo; по сути это тоже права root',
            'containers without sudo; in effect also root rights',
          )}
          value={docker}
          disabled={!!progress}
          onChange={setDocker}
        />
      )}

      <ThemedText style={styles.label}>{tr('Вход по ключу', 'Key login')}</ThemedText>
      {phone && (
        <Toggle
          title={tr('Ключ этого телефона', 'This phone’s key')}
          note={tr(
            'приложение тоже сможет входить под ними',
            'the app can log in as these users too',
          )}
          value={usePhone}
          disabled={!!progress}
          onChange={setUsePhone}
        />
      )}
      <Input
        multiline
        value={key}
        onChangeText={setKey}
        editable={!progress}
        placeholder={tr(
          'Общий публичный ключ для всех (необязательно)',
          'A public key shared by all of them (optional)',
        )}
        style={styles.multi}
        textAlignVertical="top"
      />
      {keyBad && <ErrorText error={tr('Это не публичный ключ', 'Not a public key')} />}

      <ThemedText style={styles.label}>{tr('Пароль', 'Password')}</ThemedText>
      <View style={styles.chips}>
        <Chip
          label={tr('Без пароля', 'None')}
          active={mode === 'none'}
          onPress={progress ? undefined : () => setMode('none')}
        />
        <Chip
          label={tr('Случайный каждому', 'Random for each')}
          active={mode === 'random'}
          onPress={progress ? undefined : () => setMode('random')}
        />
        <Chip
          label={tr('Свой', 'My own')}
          active={mode === 'own'}
          onPress={progress ? undefined : () => setMode('own')}
        />
      </View>
      {mode === 'own' && (
        <Input
          value={password}
          onChangeText={setPassword}
          editable={!progress}
          secureTextEntry
          textContentType="newPassword"
          placeholder={
            rows.length > 1
              ? tr('Один пароль на всех', 'One password for all')
              : tr('Пароль', 'Password')
          }
        />
      )}
      {mode === 'random' && (
        <Note tone="muted">
          {tr(
            'Пароли покажутся после создания, их нужно сразу сохранить.',
            'The passwords are shown once the users are created; save them right away.',
          )}
        </Note>
      )}

      {noEntry.length > 0 && !bad.length && (
        <Note tone="warning">
          {tr(
            'Нужен ключ или пароль, иначе войти не получится.',
            'A key or a password is needed, or nobody can log in.',
          )}
        </Note>
      )}
      {passwordOnly && (
        <Note tone="warning">
          {tr(
            'Вход по паролю на этом сервере выключен: без ключа по SSH не войти.',
            'Password login is off on this server: without a key there is no way in over SSH.',
          )}
        </Note>
      )}
      {refused.length > 0 && (
        <Note tone="warning">
          {tr(
            `SSH не пустит: ${refused.map((r) => r.name).join(', ')}. На сервере вход разрешён только по списку (AllowUsers, AllowGroups), их нужно туда добавить.`,
            `SSH will refuse: ${refused.map((r) => r.name).join(', ')}. The server only lets listed users in (AllowUsers, AllowGroups), they have to be added there.`,
          )}
        </Note>
      )}
      <Button
        title={
          rows.length > 1
            ? tr(`Создать: ${rows.length}`, `Create ${rows.length}`)
            : tr('Создать', 'Create')
        }
        disabled={!ready || !!progress}
        loading={!!progress}
        onPress={() => void create()}
      />
      {!!progress && (
        <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
          {progress}
        </ThemedText>
      )}
    </Sheet>
  );
}

function Toggle({
  title,
  note,
  value,
  disabled,
  onChange,
}: {
  title: string;
  note: string;
  value: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) {
  const theme = useTheme();
  return (
    <View style={styles.toggle}>
      <View style={styles.flex}>
        <ThemedText style={styles.body}>{title}</ThemedText>
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>{note}</ThemedText>
      </View>
      <Switch value={value} onValueChange={onChange} disabled={disabled} />
    </View>
  );
}

/** Text for the sudo question: who gets it, and that it may come without a password. */
export function sudoWarning(users: ServerUser[]) {
  const free = users.filter(needsNopasswd).map((u) => u.name);
  return [
    tr(
      'Можно будет выполнять любые команды от имени root: менять настройки, ставить программы, видеть все файлы.',
      'They will be able to run any command as root: change settings, install programs, see all files.',
    ),
    free.length
      ? tr(
          `Пароля нет, поэтому sudo не будет его спрашивать: ${free.join(', ')}.`,
          `No password is set, so sudo will not ask for one: ${free.join(', ')}.`,
        )
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  dim: { opacity: 0.4 },
  content: { flexGrow: 1, padding: 20, paddingBottom: 40, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  title: { fontSize: 20, lineHeight: 26, fontWeight: '700' },
  close: { fontSize: 16, lineHeight: 26, fontWeight: '600' },
  label: { fontSize: 15, lineHeight: 20, fontWeight: '600', marginTop: 8 },
  body: { fontSize: 16, lineHeight: 21 },
  small: { fontSize: 13, lineHeight: 18 },
  center: { textAlign: 'center' },
  actions: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  spin: { marginTop: 16 },
  row: { paddingHorizontal: 16, paddingVertical: 10, gap: 2 },
  wait: { marginVertical: 3 },
  form: { gap: 10 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  multi: { minHeight: 80 },
  toggle: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  credentials: { borderRadius: 16, paddingHorizontal: 16, paddingVertical: 8 },
  credential: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: 12,
    paddingVertical: 8,
  },
  password: { fontSize: 15, lineHeight: 20 },
});
