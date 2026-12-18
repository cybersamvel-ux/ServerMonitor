import { parseAddress, parseServerList, withoutDuplicates } from '../src/lib/import-servers';

describe('parseAddress', () => {
  it('reads user, password, host and port', () => {
    expect(parseAddress('deploy:s3cr@t@10.0.0.5:2222')).toBeNull(); // @ in a password needs a table
    expect(parseAddress('deploy:pw@10.0.0.5:2222')).toEqual({
      username: 'deploy',
      password: 'pw',
      host: '10.0.0.5',
      port: 2222,
    });
    expect(parseAddress('example.com')).toEqual({
      username: undefined,
      password: undefined,
      host: 'example.com',
      port: 22,
    });
    expect(parseAddress('[2001:db8::1]:22')?.host).toBe('2001:db8::1');
    expect(parseAddress('bad host')).toBeNull();
    expect(parseAddress('h.com:99999')).toBeNull();
  });
});

describe('parseServerList', () => {
  it('reads free lines with groups', () => {
    const r = parseServerList(
      '[Прод]\nroot@1.2.3.4 Web 1\nWeb 2 admin@web2.example.com:2200\n\n[Тест]\n5.6.7.8 2222 Test box\nnot a server\n',
    );
    expect(r.rows.map((x) => [x.name, x.username, x.host, x.port, x.group])).toEqual([
      ['Web 1', 'root', '1.2.3.4', 22, 'Прод'],
      ['Web 2', 'admin', 'web2.example.com', 2200, 'Прод'],
      ['Test box', 'root', '5.6.7.8', 2222, 'Тест'],
    ]);
    expect(r.errors).toEqual([{ line: 7, text: 'not a server' }]);
  });

  it('reads many addresses on one line', () => {
    const r = parseServerList('10.0.0.1, 10.0.0.2 10.0.0.3:2222\n10.0.0.4', 'root');
    expect(r.rows.map((x) => [x.host, x.port, x.username])).toEqual([
      ['10.0.0.1', 22, 'root'],
      ['10.0.0.2', 22, 'root'],
      ['10.0.0.3', 2222, 'root'],
      ['10.0.0.4', 22, 'root'],
    ]);
  });

  it('reads access lists', () => {
    const r = parseServerList(
      '1.1.1.1 admin Pa$$w0rd\n2.2.2.2:2222 ubuntu secret Web\n3.3.3.3;deploy;p;w\n4.4.4.4:22:root:x:y\n5.5.5.5:bob:pw\nuser@6.6.6.6 pw6\n7.7.7.7 Web server',
    );
    expect(r.rows.map((x) => [x.host, x.port, x.username, x.password, x.name])).toEqual([
      ['1.1.1.1', 22, 'admin', 'Pa$$w0rd', '1.1.1.1'],
      ['2.2.2.2', 2222, 'ubuntu', 'secret', 'Web'],
      ['3.3.3.3', 22, 'deploy', 'p', 'w'],
      ['4.4.4.4', 22, 'root', 'x:y', '4.4.4.4'],
      ['5.5.5.5', 22, 'bob', 'pw', '5.5.5.5'],
      ['6.6.6.6', 22, 'user', 'pw6', '6.6.6.6'],
      ['7.7.7.7', 22, 'root', undefined, 'Web server'],
    ]);
  });

  it('reads hosting e-mail blocks', () => {
    const r = parseServerList(
      'Ваш сервер готов!\nIP-адрес: 10.1.1.1\nЛогин: root\nПароль: abc:123\n\nIP: 10.1.1.2\nПорт: 2200\nLogin: admin\nPassword: q',
    );
    expect(r.rows.map((x) => [x.host, x.port, x.username, x.password])).toEqual([
      ['10.1.1.1', 22, 'root', 'abc:123'],
      ['10.1.1.2', 2200, 'admin', 'q'],
    ]);
  });

  it('reads CSV with a header', () => {
    const r = parseServerList(
      'name;host;port;user;password;group;tags\n"Shop, main";1.1.1.1;22;root;pa;ss;Clients;prod web\nDB;db.local;;postgres;;;\n',
    );
    expect(r.rows[0]).toMatchObject({ name: 'Shop, main', host: '1.1.1.1', username: 'root' });
    expect(r.rows[1]).toMatchObject({
      name: 'DB',
      host: 'db.local',
      port: 22,
      username: 'postgres',
    });
  });

  it('reads tab separated and comma tables', () => {
    const r = parseServerList('host,user,tags\n10.0.0.1,ubuntu,"a,b"\n');
    expect(r.rows[0]).toMatchObject({ host: '10.0.0.1', username: 'ubuntu', tags: ['a', 'b'] });
  });

  it('reads an ssh config', () => {
    const r = parseServerList(
      'Host *\n  ServerAliveInterval 30\nHost web\n  HostName 1.2.3.4\n  User deploy\n  Port 2022\nHost db db-alias\n  HostName db.example.com\n',
    );
    expect(r.rows.map((x) => [x.name, x.host, x.username, x.port])).toEqual([
      ['web', '1.2.3.4', 'deploy', 2022],
      ['db', 'db.example.com', 'root', 22],
    ]);
  });

  it('skips duplicates', () => {
    const { rows } = parseServerList('a.com\nroot@a.com\nb.com');
    const { fresh, dup } = withoutDuplicates(rows, [{ host: 'B.com', port: 22, username: 'root' }]);
    expect(fresh.map((r) => r.host)).toEqual(['a.com']);
    expect(dup.length).toBe(2);
  });
});
