import {
  backupsCommand,
  backupSlug,
  configTooOpen,
  detailsCommand,
  NoWpCliError,
  parseBackups,
  parseDetails,
  parseSecurity,
  parseWpList,
  siteHost,
  WP_LIST_COMMAND,
} from '@/lib/wp';

// Real: WP_LIST_COMMAND in debian:12 with PHP 8.2 and Debian's wordpress package (6.1.9) copied to
// /var/www/wp (owner root) and "/home/bob/sites/my blog" (wp-config.php one level up, owned by bob).
// A wp-includes/version.php under wp-content was planted too (filtered out). No WP-CLI, so no @@INFO.
const REAL_LIST = `php=8.2.37
@@SITE\t/home/bob/sites/my blog\t6.1.9\tbob
@@SITE\t/var/www/wp\t6.1.9\troot
@@END
`;

// Hand-written @@INFO lines in the format INFO_PHP prints (siteurl, core update, plugin/theme update
// counts, blog_public, site name), after a real-looking `wp --version` line.
const LIST_WITH_INFO = `php=8.3.6
wpcli=WP-CLI 2.11.0
@@SITE\t/var/www/blog\t6.6.2\twww-data
@@INFO\thttps://blog.example.com\t6.7.1\t3\t1\t0\tMy  Blog — тест
@@SITE\t/var/www/broken\t6.5\twww-data
@@END
`;

// Hand-written from WP-CLI's documented --format=json output (plugin list, theme list, user list,
// core check-update, db size --human-readable) and `wp config get` / `wp core version`.
const DETAILS = `owner=www-data
php=8.3.6
@@VER
6.6.2
@@URL
https://blog.example.com
https://www.blog.example.com
@@CORE
[{"version":"6.7.1","update_type":"major","package_url":"https://downloads.wordpress.org/release/wordpress-6.7.1.zip"},{"version":"6.6.3","update_type":"minor","package_url":"https://downloads.wordpress.org/release/wordpress-6.6.3-partial-2.zip"}]
@@PLUGINS
[{"name":"akismet","title":"Akismet Anti-spam: Spam Protection","status":"active","version":"5.3.3","update":"available","update_version":"5.3.5","auto_update":"off"},{"name":"hello","title":"","status":"inactive","version":"1.7.2","update":"none","update_version":"","auto_update":"on"},{"name":"advanced-cache.php","title":"","status":"dropin","version":"","update":"none","update_version":null,"auto_update":"off"},{"name":"loader","title":"MU loader","status":"must-use","version":"1.0","update":"none","update_version":null,"auto_update":"off"}]
@@THEMES
[{"name":"twentytwentyfour","title":"Twenty Twenty-Four","status":"active","version":"1.2","update":"available","update_version":"1.3","auto_update":"on"}]
@@USERS
[{"ID":1,"user_login":"admin","user_email":"admin@example.com","roles":"administrator","user_registered":"2024-01-01 10:00:00"},{"ID":7,"user_login":"jane","user_email":"jane@example.com","roles":"editor,author","user_registered":"2024-05-02 08:30:00"}]
@@DEBUG
1
@@MAINT
on
@@DB
[{"Name":"wp_blog","Size":"12 MB"}]
@@END
`;

describe('parseWpList', () => {
  test('real output: path with a space, owner from wp-config.php one level up', () => {
    expect(parseWpList(REAL_LIST)).toEqual({
      php: '8.2.37',
      wpcli: '',
      sites: [
        {
          path: '/home/bob/sites/my blog',
          version: '6.1.9',
          owner: 'bob',
          url: '',
          title: '',
          coreUpdate: '',
          pluginUpdates: 0,
          themeUpdates: 0,
          public: true,
        },
        expect.objectContaining({ path: '/var/www/wp', owner: 'root', version: '6.1.9' }),
      ],
    });
  });

  test('@@INFO fills the site above it; a site WP-CLI could not load keeps defaults', () => {
    const o = parseWpList(LIST_WITH_INFO);
    expect(o.wpcli).toBe('2.11.0');
    expect(o.sites[0]).toEqual({
      path: '/var/www/blog',
      version: '6.6.2',
      owner: 'www-data',
      url: 'https://blog.example.com',
      title: 'My  Blog — тест',
      coreUpdate: '6.7.1',
      pluginUpdates: 3,
      themeUpdates: 1,
      public: false,
    });
    expect(o.sites[1]).toMatchObject({ url: '', public: true, pluginUpdates: 0 });
    expect(siteHost(o.sites[0])).toBe('blog.example.com');
    expect(siteHost(o.sites[1])).toBe('broken');
  });

  test('no sites; PHP missing prints an empty version', () => {
    expect(parseWpList('php=\n@@END\n')).toEqual({ sites: [], php: '', wpcli: '' });
  });

  test('no marker throws', () => {
    expect(() => parseWpList('')).toThrow(/\S/);
    expect(() => parseWpList('php=8.2.37\n@@SITE\t/var/www/wp\t6.1.9\troot\n')).toThrow(/\S/);
  });

  // Was a bug (fixed): CRLF leaves "\r" in the last field: owner "root\r", title "...\r", php "8.2.37\r" is trimmed but owner is not.
  test('CRLF: owner and title without \\r', () => {
    const o = parseWpList(LIST_WITH_INFO.replace(/\n/g, '\r\n'));
    expect(o.sites[0].owner).toBe('www-data');
    expect(o.sites[0].title).toBe('My  Blog — тест');
  });

  test('command looks in the usual web roots and ends with @@END', () => {
    expect(WP_LIST_COMMAND).toContain("-path '*/wp-includes/version.php'");
    expect(WP_LIST_COMMAND.trim().endsWith('echo @@END')).toBe(true);
  });
});

describe('parseDetails', () => {
  test('full hand-written WP-CLI output', () => {
    const d = parseDetails(DETAILS);
    expect(d).toMatchObject({
      url: 'https://blog.example.com',
      home: 'https://www.blog.example.com',
      version: '6.6.2',
      coreUpdates: [
        { version: '6.7.1', type: 'major' },
        { version: '6.6.3', type: 'minor' },
      ],
      debug: true,
      maintenance: true,
      owner: 'www-data',
      php: '8.3.6',
      dbSize: '12 MB',
    });
    expect(d.plugins).toEqual([
      {
        name: 'akismet',
        title: 'Akismet Anti-spam: Spam Protection',
        status: 'active',
        version: '5.3.3',
        update: true,
        updateVersion: '5.3.5',
        autoUpdate: false,
      },
      {
        name: 'hello',
        title: 'hello',
        status: 'inactive',
        version: '1.7.2',
        update: false,
        updateVersion: '',
        autoUpdate: true,
      },
    ]);
    expect(d.themes[0]).toMatchObject({ name: 'twentytwentyfour', update: true, autoUpdate: true });
    expect(d.users).toEqual([
      { id: 1, login: 'admin', email: 'admin@example.com', roles: 'administrator', registered: '2024-01-01 10:00:00' },
      { id: 7, login: 'jane', email: 'jane@example.com', roles: 'editor,author', registered: '2024-05-02 08:30:00' },
    ]);
  });

  test('empty sections: no updates, no debug, no maintenance, PHP notice before JSON', () => {
    const out = DETAILS.replace(/@@CORE\n[^\n]*\n/, '@@CORE\n[]\n')
      .replace('@@DEBUG\n1\n', '@@DEBUG\n\n')
      .replace('@@MAINT\non\n', '@@MAINT\n')
      .replace(
        '@@USERS\n',
        '@@USERS\nDeprecated: Creation of dynamic property Foo::$bar is deprecated in /var/www/blog/wp-content/plugins/foo/foo.php on line 12\n',
      );
    const d = parseDetails(out);
    expect(d.coreUpdates).toEqual([]);
    expect(d.debug).toBe(false);
    expect(d.maintenance).toBe(false);
    expect(d.users).toHaveLength(2);
  });

  test('WP-CLI error instead of the version is thrown with its text', () => {
    const out = 'owner=root\nphp=8.2.37\n@@VER\nError: Error establishing a database connection.\n@@URL\n@@END\n';
    expect(() => parseDetails(out)).toThrow('Error: Error establishing a database connection.');
  });

  test('real: no WP-CLI on the server (detailsCommand in debian:12) → NoWpCliError', () => {
    expect(() => parseDetails('__NOWPCLI__\n')).toThrow(NoWpCliError);
    expect(() => parseDetails('__NOSITE__\n')).toThrow(/\S/);
    expect(() => parseDetails('__NOPHP__\n')).toThrow(/\S/);
  });

  test('empty / no marker', () => {
    expect(() => parseDetails('')).toThrow(/\S/);
    expect(() => parseDetails(DETAILS.replace('@@END\n', ''))).toThrow(/\S/);
  });

  // Was a bug (fixed): sections are looked up as "@@VER\n", so CRLF output reads as "WP-CLI could not load the site".
  test('CRLF output parses', () => {
    expect(parseDetails(DETAILS.replace(/\n/g, '\r\n')).version).toBe('6.6.2');
  });

  test('detailsCommand rejects unsafe paths', () => {
    expect(() => detailsCommand('/var/www/$(id)')).toThrow();
    expect(detailsCommand('/var/www/my blog')).toContain(`P='/var/www/my blog'`);
  });
});

describe('parseSecurity', () => {
  // Hand-written from `wp core verify-checksums` / `wp plugin verify-checksums --format=json` output.
  const SEC = `@@CORE
Warning: File doesn't verify against checksum: wp-includes/version.php
Warning: File should not exist: wp-includes/x.php
Error: WordPress installation doesn't verify against checksums.
@@PLUG
[{"plugin_name":"akismet","file":"akismet.php","message":"Checksum does not match"}]
@@DEBUG
true
@@DISPLAY

@@EDIT
1
@@MODE
644
@@WORLD
/var/www/blog/wp-content/uploads
/var/www/blog/wp-content/cache
@@ADMINS
admin
Blog
jane
@@UPHP
/var/www/blog/wp-content/uploads/2024/01/shell.php
@@END
`;

  test('problems found', () => {
    const r = parseSecurity(SEC, 'blog.example.com');
    expect(r.coreChecksums.ok).toBe(false);
    expect(r.coreChecksums.text).toContain('wp-includes/x.php');
    expect(r.pluginChecksums).toEqual([{ plugin: 'akismet', file: 'akismet.php', message: 'Checksum does not match' }]);
    expect(r.debug).toBe(true);
    expect(r.debugDisplay).toBe(true); // not set → WordPress shows errors
    expect(r.fileEdit).toBe(false);
    expect(r.configMode).toBe('644');
    expect(configTooOpen(r.configMode)).toBe(true);
    expect(r.worldWritable).toHaveLength(2);
    expect(r.weakAdmins).toEqual(['admin', 'Blog']);
    expect(r.phpInUploads).toEqual(['/var/www/blog/wp-content/uploads/2024/01/shell.php']);
  });

  test('clean site', () => {
    const out = `@@CORE
Success: WordPress installation verifies against checksums.
@@PLUG
[]
@@DEBUG
@@DISPLAY
false
@@EDIT
@@MODE
600
@@WORLD
@@ADMINS
jane
@@UPHP
@@END
`;
    const r = parseSecurity(out, 'example.com');
    expect(r).toEqual({
      coreChecksums: { ok: true, text: 'Success: WordPress installation verifies against checksums.' },
      pluginChecksums: [],
      debug: false,
      debugDisplay: false,
      fileEdit: true,
      configMode: '600',
      worldWritable: [],
      weakAdmins: [],
      phpInUploads: [],
    });
    expect(configTooOpen('600')).toBe(false);
  });

  test('signals and missing marker', () => {
    expect(() => parseSecurity('__NOWPCLI__', 'x')).toThrow(NoWpCliError);
    expect(() => parseSecurity('', 'x')).toThrow(/\S/);
  });
});

describe('parseBackups', () => {
  // Real: backupsCommand('/var/www/wp') in debian:12; the folder also had notes.txt and a .part file.
  const REAL = `20261201-120000-replace-db.sql.gz\t12
20261217-193000-full-db.sql.gz\t52
20261217-193000-full-files.tar.gz\t880
20261218-080000-update-db.sql.gz\t20
20261219-000000-full-db.sql.gz.part\t0
notes.txt\t4
@@END
`;

  test('real output: db + files of one backup merged, newest first, junk ignored', () => {
    expect(backupsCommand('/var/www/wp')).toContain(`D='/var/backups/wordpress/${backupSlug('/var/www/wp')}'`);
    expect(parseBackups(REAL)).toEqual([
      { ts: '20261218-080000', kind: 'update', db: '20261218-080000-update-db.sql.gz', kb: 20, dbKb: 20, filesKb: 0 },
      {
        ts: '20261217-193000',
        kind: 'full',
        db: '20261217-193000-full-db.sql.gz',
        files: '20261217-193000-full-files.tar.gz',
        kb: 932,
        dbKb: 52,
        filesKb: 880,
      },
      { ts: '20261201-120000', kind: 'replace', db: '20261201-120000-replace-db.sql.gz', kb: 12, dbKb: 12, filesKb: 0 },
    ]);
  });

  test('no backups / no folder', () => {
    expect(parseBackups('@@END\n')).toEqual([]);
    expect(parseBackups('')).toEqual([]);
  });

  // Was a bug (fixed): the line regex ends with (\d+)$ without allowing \r, so CRLF output gives no backups.
  test('CRLF', () => {
    expect(parseBackups(REAL.replace(/\n/g, '\r\n'))).toHaveLength(3);
  });

  test('backupSlug', () => {
    expect(backupSlug('/var/www/my blog/')).toBe('var_www_my_blog');
    expect(backupSlug('/')).toBe('root');
  });
});
