jest.mock('@/components/button', () => ({ Button: () => null }));
jest.mock('@/components/grouped-list', () => ({ ListRow: () => null, ListSection: () => null }));
jest.mock('@/components/themed-text', () => ({ ThemedText: () => null }));
jest.mock('@/components/ui', () => ({ Field: () => null, Input: () => null }));
jest.mock('@/hooks/use-theme', () => ({ useTheme: () => ({}) }));

import { bulkValues } from '@/components/panel-bulk';

const fields = [
  { key: 'domain', label: 'Домен' },
  { key: 'owner', label: 'Владелец' },
  { key: 'php', label: 'PHP', initial: '8.2', optional: true },
];

describe('bulkValues', () => {
  it('takes the first word per line and the rest from the shared fields', () => {
    const rows = bulkValues(fields, 'a.com\n\n# note\nb.com admin 8.3\n', { owner: 'web' });
    expect(rows).toHaveLength(2);
    expect(rows[0].values).toEqual({ domain: 'a.com', owner: 'web', php: '8.2' });
    expect(rows[1].values).toEqual({ domain: 'b.com', owner: 'admin', php: '8.3' });
    expect(rows.every((r) => !r.missing.length)).toBe(true);
  });

  it('reports required fields nobody filled', () => {
    const rows = bulkValues(fields, 'a.com', {});
    expect(rows[0].missing).toEqual(['Владелец']);
  });

  it('splits on ; , | too', () => {
    expect(bulkValues(fields, 'c.com;bob', {})[0].values.owner).toBe('bob');
  });
});

describe('bulkValues edge cases', () => {
  it('ignores words past the last field and keeps CRLF lines apart', () => {
    const rows = bulkValues(fields, 'a.com web 8.1 extra\r\nb.com web\r\n', {});
    expect(rows.map((r) => r.values.domain)).toEqual(['a.com', 'b.com']);
    expect(rows[0].values.php).toBe('8.1');
    expect(rows[1].values.php).toBe('8.2');
  });

  it('a line value wins over the shared one', () => {
    expect(bulkValues(fields, 'a.com bob', { owner: 'web' })[0].values.owner).toBe('bob');
  });

  it('nothing pasted gives no rows', () => {
    expect(bulkValues(fields, '  \n# only a comment\n', { owner: 'web' })).toEqual([]);
  });
});
