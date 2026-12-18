import { describeContainer, parsePorts } from '@/lib/docker-format';

// State + Status pairs below are real `docker ps -a --format '{{.State}}\t{{.Status}}'`
// output from Docker 29 (containers smt-b-* created for these tests) unless marked.
describe('describeContainer', () => {
  test('running, with and without a health check', () => {
    expect(describeContainer('running', 'Up 19 seconds')).toEqual({
      kind: 'running',
      label: 'работает',
      detail: 'работает 19 секунд',
    });
    expect(describeContainer('running', 'Up 7 seconds (healthy)')).toEqual({
      kind: 'running',
      label: 'работает',
      detail: 'работает 7 секунд · проверка ОК',
    });
    expect(describeContainer('running', 'Up 2 seconds (health: starting)').detail).toBe(
      'работает 2 секунды · проверка идёт',
    );
    expect(describeContainer('running', 'Up Less than a second').detail).toBe(
      'работает меньше секунды',
    );
  });

  test('a stop is not a crash; the agent knows better than the exit code', () => {
    const kind = (status: string, crashed?: boolean) =>
      describeContainer('exited', status, crashed).kind;
    expect(kind('Exited (130) 1 hour ago')).toBe('stopped');
    expect(kind('Exited (1) 1 hour ago')).toBe('failed');
    expect(kind('Exited (1) 1 hour ago', false)).toBe('stopped');
    expect(kind('Exited (137) 1 hour ago', true)).toBe('failed');
  });

  test('unhealthy', () => {
    expect(describeContainer('running', 'Up 7 seconds (unhealthy)')).toEqual({
      kind: 'unhealthy',
      label: 'нездоров',
      detail: 'работает 7 секунд, проверка не проходит',
    });
  });

  test('paused', () => {
    expect(describeContainer('paused', 'Up 8 seconds (Paused)')).toEqual({
      kind: 'paused',
      label: 'пауза',
      detail: 'запущен 8 секунд назад',
    });
  });

  test('restarting with exit code', () => {
    expect(describeContainer('restarting', 'Restarting (2) 2 seconds ago')).toEqual({
      kind: 'restarting',
      label: 'перезапуск',
      detail: 'падает с кодом 2 и перезапускается',
    });
  });

  test('exited: 0/137/143 are stops, other codes are crashes', () => {
    expect(describeContainer('exited', 'Exited (137) 1 second ago')).toEqual({
      kind: 'stopped',
      label: 'остановлен',
      detail: 'остановлен 1 секунду назад',
    });
    expect(describeContainer('exited', 'Exited (3) 4 seconds ago')).toEqual({
      kind: 'failed',
      label: 'упал',
      detail: 'упал 4 секунды назад · код выхода 3',
    });
    // hand-written: other go-units durations
    expect(describeContainer('exited', 'Exited (0) 5 months ago').detail).toBe(
      'остановлен 5 месяцев назад',
    );
    expect(describeContainer('exited', 'Exited (143) About an hour ago').detail).toBe(
      'остановлен около часа назад',
    );
    expect(describeContainer('exited', 'Exited (-1) 21 hours ago')).toMatchObject({
      kind: 'failed',
      detail: 'упал 21 час назад · код выхода -1',
    });
  });

  test('created', () => {
    expect(describeContainer('created', 'Created')).toEqual({
      kind: 'created',
      label: 'создан',
      detail: 'ещё не запускался',
    });
  });

  test('Russian plurals of docker durations', () => {
    const d = (s: string) => describeContainer('running', `Up ${s}`).detail;
    expect(d('About a minute')).toBe('работает около минуты');
    expect(d('11 minutes')).toBe('работает 11 минут');
    expect(d('22 hours')).toBe('работает 22 часа');
    expect(d('3 days')).toBe('работает 3 дня');
    expect(d('2 weeks')).toBe('работает 2 недели');
    expect(d('21 months')).toBe('работает 21 месяц');
    expect(d('2 years')).toBe('работает 2 года');
    expect(d('5 years')).toBe('работает 5 лет');
  });

  test('unknown text is kept as is', () => {
    expect(describeContainer('dead', 'Dead')).toEqual({
      kind: 'stopped',
      label: 'остановлен',
      detail: 'Dead',
    });
    expect(describeContainer('removing', 'Removal In Progress').detail).toBe('Removal In Progress');
    expect(describeContainer('running', 'Up forever-ish').detail).toBe('работает forever-ish');
    expect(describeContainer('running', '').detail).toBe('');
    expect(describeContainer('', '')).toMatchObject({ kind: 'stopped', detail: '' });
  });

  test('trailing \\r from a CRLF line', () => {
    expect(describeContainer('running', 'Up 3 days (healthy)\r')).toMatchObject({
      kind: 'running',
      detail: 'работает 3 дня · проверка ОК',
    });
  });
});

describe('parsePorts', () => {
  test('real: IPv4 + IPv6 of the same port shown once', () => {
    expect(
      parsePorts(
        '0.0.0.0:18053->53/udp, [::]:18053->53/udp, 0.0.0.0:18080->80/tcp, [::]:18080->80/tcp',
      ),
    ).toEqual([
      { host: undefined, hostPort: '18053', port: '53', proto: 'udp', public: true },
      { host: undefined, hostPort: '18080', port: '80', proto: 'tcp', public: true },
    ]);
  });

  test('real: localhost-only and unpublished ports', () => {
    expect(parsePorts('127.0.0.1:16379->6379/tcp')).toEqual([
      { host: '127.0.0.1', hostPort: '16379', port: '6379', proto: 'tcp', public: false },
    ]);
    expect(parsePorts('6379/tcp')).toEqual([
      { host: undefined, hostPort: undefined, port: '6379', proto: 'tcp', public: false },
    ]);
  });

  test('ranges and specific IPv6 addresses (hand-written in docker ps format)', () => {
    expect(parsePorts('0.0.0.0:8000-8010->8000-8010/tcp')).toEqual([
      { host: undefined, hostPort: '8000-8010', port: '8000-8010', proto: 'tcp', public: true },
    ]);
    expect(parsePorts('[::1]:8080->80/tcp, [2001:db8::5]:443->443/tcp')).toEqual([
      { host: '::1', hostPort: '8080', port: '80', proto: 'tcp', public: false },
      { host: '2001:db8::5', hostPort: '443', port: '443', proto: 'tcp', public: false },
    ]);
    expect(parsePorts('80/tcp, 443/tcp, 3478/udp').map((p) => p.port)).toEqual([
      '80',
      '443',
      '3478',
    ]);
  });

  test('empty and garbage', () => {
    expect(parsePorts('')).toEqual([]);
    expect(parsePorts(' , ')).toEqual([]);
    expect(parsePorts('not a port')).toEqual([]);
  });

  test('CRLF tail', () => {
    expect(parsePorts('127.0.0.1:16379->6379/tcp\r')).toHaveLength(1);
  });
});
