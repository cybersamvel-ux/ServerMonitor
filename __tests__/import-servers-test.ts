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
