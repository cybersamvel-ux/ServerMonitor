// The app keeps its data in expo-sqlite's key-value store; tests get an in-memory one.
jest.mock('expo-sqlite/kv-store', () => {
  const data = new Map<string, string>();
  const store = {
    getItem: async (k: string) => data.get(k) ?? null,
    getItemSync: (k: string) => data.get(k) ?? null,
    setItem: async (k: string, v: string) => void data.set(k, v),
    setItemSync: (k: string, v: string) => void data.set(k, v),
    removeItem: async (k: string) => void data.delete(k),
    removeItemSync: (k: string) => void data.delete(k),
    getAllKeys: async () => [...data.keys()],
    getAllKeysSync: () => [...data.keys()],
    clear: async () => data.clear(),
  };
  return { __esModule: true, default: store, Storage: store };
});
