import { groupNames, homeSections } from '@/lib/groups';
import type { Server } from '@/lib/servers';

const srv = (id: string, extra: Partial<Server> = {}): Server => ({
  id,
  name: id,
  host: `${id}.example`,
  port: 22,
  username: 'root',
  authType: 'key',
  createdAt: 0,
  ...extra,
});

const state = { order: ['Прод'], colors: {}, collapsed: ['g:Тест'], view: 'groups' as const };

describe('home groups', () => {
  const list = [
    srv('a', { group: 'Прод', tags: ['x'] }),
    srv('b', { group: 'Тест', tags: ['x', 'y'] }),
    srv('c'),
  ];

  it('orders groups: the user order, then groups only servers know', () => {
    expect(groupNames(list, { order: ['Прод', 'Пусто'] })).toEqual(['Прод', 'Пусто', 'Тест']);
  });

  it('splits by group with a trailing "no group" section', () => {
    const s = homeSections('groups', list, list, state)!;
    expect(s.map((x) => [x.key, x.servers.map((v) => v.id), x.collapsed])).toEqual([
      ['g:Прод', ['a'], false],
      ['g:Тест', ['b'], true],
      ['g:\u0000none', ['c'], false],
    ]);
  });

  it('splits by tag, a server in every tag it has', () => {
    const s = homeSections('tags', list, list, { ...state, view: 'tags' })!;
    expect(s.map((x) => [x.title, x.servers.map((v) => v.id)])).toEqual([
      ['x', ['a', 'b']],
      ['y', ['b']],
      ['Без меток', ['c']],
    ]);
  });

  it('falls back to the plain list when there is nothing to split by', () => {
    const plain = [srv('a'), srv('b')];
    expect(homeSections('groups', plain, plain, { ...state, order: [] })).toBeNull();
    expect(homeSections('tags', plain, plain, state)).toBeNull();
    expect(homeSections('list', list, list, state)).toBeNull();
  });

  it('skips groups with nothing visible (filtered out)', () => {
    const s = homeSections('groups', [list[0]], list, state)!;
    expect(s.map((x) => x.key)).toEqual(['g:Прод']);
  });
});
