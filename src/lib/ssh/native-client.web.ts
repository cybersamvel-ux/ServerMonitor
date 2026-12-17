import { SshClientError, type ConnectParams, type Connection } from './types';

export async function openConnection(_params: ConnectParams): Promise<Connection> {
  throw new SshClientError(
    'UNAVAILABLE',
    'SSH работает только в мобильном приложении. В браузере доступен демо-сервер.',
  );
}
