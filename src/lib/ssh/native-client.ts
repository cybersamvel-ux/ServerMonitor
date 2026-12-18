import { SshClientError, type ConnectParams, type Connection, type ExecResult } from './types';
import { tr } from '../i18n';

/**
 * Thin wrapper around @osuki-dev/react-native-ssh (russh via Nitro Modules).
 * The module is required lazily so the app still starts in Expo Go / web,
 * where the native code is missing — SSH then fails with a clear error.
 */
type NativeConnection = {
  exec(command: string): Promise<ExecResult>;
  disconnect(): Promise<void>;
  readonly isConnected: boolean;
};

type NativeModule = {
  connect(options: {
    host: string;
    port?: number;
    username: string;
    auth: ConnectParams['auth'];
    verifyHostKey: ConnectParams['verifyHostKey'];
    onDisconnected?: (reason: string) => void;
    connectTimeoutMs?: number;
    keepaliveIntervalMs?: number;
    keepaliveMax?: number;
  }): Promise<NativeConnection>;
};

let cached: NativeModule | null | undefined;

function loadNative(): NativeModule | null {
  if (cached !== undefined) return cached;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cached = require('@osuki-dev/react-native-ssh') as NativeModule;
  } catch {
    cached = null;
  }
  return cached;
}

export async function openConnection(params: ConnectParams): Promise<Connection> {
  const native = loadNative();
  if (!native) {
    throw new SshClientError(
      'UNAVAILABLE',
      tr(
        'SSH недоступен в этой сборке — нужен development build (Expo Go не подходит)',
        'SSH is not available in this build — a development build is required (Expo Go won’t work)',
      ),
    );
  }
  try {
    return await native.connect({
      host: params.host,
      port: params.port,
      username: params.username,
      auth: params.auth,
      verifyHostKey: params.verifyHostKey,
      onDisconnected: params.onDisconnected,
      // Slow sshd (UseDNS, GSSAPI, PAM) and jump hosts need more than 10 s.
      connectTimeoutMs: 15_000,
      keepaliveIntervalMs: 10_000,
      keepaliveMax: 2,
    });
  } catch (e) {
    throw mapError(e);
  }
}

function mapError(e: unknown): SshClientError {
  const code = (e as { code?: string })?.code;
  const message = e instanceof Error ? e.message : String(e);
  switch (code) {
    case 'AUTH_FAILED':
      return new SshClientError(
        'AUTH_FAILED',
        tr('Неверный логин, пароль или ключ', 'Wrong username, password or key'),
      );
    case 'HOST_KEY_REJECTED':
      return new SshClientError(
        'HOST_KEY_REJECTED',
        tr(
          'Ключ сервера изменился — приложение не подключается. Откройте сервер, чтобы сверить ключ.',
          'The server key has changed, so the app won’t connect. Open the server to verify the key.',
        ),
      );
    case 'TIMEOUT':
      return new SshClientError('TIMEOUT', tr('Таймаут подключения', 'Connection timed out'));
    case 'KEY':
      return new SshClientError(
        'AUTH_FAILED',
        tr(
          'Не удалось прочитать приватный ключ (или неверная passphrase)',
          'Couldn’t read the private key (or wrong passphrase)',
        ),
      );
    default:
      return new SshClientError(
        'UNKNOWN',
        message || tr('Не удалось подключиться', 'Couldn’t connect'),
      );
  }
}
