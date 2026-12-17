import { SshClientError, type ConnectParams, type Connection } from './types';
import { tr } from '../i18n';

export async function openConnection(_params: ConnectParams): Promise<Connection> {
  throw new SshClientError(
    'UNAVAILABLE',
    tr(
      'SSH работает только в мобильном приложении. В браузере доступен демо-сервер.',
      'SSH works only in the mobile app. The demo server is available in the browser.',
    ),
  );
}
