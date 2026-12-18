import { tr } from '@/lib/i18n';
import {
  addPortCommand,
  parsePortInfo,
  portWarning,
  randomPort,
  validPort,
} from '@/lib/ssh-port';

// REAL: PORT_INFO_COMMAND as root in debian:12 with openssh-server (sshd_config Includes sshd_config.d).
const DEBIAN = `ports=22
dropin=1
fw=none
__PORT_OK__
`;

// REAL: alpine:3 with openssh — `sshd -T` printed nothing there, so the list is empty.
const ALPINE = `ports=
dropin=1
fw=none
__PORT_OK__
`;

// Hand-written: Ubuntu with ssh.socket, ufw, two ports, our drop-in, fail2ban.
const UBUNTU = `ports=22 40022
dropin=1
own=1
socket=1
fw=ufw
f2b=1
__PORT_OK__
`;

// Hand-written: RHEL-like without drop-in support, firewalld, SELinux enforcing.
const RHEL = `ports=2200
fw=firewalld
selinux=Enforcing
__PORT_OK__
`;

describe('parsePortInfo', () => {
  test('debian (real)', () => {
    expect(parsePortInfo(DEBIAN)).toEqual({
      ports: [22],
      dropin: true,
      own: false,
      socket: false,
      firewall: 'none',
      selinux: false,
      fail2ban: false,
    });
  });

  test('alpine (real): empty port list', () => {
    const r = parsePortInfo(ALPINE);
    expect(r.ports).toEqual([]);
    expect(r.dropin).toBe(true);
  });

  test('ubuntu: socket, ufw, several ports, fail2ban', () => {
    expect(parsePortInfo(UBUNTU)).toEqual({
      ports: [22, 40022],
      dropin: true,
      own: true,
      socket: true,
      firewall: 'ufw',
      selinux: false,
      fail2ban: true,
    });
  });

  test('rhel: firewalld + SELinux enforcing, no drop-in', () => {
    const r = parsePortInfo(RHEL);
    expect(r).toMatchObject({ ports: [2200], firewall: 'firewalld', selinux: true, dropin: false });
  });

  test('SELinux Disabled/Permissive; pf and ipfw; unknown firewall → none', () => {
    expect(parsePortInfo('selinux=Disabled\n__PORT_OK__').selinux).toBe(false);
    expect(parsePortInfo('selinux=Permissive\n__PORT_OK__').selinux).toBe(true);
    expect(parsePortInfo('fw=pf\n__PORT_OK__').firewall).toBe('pf');
    expect(parsePortInfo('fw=ipfw\n__PORT_OK__').firewall).toBe('ipfw');
    expect(parsePortInfo('fw=nftables\n__PORT_OK__').firewall).toBe('none');
  });

  test('CRLF line endings', () => {
    const r = parsePortInfo(UBUNTU.replace(/\n/g, '\r\n'));
    expect(r.ports).toEqual([22, 40022]);
    expect(r.firewall).toBe('ufw');
    expect(r.socket).toBe(true);
    expect(r.fail2ban).toBe(true);
    expect(parsePortInfo(RHEL.replace(/\n/g, '\r\n')).selinux).toBe(true);
  });

  test('empty output / no marker throws', () => {
    const msg = tr('Сервер не ответил', 'The server didn’t respond');
    expect(() => parsePortInfo('')).toThrow(msg);
    expect(() => parsePortInfo(DEBIAN.replace('__PORT_OK__', ''))).toThrow(msg);
  });

  test('marker only: all defaults', () => {
    expect(parsePortInfo('__PORT_OK__')).toEqual({
      ports: [],
      dropin: false,
      own: false,
      socket: false,
      firewall: 'none',
      selinux: false,
      fail2ban: false,
    });
  });

  test('odd: sshd -T listing the same port twice and junk', () => {
    expect(parsePortInfo('ports=22 abc 0 2222\n__PORT_OK__').ports).toEqual([22, 2222]);
  });
});

describe('port helpers', () => {
  test('validPort', () => {
    expect(validPort(1)).toBe(true);
    expect(validPort(65535)).toBe(true);
    expect(validPort(0)).toBe(false);
    expect(validPort(65536)).toBe(false);
    expect(validPort(22.5)).toBe(false);
  });
  test('portWarning', () => {
    expect(portWarning(22)).toBeNull();
    expect(portWarning(40022)).toBeNull();
    expect(portWarning(80)).not.toBeNull();
    expect(portWarning(2222)).not.toBeNull();
    expect(portWarning(5432)).not.toBeNull();
  });
  test('randomPort is in 20000–60999', () => {
    for (let i = 0; i < 200; i++) {
      const p = randomPort();
      expect(p).toBeGreaterThanOrEqual(20000);
      expect(p).toBeLessThanOrEqual(60999);
    }
  });
  test('addPortCommand keeps old ports and adds the new one once', () => {
    const c = addPortCommand(40022, [22, 40022]);
    expect(c).toContain('for p in 22 40022; do echo "Port $p"');
    expect(c).toContain('if listening 40022; then echo __BUSY__');
    expect(addPortCommand(40022, [22], { again: true })).not.toContain('__BUSY__');
  });
});
