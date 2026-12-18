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

/** An interactive shell channel (PTY). */
export type Shell = {
  readonly isOpen: boolean;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): Promise<void>;
};

export type ShellOptions = {
  term?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
  /** Run this instead of the login shell (still with a PTY). */
  command?: string;
};

export type ShellEvents = {
  onData: (data: ArrayBuffer) => void;
  onClosed?: (exitCode: number | undefined) => void;
};

/** One live SSH connection. Commands run as separate channels over it. */
export type LocalForward = {
  readonly localPort: number;
  readonly isOpen: boolean;
  readonly httpUrl: string;
  close(): Promise<void>;
};

export interface Connection {
  exec(command: string): Promise<ExecResult>;
  /** Interactive shell with a PTY (newer native builds only). */
  openShell?(options: ShellOptions, events: ShellEvents): Promise<Shell>;
  /** Local port forward over this connection (newer native builds only). */
  forwardLocal?(
    options: { remoteHost: string; remotePort: number },
    events?: { onClosed?: (reason: string | undefined) => void },
  ): Promise<LocalForward>;
  disconnect(): Promise<void>;
  readonly isConnected: boolean;
}

export type SshErrorCode =
  | 'AUTH_FAILED'
  | 'HOST_KEY_REJECTED'
  | 'TIMEOUT'
  /** The app closed the connection (background, network change, server edited). */
  | 'CANCELLED'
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
