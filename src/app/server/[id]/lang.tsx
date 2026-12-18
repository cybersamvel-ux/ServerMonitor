import { Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Badge, ErrorText } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import {
  cmpVersion,
  fetchLines,
  installArg,
  installLang,
  installTool,
  langDef,
  LANGS_COMMAND,
  lineOf,
  parseLangs,
  removeLang,
  setDefaultLang,
  supported,
  TOOLS,
  updateFor,
  type LangId,
  type LangTool,
  type LangVersion,
  type Line,
} from '@/lib/langs';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';
import { getServer } from '@/lib/servers';
import { serverChanged } from '@/lib/site-events';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseLangs(r.stdout);
const today = () => new Date().toISOString().slice(0, 10);
const ICON = {
  ios: 'chevron.left.forwardslash.chevron.right',
  android: 'code',
  web: 'code',
} as const;

/** What each language should be told about how the main version works. */
function note(lang: LangId): string {
  switch (lang) {
    case 'python':
      return tr(
        'Системный python3 из пакетов не трогаю — на нём работают утилиты системы. Основная версия стоит в /usr/local/bin и идёт в PATH раньше. Пакеты ставьте в venv (uv venv, python3 -m venv).',
        'The system python3 from packages is left alone — system tools run on it. The main version sits in /usr/local/bin and comes first in PATH. Install packages into a venv (uv venv, python3 -m venv).',
      );
    case 'node':
      return tr(
        'Глобальные пакеты (npm i -g, pm2, pnpm) ставятся в каждую версию отдельно: после смены основной поставьте их заново.',
        'Global packages (npm i -g, pm2, pnpm) live inside each version: after switching the main one install them again.',
      );
    case 'rust':
      return tr(
        'rustup общий для всех; кэш cargo у обычных пользователей — в ~/.cargo. Компилятор C для сборки ставится вместе с Rust.',
        'rustup is shared; ordinary users keep the cargo cache in ~/.cargo. A C compiler for linking comes with Rust.',
      );
    case 'dotnet':
      return tr(
        'SDK ставятся рядом, команда dotnet одна и берёт самую новую; конкретную версию проекту задаёт global.json.',
        'SDKs sit side by side under one dotnet command that takes the newest; a project pins its version with global.json.',
      );
    case 'java':
      return tr(
        'JDK Eclipse Temurin (Adoptium). Основная задаёт и JAVA_HOME.',
        'Eclipse Temurin JDK (Adoptium). The main one also sets JAVA_HOME.',
      );
    case 'php':
      return tr(
        'Версии из репозитория Ondřej Surý, каждая со своим PHP-FPM. Основная — команда php и PHP для новых сайтов.',
        'Versions from the Ondřej Surý repository, each with its own PHP-FPM. The main one is the php command and the PHP for new sites.',
      );
    default:
      return '';
  }
}

/** One language: versions on the server, the main one, install / update / remove. */
export default function LangScreen() {
  const { id, lang } = useLocalSearchParams<{ id: string; lang: LangId }>();
  const theme = useTheme();
  const def = langDef(lang);
  const q = useShellQuery(id, LANGS_COMMAND, parse, { root: true });
  const [lines, setLines] = useState<Line[] | null>(null);
  const [linesErr, setLinesErr] = useState<unknown>(null);
  const [old, setOld] = useState(false);
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!def) return;
    let off = false;
    fetchLines(def.product).then(
      (x) => !off && setLines(x),
      (e) => !off && setLinesErr(e),
    );
    return () => {
      off = true;
    };
  }, [def]);

  if (!def) return null;
  const data = q.data;
  const st = data?.langs[def.id];
  const managed = st?.versions.filter((v) => v.managed) ?? [];
  const others = st?.versions.filter((v) => !v.managed) ?? [];
  const main = st?.versions.find((v) => v.isDefault);
  const L = lines ?? [];
  const day = today();

  const run = async (
    key: string,
    title: string,
    fn: (s: NonNullable<ReturnType<typeof getServer>>) => Promise<unknown>,
  ) => {
    const s = getServer(id);
    if (!s || busy) return;
    setBusy(key);
    setError(null);
    setJob(null);
    try {
      await fn(s);
      serverChanged('langs', id);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
      setJob(null);
      q.refresh();
    }
    return title;
  };

  /** Nothing answers the bare command yet: the first install becomes the main one. */
  const firstIsMain = !st?.current && !managed.length;

  const install = (l: Line, makeDefault: boolean) =>
    run(`i-${l.cycle}`, '', (s) =>
      installLang(s, def.id, installArg(def.id, l), makeDefault, setJob),
    );

  const update = (v: LangVersion, to: string) =>
    run(`u-${v.version}`, '', async (s) => {
      const line = def.id === 'rust' ? undefined : lineOf(v.version, L);
      const arg = line ? installArg(def.id, line) : to;
      const j = await installLang(s, def.id, arg, v.isDefault, setJob);
      const got =
        j.lines.map((x) => x.match(/__VERSION__(\S+)/)?.[1]).find(Boolean) ??
        (def.id === 'php' || def.id === 'java' || def.id === 'dotnet' ? null : arg);
      // PHP updates in place (apt); the rest leave the old version next to the new one.
      if (def.id === 'php') return;
      if (def.id === 'dotnet') {
        await q.refresh();
        return;
      }
      if (got && got !== v.version) await removeLang(s, def.id, v, setJob);
    });

  const versionMenu = (v: LangVersion) => {
    const line = lineOf(v.version, L);
    const to = updateFor(def.id, v.version, L);
    const opts: { text: string; destructive?: boolean; run: () => void }[] = [];
    if (!v.isDefault && def.id !== 'dotnet')
      opts.push({
        text: tr('Сделать основной', 'Make it the main one'),
        run: () =>
          void run(`d-${v.version}`, '', (s) =>
            setDefaultLang(
              s,
              def.id,
              def.id === 'rust' ? (v.name ?? v.version) : v.version,
              setJob,
            ),
          ),
      });
    if (def.id === 'dotnet' && !st?.ours)
      opts.push({
        text: tr('Подключить как основной dotnet', 'Use as the main dotnet'),
        run: () => void run('d-dotnet', '', (s) => setDefaultLang(s, 'dotnet', '', setJob)),
      });
    if (to)
      opts.push({
        text: tr(`Обновить до ${to}`, `Update to ${to}`),
        run: () => void update(v, to),
      });
    opts.push({
      text: tr('Удалить', 'Remove'),
      destructive: true,
      run: () =>
        showSheet(
          tr(`Удалить ${def.title} ${v.version}?`, `Remove ${def.title} ${v.version}?`),
          v.isDefault
            ? tr(
                'Это основная версия: команда перестанет работать или вернётся системная. Проекты на ней остановятся при следующем запуске.',
                'This is the main version: the command stops working or falls back to the system one. Projects using it fail on their next start.',
              )
            : def.id === 'php'
              ? tr(
                  'Удалятся PHP и PHP-FPM этой версии. Сайты на ней перестанут работать.',
                  'PHP and PHP-FPM of this version are removed. Sites on it stop working.',
                )
              : undefined,
          [
            {
              text: tr('Удалить', 'Remove'),
              destructive: true,
              run: () => void run(`r-${v.version}`, '', (s) => removeLang(s, def.id, v, setJob)),
            },
          ],
        ),
    });
    showSheet(
      `${def.title} ${v.version}`,
      [
        v.isDefault ? tr('Основная версия', 'The main version') : '',
        line
          ? typeof line.eol === 'string'
            ? line.eol > day
              ? tr(`Поддержка до ${line.eol}`, `Supported until ${line.eol}`)
              : tr(`Поддержка закончилась ${line.eol}`, `Support ended ${line.eol}`)
            : ''
          : '',
      ]
        .filter(Boolean)
        .join('\n') || undefined,
      opts,
    );
  };

  const lineMenu = (l: Line) => {
    const has = managed.find((v) => lineOf(v.version, L)?.cycle === l.cycle);
    if (has) return versionMenu(has);
    const label =
      def.id === 'java' || def.id === 'php' || def.id === 'dotnet'
        ? l.cycle
        : installArg(def.id, l);
    showSheet(
      `${def.title} ${label}`,
      typeof l.eol === 'string' && l.eol <= day
        ? tr(
            `Поддержка закончилась ${l.eol}: обновлений безопасности не будет.`,
            `Support ended ${l.eol}: no more security fixes.`,
          )
        : undefined,
      [
        {
          text: firstIsMain
            ? tr('Установить', 'Install')
            : tr('Установить и сделать основной', 'Install and make it the main one'),
          run: () => void install(l, true),
        },
        ...(firstIsMain
          ? []
          : [{ text: tr('Только установить', 'Just install'), run: () => void install(l, false) }]),
      ],
    );
  };

  const tool = (t: LangTool) => run(`t-${t}`, '', (s) => installTool(s, t, setJob));

  let shown = L;
  if (def.id === 'rust')
    shown = [...L].sort((a, b) => cmpVersion(b.cycle, a.cycle)).slice(0, old ? 12 : 3);
  else shown = L.filter((l) => old || supported(l, day)).slice(0, old ? 14 : 8);
  const canInstall = !data || (def.id === 'php' ? data.apt : def.id === 'deno' ? !data.musl : true);

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: def.title }} />
      <ErrorText error={q.error} />

      {st && (
        <ListSection
          header={tr('Сейчас работает', 'Running now')}
          footer={note(def.id) || undefined}>
          <ListRow
            icon={ICON}
            iconColor={main ? def.color : '#8E8E93'}
            title={
              st.current
                ? `${def.bins[0]} ${st.current.version}`
                : tr(`Команды ${def.bins[0]} нет`, `No ${def.bins[0]} command`)
            }
            subtitle={
              st.current
                ? st.ours
                  ? tr('основная из приложения', 'main version from the app')
                  : `${st.current.real || st.current.path}`
                : tr('Установите версию ниже', 'Install a version below')
            }
          />
          {st.ours && others.length > 0 && def.id !== 'php' && (
            <ListRow
              icon={{ ios: 'arrow.uturn.backward', android: 'undo', web: 'undo' }}
              iconColor="#8E8E93"
              title={tr('Вернуть системную', 'Back to the system one')}
              subtitle={others.map((o) => `${o.version} · ${o.where}`).join(', ')}
              right={busy === 'sys' ? <ActivityIndicator /> : undefined}
              onPress={() => void run('sys', '', (s) => setDefaultLang(s, def.id, null, setJob))}
            />
          )}
        </ListSection>
      )}

      {managed.length > 0 && (
        <ListSection header={tr('Установлены', 'Installed')}>
          {managed.map((v) => {
            const to = lines ? updateFor(def.id, v.version, L) : null;
            const line = lineOf(v.version, L);
            const eolPassed = line && typeof line.eol === 'string' && line.eol <= day;
            return (
              <ListRow
                key={v.version + (v.name ?? '')}
                icon={ICON}
                iconColor={v.isDefault ? def.color : '#8E8E93'}
                title={`${def.title} ${v.version}`}
                subtitle={
                  [
                    v.isDefault && tr('основная', 'main'),
                    to && tr(`есть ${to}`, `${to} available`),
                    def.id === 'php' ? v.where : '',
                  ]
                    .filter(Boolean)
                    .join(' · ') || undefined
                }
                right={
                  busy?.endsWith(v.version) ? (
                    <ActivityIndicator />
                  ) : eolPassed ? (
                    <Badge label={tr('не поддерживается', 'end of life')} tone="danger" />
                  ) : to ? (
                    <Badge label={tr('обновление', 'update')} tone="warning" />
                  ) : v.isDefault ? (
                    <Badge label={tr('основная', 'main')} tone="success" />
                  ) : undefined
                }
                onPress={busy ? undefined : () => versionMenu(v)}
              />
            );
          })}
        </ListSection>
      )}

      {others.length > 0 && (
        <ListSection
          header={tr('Также на сервере', 'Also on the server')}
          footer={tr(
            'Поставлены не приложением: пакеты системы, nvm, pyenv, rustup пользователей. Их не трогаю.',
            'Not installed by the app: system packages, users’ nvm, pyenv, rustup. Left as they are.',
          )}>
          {others.map((v, i) => (
            <ListRow
              key={`${v.where}${v.version}${i}`}
              icon={ICON}
              iconColor="#8E8E93"
              title={`${def.title} ${v.version}`}
              subtitle={v.where}
              right={
                v.isDefault ? <Badge label={tr('сейчас', 'current')} tone="muted" /> : undefined
              }
            />
          ))}
        </ListSection>
      )}

      {(busy || job) && <JobLog title={tr('Выполняю…', 'Working…')} job={job} running={!!busy} />}
      <ErrorText error={error} />

      {(def.id === 'node' || def.id === 'python') && st && (main || managed.length > 0) && (
        <ListSection
          header={tr('Инструменты', 'Tools')}
          footer={tr('Нажмите, чтобы поставить или обновить.', 'Tap to install or update.')}>
          {TOOLS[def.id].map((t) => {
            const at = data?.tools[t.id];
            return (
              <ListRow
                key={t.id}
                icon={{ ios: 'wrench.and.screwdriver.fill', android: 'build', web: 'build' }}
                iconColor={at ? def.color : '#8E8E93'}
                title={t.title}
                subtitle={at ? `${t.hint} · ${at}` : t.hint}
                right={
                  busy === `t-${t.id}` ? (
                    <ActivityIndicator />
                  ) : at ? (
                    <Badge label={tr('есть', 'installed')} tone="success" />
                  ) : undefined
                }
                onPress={busy ? undefined : () => void tool(t.id)}
              />
            );
          })}
        </ListSection>
      )}

      <ListSection
        header={tr('Установить версию', 'Install a version')}
        footer={
          !canInstall
            ? def.id === 'php'
              ? tr(
                  'Ставить версии PHP приложение умеет на Debian и Ubuntu. Здесь — переключать установленные.',
                  'The app installs PHP versions on Debian and Ubuntu. Here it switches the installed ones.',
                )
              : tr(
                  'Deno не выпускает сборки для Alpine (musl).',
                  'Deno has no Alpine (musl) builds.',
                )
            : tr(
                'Список и сроки поддержки — endoflife.date. Ставится последний выпуск линии с проверкой контрольной суммы.',
                'Lines and support dates come from endoflife.date. The newest release of a line is installed, checksum verified.',
              )
        }>
        {!lines && !linesErr && (
          <View style={styles.pad}>
            <ActivityIndicator />
          </View>
        )}
        {linesErr ? (
          <ListRow
            icon={{ ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }}
            iconColor="#FF9500"
            title={tr('Список версий не загрузился', 'Version list did not load')}
            subtitle={linesErr instanceof Error ? linesErr.message : String(linesErr)}
          />
        ) : null}
        {canInstall &&
          shown.map((l) => {
            const has = managed.find((v) => lineOf(v.version, L)?.cycle === l.cycle);
            const eol = typeof l.eol === 'string' && l.eol <= day;
            return (
              <ListRow
                key={l.cycle}
                icon={{ ios: 'arrow.down.circle.fill', android: 'download', web: 'download' }}
                iconColor={eol ? '#8E8E93' : def.color}
                title={`${def.title} ${l.cycle}${l.lts ? ' LTS' : ''}`}
                subtitle={[
                  l.latest.replace(/\+.*$/, ''),
                  typeof l.eol === 'string'
                    ? eol
                      ? tr(`не поддерживается с ${l.eol}`, `end of life since ${l.eol}`)
                      : tr(`поддержка до ${l.eol}`, `supported until ${l.eol}`)
                    : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
                right={
                  busy === `i-${l.cycle}` ? (
                    <ActivityIndicator />
                  ) : has ? (
                    <Badge label={tr('установлена', 'installed')} tone="success" />
                  ) : undefined
                }
                onPress={busy ? undefined : () => lineMenu(l)}
              />
            );
          })}
      </ListSection>
      {canInstall && lines && (
        <Pressable onPress={() => setOld(!old)} style={styles.pad}>
          <ThemedText style={{ color: theme.accent }}>
            {old
              ? tr('Только актуальные', 'Current ones only')
              : tr('Показать старые версии', 'Show older versions')}
          </ThemedText>
        </Pressable>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { paddingHorizontal: Spacing.three, paddingVertical: Spacing.two },
});
