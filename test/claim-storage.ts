import { vi } from "vitest";

export function stubClaimStorage(store = new Map<string, string>(), beforeWrite?: () => void) {
  vi.stubGlobal("localStorage", {
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem(key: string, value: string) {
      beforeWrite?.();
      store.set(key, value);
    },
    removeItem: (key: string) => store.delete(key),
  });
  return store;
}
