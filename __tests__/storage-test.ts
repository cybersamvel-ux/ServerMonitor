import { kvGet, kvSet } from '@/lib/kv';
import { loadItem, saveItem } from '@/lib/storage';

const set = kvSet as jest.Mock;
const get = kvGet as jest.Mock;
const locked = () => {
  throw new Error('Error code 5: database is locked');
};

test('a locked database is waited for, and later writes stay later', async () => {
  set.mockImplementationOnce(locked).mockImplementationOnce(locked);
  const first = saveItem('a', 'old');
  const second = saveItem('a', 'new');
  await Promise.all([first, second]);
  expect(await loadItem('a')).toBe('new');
});

test('another error is not repeated and does not stop the next one', async () => {
  get.mockClear();
  get.mockImplementationOnce(() => {
    throw new Error('disk I/O error');
  });
  await expect(loadItem('a')).rejects.toThrow('disk I/O');
  expect(get).toHaveBeenCalledTimes(1);
  await expect(loadItem('a')).resolves.toBe('new');
});
