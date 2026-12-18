import { mgrElems, parseTable } from '@/lib/panel-adapters';

// All fixtures here are hand-written from the panels' documented formats: the panels
// themselves (FASTPANEL mogwai, ISPmanager mgrctl) can't run in a throwaway container.

describe('parseTable', () => {
  // Box-drawn table as printed by CLI table libraries (mogwai `sites list`).
  const BOXED = `+----+--------------+----------+--------------------------------+
| ID | SERVER_NAME  | OWNER    | DOCUMENT_ROOT                  |
+----+--------------+----------+--------------------------------+
|  1 | example.com  | fastuser | /var/www/fastuser/data/www/ex  |
|  2 | shop.test    |          | /var/www/shop/data/www/shop    |
+----+--------------+----------+--------------------------------+
`;

  test('box-drawn table with | separators and an empty cell', () => {
    expect(parseTable(BOXED)).toEqual([
      {
        id: '1',
        server_name: 'example.com',
        owner: 'fastuser',
        document_root: '/var/www/fastuser/data/www/ex',
      },
      {
        id: '2',
        server_name: 'shop.test',
        owner: '',
        document_root: '/var/www/shop/data/www/shop',
      },
    ]);
  });

  test('plain table split on runs of spaces; single spaces stay inside a cell', () => {
    const out = `NAME        USER      CHARSET   SERVER
shop_db     shop      utf8mb4   MySQL 8.0
blog        blog_u    utf8      MariaDB 10.11
`;
    expect(parseTable(out)).toEqual([
      {
        name: 'shop_db',
        user: 'shop',
        charset: 'utf8mb4',
        server: 'MySQL 8.0',
      },
      {
        name: 'blog',
        user: 'blog_u',
        charset: 'utf8',
        server: 'MariaDB 10.11',
      },
    ]);
  });

  test('tab-separated', () => {
    expect(parseTable('Domain\tStatus\nmail.example.com\tactive\n')).toEqual([
      { domain: 'mail.example.com', status: 'active' },
    ]);
  });

  test('empty output, header only, separators only', () => {
    expect(parseTable('')).toEqual([]);
    expect(parseTable('NAME  USER\n')).toEqual([]);
    expect(parseTable('+----+\n|====|\n')).toEqual([]);
  });

  test('CRLF line endings', () => {
    expect(parseTable(BOXED.replace(/\n/g, '\r\n'))[0]).toEqual({
      id: '1',
      server_name: 'example.com',
      owner: 'fastuser',
      document_root: '/var/www/fastuser/data/www/ex',
    });
  });

  test('odd: row with fewer cells, row with more cells, unicode', () => {
    const out = `DOMAIN          OWNER
пример.рф       user1
lonely.example
a.com           u2        extra
`;
    expect(parseTable(out)).toEqual([
      { domain: 'пример.рф', owner: 'user1' },
      { domain: 'lonely.example', owner: '' },
      { domain: 'a.com', owner: 'u2' },
    ]);
  });
});

describe('mgrElems', () => {
  // mgrctl -m ispmgr -o json webdomain: values wrapped as {"$": "..."}.
  const JSON_LIST = JSON.stringify({
    doc: {
      $lang: 'ru',
      $func: 'webdomain',
      $binary: '/ispmgr',
      tparams: { out: { $: 'json' }, func: { $: 'webdomain' } },
      elem: [
        {
          name: { $: 'example.com' },
          owner: { $: 'www-root' },
          docroot: { $: '/var/www/www-root/data/www/example.com' },
          php_mode: { $: 'php_mode_fcgi_apache' },
          active: { $: 'on' },
          ipaddr: { $: '203.0.113.5, 2001:db8::5' },
        },
        {
          name: { $: 'old.example.com' },
          owner: { $: 'www-root' },
          active: { $: 'off' },
        },
      ],
    },
  });

  test('json list with $-wrapped values', () => {
    const e = mgrElems(JSON_LIST);
    expect(e).toHaveLength(2);
    expect(e[0]).toEqual({
      name: 'example.com',
      owner: 'www-root',
      docroot: '/var/www/www-root/data/www/example.com',
      php_mode: 'php_mode_fcgi_apache',
      active: 'on',
      ipaddr: '203.0.113.5, 2001:db8::5',
    });
    expect(e[1].active).toBe('off');
  });

  test('json: plain values, numbers, nulls, a single elem object, no doc wrapper', () => {
    expect(mgrElems('{"elem":{"name":"db1","size":12.5,"owner":null,"v":{"v":"x"}}}')).toEqual([
      { name: 'db1', size: '12.5', owner: '', v: 'x' },
    ]);
  });

  test('json without elements', () => {
    expect(mgrElems('{"doc":{"$lang":"en","$func":"email"}}')).toEqual([]);
  });

  test('json error throws with the panel message', () => {
    const err = JSON.stringify({
      doc: {
        error: {
          $type: 'exists',
          $object: 'name',
          msg: { $: 'WWW-domain with the name example.com already exists' },
        },
      },
    });
    expect(() => mgrElems(err)).toThrow('WWW-domain with the name example.com already exists');
    // No msg: falls back to the object name.
    expect(() => mgrElems('{"doc":{"error":{"$type":"access","$object":"func"}}}')).toThrow('func');
  });

  test('text output: key=value tokens, values with spaces', () => {
    const out = `name=example.com owner=www-root php=PHP 8.2 (FastCGI) active=on
name=b.example owner=user2 active=off

garbage line without pairs
`;
    expect(mgrElems(out)).toEqual([
      {
        name: 'example.com',
        owner: 'www-root',
        php: 'PHP 8.2 (FastCGI)',
        active: 'on',
      },
      { name: 'b.example', owner: 'user2', active: 'off' },
    ]);
  });

  test('empty output', () => {
    expect(mgrElems('')).toEqual([]);
  });

  test('CRLF text output', () => {
    expect(mgrElems('name=a.com owner=u1\r\nname=b.com owner=u2\r\n')).toEqual([
      { name: 'a.com', owner: 'u1' },
      { name: 'b.com', owner: 'u2' },
    ]);
  });

  test('odd: text value containing " key=" is cut at that token', () => {
    // A URL-ish value with a query string: the parser can't tell it from a new key.
    expect(mgrElems('name=x.com redirect=https://x.com/?a=1 b=2')).toEqual([
      { name: 'x.com', redirect: 'https://x.com/?a=1', b: '2' },
    ]);
  });
});
