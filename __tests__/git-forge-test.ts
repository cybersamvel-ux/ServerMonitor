import fs from 'fs';
import path from 'path';

import {
  parseForgeInfo,
  parseGitStatus,
  parseLocalRepos,
  parseRemote,
  parseRemoteRepos,
  parseRepoDetails,
  cloneTarget,
  forgeError,
  gitError,
  repoActionScript,
} from '@/lib/git-forge';

const fixture = (name: string) =>
  fs.readFileSync(path.join(__dirname, 'fixtures', 'git-forge', name), 'utf8');

const NO_ANSWER = /Сервер не ответил|did not answer/;

// ---------- parseGitStatus ----------

// Real GIT_STATUS_COMMAND output in debian:12 with git 2.39.5. gh and glab are stub
// scripts (version line, `api user`) reading real-format ~/.config/gh/hosts.yml (two hosts)
// and ~/.config/glab-cli/config.yml (gitlab.com with a token, gitlab.example.com without).
const STATUS = fixture('git-status.txt');

describe('parseGitStatus', () => {
  test('git, gh with two hosts (one offline), glab with one logged-in host', () => {
    expect(parseGitStatus(STATUS)).toEqual({
      git: '2.39.5',
      github: {
        installed: true,
        version: '2.63.2',
        accounts: [
          { host: 'github.com', user: 'octocat' },
          { host: 'ghe.example.com', user: null },
        ],
      },
      gitlab: {
        installed: true,
        version: '1.48.0',
        accounts: [{ host: 'gitlab.com', user: 'alice' }],
      },
    });
  });

  test('only git (real output before gh/glab were added)', () => {
    expect(parseGitStatus('git=2.39.5\n__GIT_OK__\n')).toEqual({
      git: '2.39.5',
      github: { installed: false, version: '', accounts: [] },
      gitlab: { installed: false, version: '', accounts: [] },
    });
  });

  test('nothing installed', () => {
    expect(parseGitStatus('__GIT_OK__').git).toBe('');
  });

  test('throws without the marker', () => {
    expect(() => parseGitStatus('')).toThrow(NO_ANSWER);
    expect(() => parseGitStatus('git=2.39.5\n')).toThrow(NO_ANSWER);
  });

  test('CRLF line endings', () => {
    const s = parseGitStatus(STATUS.replace(/\n/g, '\r\n'));
    expect(s.git).toBe('2.39.5');
    expect(s.github.accounts).toEqual([
      { host: 'github.com', user: 'octocat' },
      { host: 'ghe.example.com', user: null },
    ]);
    expect(s.gitlab.version).toBe('1.48.0');
  });
});

// ---------- parseLocalRepos ----------

// Real LOCAL_REPOS_COMMAND output in debian:12 (git 2.39.5): /opt/app (1 ahead, 2 behind
// a local bare origin, compose.yaml, last subject with a TAB), "/srv/my site" (space in
// path, https remote with credentials that the command strips, no upstream, Cyrillic
// subject), /home/dev/proj (detached HEAD), /root/empty (no commits). A .git inside
// node_modules was pruned.
const REPOS = fixture('local-repos.txt');

describe('parseLocalRepos', () => {
  test('real output', () => {
    const r = parseLocalRepos(REPOS)!;
    expect(r.map((x) => x.path)).toEqual([
      '/home/dev/proj',
      '/opt/app',
      '/root/empty',
      '/srv/my site',
    ]);
    expect(r[0]).toEqual({
      path: '/home/dev/proj',
      branch: 'HEAD',
      remote: '',
      dirty: 0,
      untracked: 0,
      ahead: 0,
      behind: 0,
      hasUpstream: false,
      lastCommit: 1797584771,
      subject: 'one',
      compose: false,
    });
    expect(r[1]).toMatchObject({
      branch: 'main',
      remote: '/srv/origin.git',
      dirty: 2,
      ahead: 1,
      behind: 2,
      hasUpstream: true,
      compose: true,
      lastCommit: 1797584771,
    });
    expect(r[2]).toMatchObject({
      branch: 'HEAD',
      lastCommit: 0,
      subject: '',
      dirty: 0,
    });
    expect(r[3]).toMatchObject({
      remote: 'https://gitlab.example.com/group/sub/site.git',
      dirty: 3,
      hasUpstream: false,
      subject: 'Первый коммит',
    });
  });

  // Was a bug (fixed): parseRepoLine reads only the 7th tab field, so a commit subject containing a TAB is cut ("Fix: tabs" instead of the whole subject).
  test('subject with a tab is kept whole', () => {
    expect(parseLocalRepos(REPOS)![1].subject).toBe('Fix: tabs\there and \\"quotes\\"');
  });

  test('no git on the server', () => {
    expect(parseLocalRepos('__NOGIT__\n')).toBeNull();
  });

  test('no repositories', () => {
    expect(parseLocalRepos('__REPOS_OK__\n')).toEqual([]);
  });

  test('throws without the marker', () => {
    expect(() => parseLocalRepos('')).toThrow(NO_ANSWER);
  });

  test('CRLF: paths and counts survive', () => {
    const r = parseLocalRepos(REPOS.replace(/\n/g, '\r\n'))!;
    expect(r).toHaveLength(4);
    expect(r[1]).toMatchObject({
      path: '/opt/app',
      ahead: 1,
      behind: 2,
      compose: true,
    });
  });

  // Was a bug (fixed): parseLocalRepos does not strip \r, so with CRLF the last field (the subject) ends in "\r".
  test('CRLF: subject has no trailing \\r', () => {
    expect(parseLocalRepos(REPOS.replace(/\n/g, '\r\n'))![0].subject).toBe('one');
  });
});

// ---------- parseRepoDetails ----------

describe('parseRepoDetails', () => {
  // Real repoDetailsCommand('/opt/app') output.
  const APP = fixture('details-app.txt');
  // Real repoDetailsCommand('/srv/my site'): rename, file names with spaces (quoted by git).
  const SPACE = fixture('details-space.txt');
  // Real: detached HEAD, clean tree (empty @@CHANGES section).
  const DETACHED = fixture('details-detached.txt');
  // Real: `git init` with no commits (every section empty).
  const EMPTY = fixture('details-empty.txt');

  test('real repository with changes, log, branches and a stash', () => {
    const d = parseRepoDetails(APP)!;
    expect(d.repo).toMatchObject({
      path: '/opt/app',
      branch: 'main',
      ahead: 1,
      behind: 2,
    });
    expect(d.changes).toEqual([
      { code: 'M', file: 'README.md' },
      { code: '??', file: 'new.txt' },
    ]);
    expect(d.log).toEqual([
      {
        hash: '51d151f',
        time: 1797584771,
        author: 'Анна Dev',
        subject: 'Fix: tabs\there and \\"quotes\\"',
      },
      {
        hash: 'b630791',
        time: 1734500000,
        author: 'Анна Dev',
        subject: 'Initial commit',
      },
    ]);
    expect(d.branches).toEqual([
      { name: 'feature/login', current: false, remote: false },
      { name: 'main', current: true, remote: false },
      { name: 'origin/main', current: false, remote: true },
    ]);
    expect(d.stashes).toBe(1);
  });

  test('path with a space: rename and status codes', () => {
    const d = parseRepoDetails(SPACE)!;
    expect(d.repo.path).toBe('/srv/my site');
    expect(d.changes.map((c) => c.code)).toEqual(['M', 'R', '??']);
    expect(d.changes[1].file).toBe('old.txt -> renamed.txt');
    expect(d.log[0]).toMatchObject({
      hash: 'afa3b97',
      subject: 'Первый коммит',
    });
    expect(d.stashes).toBe(0);
  });

  // Was a bug (fixed): git status --porcelain quotes names with spaces/non-ASCII ("a b.txt"); parseRepoDetails keeps the quotes in `file`.
  test('quoted porcelain names are unquoted', () => {
    const d = parseRepoDetails(SPACE)!;
    expect(d.changes[0].file).toBe('a b.txt');
    expect(d.changes[2].file).toBe('new file.txt');
  });

  test('detached HEAD: log and branches', () => {
    const d = parseRepoDetails(DETACHED)!;
    expect(d.repo.branch).toBe('HEAD');
    expect(d.log).toEqual([
      { hash: '12e1a19', time: 1797584771, author: 'Анна Dev', subject: 'one' },
    ]);
    expect(d.branches).toEqual([
      { name: '(HEAD detached at 12e1a19)', current: true, remote: false },
      { name: 'main', current: false, remote: false },
    ]);
  });

  // Was a bug (fixed): an empty section ("@@CHANGES\n@@LOG\n…") is not split off: sec() returns the next section's header and lines, so a clean tree shows changes [{code:'@@',file:'OG'},{code:'12',…}].
  test('clean tree: no changes', () => {
    expect(parseRepoDetails(DETACHED)!.changes).toEqual([]);
  });

  // Was a bug (fixed): same empty-section bleed; a repo without commits gets changes [{code:'@@',file:'OG'}] and log [{hash:'@@BRANCHES',…}].
  test('repository without commits: everything empty', () => {
    const d = parseRepoDetails(EMPTY)!;
    expect(d.changes).toEqual([]);
    expect(d.log).toEqual([]);
    expect(d.branches).toEqual([]);
  });

  test('repository without commits: info line still reads', () => {
    const d = parseRepoDetails(EMPTY)!;
    expect(d.repo).toMatchObject({
      path: '/root/empty',
      branch: 'HEAD',
      lastCommit: 0,
    });
    expect(d.stashes).toBe(0);
  });

  test('not a repository (real output)', () => {
    expect(parseRepoDetails('__NOREPO__\n')).toBeNull();
  });

  test('throws without the marker, or without an info line', () => {
    expect(() => parseRepoDetails('')).toThrow(NO_ANSWER);
    expect(() => parseRepoDetails('@@INFO\n@@CHANGES\n__REPO_OK__\n')).toThrow(
      /Не удалось прочитать|Could not read/,
    );
  });

  // Was a bug (fixed): parseRepoDetails splits on "@@INFO\n" etc.; with CRLF no section is found and it throws "Could not read the repository".
  test('CRLF line endings', () => {
    const d = parseRepoDetails(APP.replace(/\n/g, '\r\n'))!;
    expect(d.repo.path).toBe('/opt/app');
    expect(d.log).toHaveLength(2);
  });
});

// ---------- parseRemoteRepos ----------

describe('parseRemoteRepos', () => {
  // Hand-written in the format of `gh repo list --json nameWithOwner,description,isPrivate,updatedAt,url`.
  const GH = `[{"description":"","isPrivate":true,"nameWithOwner":"octocat/app","updatedAt":"2026-12-17T10:00:00Z","url":"https://github.com/octocat/app"},{"description":"Docs [WIP] — документация","isPrivate":false,"nameWithOwner":"octocat/docs","updatedAt":"2026-01-02T03:04:05Z","url":"https://github.com/octocat/docs"}]
`;
  // Hand-written in the format of GitLab GET /projects?simple=true (glab api).
  const GL = `[{"id":5551234,"description":null,"name":"site","name_with_namespace":"group / sub / site","path":"site","path_with_namespace":"group/sub/site","created_at":"2025-01-01T00:00:00.000Z","default_branch":"main","web_url":"https://gitlab.com/group/sub/site","last_activity_at":"2026-12-17T10:00:00.123Z","visibility":"private"},{"id":2,"description":"public one","path_with_namespace":"alice/pub","web_url":"https://gitlab.com/alice/pub","last_activity_at":"2026-12-01T00:00:00Z","visibility":"public"},{"id":3,"description":"","path_with_namespace":"corp/int","web_url":"https://gitlab.com/corp/int","last_activity_at":"bad","visibility":"internal"}]`;

  test('github', () => {
    expect(parseRemoteRepos('github', GH)).toEqual([
      {
        path: 'octocat/app',
        description: '',
        private: true,
        updated: Date.parse('2026-12-17T10:00:00Z'),
        url: 'https://github.com/octocat/app',
      },
      {
        path: 'octocat/docs',
        description: 'Docs [WIP] — документация',
        private: false,
        updated: Date.parse('2026-01-02T03:04:05Z'),
        url: 'https://github.com/octocat/docs',
      },
    ]);
  });

  test('gitlab: null description is empty, internal counts as private, bad date → 0', () => {
    const r = parseRemoteRepos('gitlab', GL);
    expect(r[0]).toEqual({
      path: 'group/sub/site',
      description: '',
      private: true,
      updated: Date.parse('2026-12-17T10:00:00.123Z'),
      url: 'https://gitlab.com/group/sub/site',
    });
    expect(r[1].private).toBe(false);
    expect(r[2]).toMatchObject({ private: true, updated: 0 });
  });

  test('empty list', () => {
    expect(parseRemoteRepos('github', '[]\n')).toEqual([]);
  });

  test('error text without JSON throws its last lines', () => {
    const notLogged = `To get started with GitHub CLI, please run:  gh auth login
Alternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.
`;
    expect(() => parseRemoteRepos('github', notLogged)).toThrow(/gh auth login|GH_TOKEN/);
    expect(() => parseRemoteRepos('github', '')).toThrow(/Не удалось|Could not/);
  });

  test('CRLF and a notice line before the JSON', () => {
    const out = `A new version of glab has been released: 1.48.0 -> 1.50.0\r\nhttps://gitlab.com/gitlab-org/cli/-/releases/v1.50.0\r\n${GL}\r\n`;
    expect(parseRemoteRepos('gitlab', out).map((r) => r.path)).toEqual([
      'group/sub/site',
      'alice/pub',
      'corp/int',
    ]);
  });
});

// ---------- parseRemote ----------

describe('parseRemote', () => {
  const hosts = { github: ['ghe.corp.example'], gitlab: ['git.example.org'] };

  test('https, ssh and ssh:// forms', () => {
    expect(parseRemote('https://github.com/octocat/app.git', hosts)).toEqual({
      forge: 'github',
      host: 'github.com',
      slug: 'octocat/app',
    });
    expect(parseRemote('https://github.com/octocat/app/', hosts)?.slug).toBe('octocat/app');
    expect(parseRemote('git@github.com:octocat/app.git', hosts)?.slug).toBe('octocat/app');
    expect(parseRemote('ssh://git@git.example.org:2222/group/sub/repo.git', hosts)).toEqual({
      forge: 'gitlab',
      host: 'git.example.org',
      slug: 'group/sub/repo',
    });
    expect(parseRemote('https://GHE.corp.example/team/svc', hosts)).toEqual({
      forge: 'github',
      host: 'ghe.corp.example',
      slug: 'team/svc',
    });
  });

  test('self-hosted GitLab by name, unknown host, local path', () => {
    expect(parseRemote('https://gitlab.example.com/group/sub/site.git', hosts)?.forge).toBe(
      'gitlab',
    );
    expect(parseRemote('https://bitbucket.org/a/b.git', hosts)).toBeNull();
    expect(parseRemote('/srv/origin.git', hosts)).toBeNull();
    expect(parseRemote('', hosts)).toBeNull();
  });
});

// ---------- parseForgeInfo ----------

describe('parseForgeInfo', () => {
  // Hand-written in the formats of `gh run list --json …` / `gh pr list --json …`,
  // laid out exactly as forgeInfoCommand prints them.
  const GH = fixture('gh-runs-prs.txt');
  // Hand-written in the formats of GitLab GET /projects/:id/pipelines and /merge_requests.
  const GL = fixture('glab-runs-prs.txt');

  test('github runs and pull requests', () => {
    const { runs, prs } = parseForgeInfo('github', GH);
    expect(Array.isArray(runs)).toBe(true);
    if (typeof runs === 'string') return;
    expect(runs.map((r) => [r.id, r.status, r.label])).toEqual([
      ['12131415161', 'ok', 'success'],
      ['12131415100', 'fail', 'failure'],
      ['12131415200', 'running', 'in_progress'],
      ['12131415050', 'other', 'cancelled'],
    ]);
    expect(runs[1]).toMatchObject({
      title: 'Bump deps',
      branch: 'dependabot/npm_and_yarn/lodash-4.17.21',
      time: Date.parse('2026-12-16T09:30:00Z'),
    });
    expect(prs).toEqual([
      {
        id: 42,
        title: 'Add dark mode',
        author: 'octocat',
        branch: 'feature/x',
        url: 'https://github.com/octocat/app/pull/42',
        draft: true,
      },
      {
        id: 41,
        title: 'Bump lodash from 4.17.20 to 4.17.21',
        author: 'app/dependabot',
        branch: 'dependabot/npm_and_yarn/lodash-4.17.21',
        url: 'https://github.com/octocat/app/pull/41',
        draft: false,
      },
    ]);
  });

  test('gitlab pipelines and merge requests', () => {
    const { runs, prs } = parseForgeInfo('gitlab', GL);
    if (typeof runs === 'string' || typeof prs === 'string') throw new Error('expected lists');
    expect(runs.map((r) => [r.id, r.title, r.status, r.branch])).toEqual([
      ['1456789012', '#1456789012 push', 'ok', 'main'],
      ['1456789013', '#1456789013 merge_request_event', 'fail', 'feature/y'],
      ['1456789014', '#1456789014 schedule', 'running', 'main'],
      ['1456789015', '#1456789015 web', 'other', 'main'],
    ]);
    expect(runs[0].time).toBe(Date.parse('2026-12-17T10:00:00.123Z'));
    expect(prs).toEqual([
      {
        id: 17,
        title: 'Draft: New checkout',
        author: 'alice',
        branch: 'feature/checkout',
        url: 'https://gitlab.com/group/sub/site/-/merge_requests/17',
        draft: true,
      },
    ]);
  });

  test('empty lists', () => {
    expect(parseForgeInfo('github', '@@RUNS\n[]\n\n@@PRS\n[]\n\n__FORGE_OK__\n')).toEqual({
      runs: [],
      prs: [],
    });
  });

  test('errors in a section come back as text', () => {
    const out = `@@RUNS
HTTP 404: Not Found (https://api.github.com/repos/octocat/gone/actions/runs?per_page=15)

@@PRS
GraphQL: Could not resolve to a Repository with the name 'octocat/gone'. (repository)

__FORGE_OK__
`;
    const r = parseForgeInfo('github', out);
    expect(r.runs).toMatch(/HTTP 404/);
    expect(r.prs).toMatch(/не может соединиться/);
  });

  test('timeout: empty section text', () => {
    const r = parseForgeInfo('gitlab', '@@RUNS\n\n@@PRS\n\n__FORGE_OK__\n');
    expect(typeof r.runs).toBe('string');
    expect(typeof r.prs).toBe('string');
  });

  test('throws without the marker', () => {
    expect(() => parseForgeInfo('github', '')).toThrow(NO_ANSWER);
  });

  // Was a bug (fixed): parseForgeInfo splits on "@@RUNS\n"; with CRLF both sections come back as the "No data" string.
  test('CRLF line endings', () => {
    const { runs } = parseForgeInfo('github', GH.replace(/\n/g, '\r\n'));
    expect(Array.isArray(runs)).toBe(true);
  });
});

describe('parseRepoDetails: names as git status really prints them', () => {
  // Real `git status --porcelain` (alpine/git): with core.quotepath=on (old servers, or a
  // command without the -c option) Cyrillic comes as octal UTF-8 bytes; "%41.txt" is literal.
  const QUOTED = [
    '?? %41.txt',
    '?? "a b.txt"',
    '?? "\\321\\204\\320\\260\\320\\271\\320\\273 100%.txt"',
  ];
  const out = (changes: string[]) =>
    [
      '@@INFO',
      '/srv/app\tmain\thttps://example.com/app.git\t3\t-\t0\t1797584771 init',
      '@@CHANGES',
      ...changes,
      '@@LOG',
      '@@BRANCHES',
      '@@STASH',
      '0',
      '__REPO_OK__',
    ].join('\n');

  test('octal-quoted, space-quoted and literal % names', () => {
    expect(parseRepoDetails(out(QUOTED))!.changes.map((c) => c.file)).toEqual([
      '%41.txt',
      'a b.txt',
      'файл 100%.txt',
    ]);
  });

  test('quotepath=off output reads the same', () => {
    const plain = ['?? %41.txt', '?? "a b.txt"', '?? "файл 100%.txt"'];
    expect(parseRepoDetails(out(plain))!.changes.map((c) => c.file)).toEqual([
      '%41.txt',
      'a b.txt',
      'файл 100%.txt',
    ]);
  });

  test('a rename with a quoted side', () => {
    expect(parseRepoDetails(out(['R  old.txt -> "new name.txt"']))!.changes).toEqual([
      { code: 'R', file: 'old.txt -> new name.txt' },
    ]);
  });

  test('empty log section stays empty', () => {
    const d = parseRepoDetails(out([]))!;
    expect(d.changes).toEqual([]);
    expect(d.log).toEqual([]);
    expect(d.stashes).toBe(0);
  });
});

describe('errors in plain words', () => {
  test('git', () => {
    expect(
      gitError(
        'error: Your local changes to the following files would be overwritten by merge:\n\ta\n\tb\n\tc\n\td\nAborting',
      ),
    ).toMatch(/^Обновление меняет файлы/);
    expect(gitError("fatal: could not read Username for 'https://github.com'")).toMatch(
      /^Нет доступа/,
    );
    expect(gitError("fatal: 'x' does not appear to be a git repository\nPlease make sure")).toBe(
      "fatal: 'x' does not appear to be a git repository",
    );
  });
  test('tokens never show', () => {
    expect(forgeError('boom ghp_abcDEF123 and glpat-x-y_z')).toBe('boom ghp_*** and glpat-***');
    expect(forgeError('error validating token: HTTP 401: Bad credentials')).toMatch(/не подошёл/);
    expect(forgeError("missing required scope 'read:org'")).toMatch(/не хватает прав: read:org/);
  });
});

test('repositories page by page; a refused token is an error, not an empty list', () => {
  const a =
    '{"nameWithOwner":"o/a","description":null,"isPrivate":true,"updatedAt":"2026-01-01T00:00:00Z","url":"u"}';
  expect(parseRemoteRepos('github', `${a}\n${a}\n__LIST_OK__`)).toHaveLength(2);
  expect(parseRemoteRepos('github', '\n__LIST_OK__')).toEqual([]);
  expect(
    parseRemoteRepos(
      'gitlab',
      '[{"path_with_namespace":"g/a"}]\n[{"path_with_namespace":"g/b"}]\n__LIST_OK__',
    ),
  ).toHaveLength(2);
  expect(() =>
    parseRemoteRepos(
      'github',
      '{"message":"Bad credentials","status":"401"}gh: Bad credentials (HTTP 401)\n__FAIL__1\n__LIST_OK__',
    ),
  ).toThrow(/не подошёл/);
});

test('actions leave the rest of the folder alone', () => {
  const kinds = ['fetch', 'pull', 'stash', 'stash-pop', 'compose-up'] as const;
  for (const kind of kinds) {
    const s = repoActionScript('/opt/app', { kind });
    expect(s).not.toMatch(/chown -R|--remove-orphans|push -u/);
  }
  expect(() => repoActionScript('/opt/app', { kind: 'switch', branch: '-x' })).toThrow();
  expect(() => repoActionScript('/opt/app', { kind: 'switch', branch: 'a$(x)' })).toThrow();
  expect(cloneTarget('/opt', 'https://github.com/o/app.git/')).toBe('/opt/app');
});
