import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import { Linking, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { ThemedText } from '@/components/themed-text';
import { Spacing } from '@/constants/theme';
import { ACHAT_INSTALL, type ChannelKind } from '@/lib/channels';
import { tr } from '@/lib/i18n';

export const CHANNEL_KINDS: {
  kind: ChannelKind;
  icon: SymbolViewProps['name'];
  color: string;
  hint: string;
}[] = [
  {
    kind: 'achat',
    icon: { ios: 'message.fill', android: 'chat', web: 'chat' },
    color: '#1A62F2',
    hint: tr('Личный чат, группа, тема или канал', 'A private chat, group, topic or channel'),
  },
  {
    kind: 'telegram',
    icon: { ios: 'paperplane.fill', android: 'send', web: 'send' },
    color: '#229ED9',
    hint: tr('Личный чат, группа или канал', 'A private chat, group or channel'),
  },
  {
    kind: 'ntfy',
    icon: { ios: 'bell.fill', android: 'notifications', web: 'notifications' },
    color: '#338574',
    hint: tr('Приложение ntfy или свой сервер', 'The ntfy app or your own server'),
  },
  {
    kind: 'email',
    icon: { ios: 'envelope.fill', android: 'mail', web: 'mail' },
    color: '#FF9500',
    hint: tr('Через ваш SMTP-сервер', 'Through your SMTP server'),
  },
  {
    kind: 'webhook',
    icon: { ios: 'link', android: 'webhook', web: 'webhook' },
    color: '#AF52DE',
    hint: tr('Slack, Discord, Mattermost или свой адрес', 'Slack, Discord, Mattermost or your own'),
  },
];
export const kindOf = (k: ChannelKind) =>
  CHANNEL_KINDS.find((x) => x.kind === k) ?? CHANNEL_KINDS[0];

/** The invitation to connect A-chat, shown until a bot of it is there. */
export function AchatPromo({ onConnect }: { onConnect: () => void }) {
  return (
    <ListSection>
      <View style={styles.promo}>
        <View style={styles.promoHead}>
          <View style={styles.promoIcon}>
            <SymbolView
              name={{ ios: 'message.fill', android: 'chat', web: 'chat' }}
              size={24}
              tintColor="#ffffff"
            />
          </View>
          <View style={styles.flex}>
            <ThemedText type="smallBold" style={styles.promoTitle}>
              {tr('Бот в A-chat', 'A bot in A-chat')}
            </ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              {tr(
                'Присылает алерты и перезапускает то, что упало',
                'Sends alerts and restarts what went down',
              )}
            </ThemedText>
          </View>
        </View>
        <View style={styles.promoButtons}>
          <View style={styles.main}>
            <Button title={tr('Подключить', 'Connect')} onPress={onConnect} />
          </View>
          <View style={styles.flex}>
            <Button
              title={tr('Скачать', 'Get')}
              accessibilityLabel={tr('Скачать A-chat', 'Get A-chat')}
              variant="secondary"
              onPress={() => Linking.openURL(ACHAT_INSTALL).catch(() => {})}
            />
          </View>
        </View>
      </View>
    </ListSection>
  );
}

const styles = StyleSheet.create({
  promo: { padding: Spacing.three, gap: Spacing.three },
  promoButtons: { flexDirection: 'row', gap: Spacing.two },
  main: { flex: 2 },
  promoHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  promoIcon: {
    width: 48,
    height: 48,
    borderRadius: 12,
    backgroundColor: '#1A62F2',
    alignItems: 'center',
    justifyContent: 'center',
  },
  promoTitle: { fontSize: 17, lineHeight: 22 },
  flex: { flex: 1 },
});
