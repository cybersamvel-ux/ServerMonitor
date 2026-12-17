export type ExecResult = { stdout: string; stderr: string; exitCode: number };

export type HostKey = { algorithm: string; fingerprint: string; publicKey: string };

export type SshAuth =
  | { type: 'password'; password: string }
  | { type: 'privateKey'; privateKey: string; passphrase?: string };

export type ConnectParams = {
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
  verifyHostKey: (key: HostKey) => boolean | Promise<boolean>;
  onDisconnected: (reason: string) => void;
};

/** One live SSH connection. Commands run as separate channels over it. */
export interface Connection {
  exec(command: string): Promise<ExecResult>;
  disconnect(): Promise<void>;
  readonly isConnected: boolean;
}

export type SshErrorCode =
  | 'AUTH_FAILED'
  | 'HOST_KEY_REJECTED'
  | 'TIMEOUT'
  | 'UNAVAILABLE'
  | 'NO_CREDENTIALS'
  | 'UNSUPPORTED_OS'
  | 'UNKNOWN';

export class SshClientError extends Error {
  constructor(
    public code: SshErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SshClientError';
  }
}
