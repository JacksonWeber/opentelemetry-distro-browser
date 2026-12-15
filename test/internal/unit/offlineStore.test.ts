// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { diag } from "@opentelemetry/api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OfflineStore,
  StorageProviders,
  type OfflineStoreOptions,
} from "../../../src/storage/offlineStore.js";
import { MemoryStorage, testSessionStorage } from "../../fixtures/sessionStorageSetup.js";

const factory = globalThis.indexedDB;
const indexedDb = { providers: [StorageProviders.IndexedDb] };
let namespace: string;
let local: MemoryStorage;
const databases = new Set<string>();
const key = (name = namespace, prefix = "") =>
  `opentelemetry-offline|${JSON.stringify([prefix, name])}`;

function createStore(options: OfflineStoreOptions = {}, name = namespace): OfflineStore {
  databases.add(key(name, options.storageKeyPrefix));
  return new OfflineStore(name, { enabled: true, ...options });
}

function openDatabase(version = 1): Promise<IDBDatabase> {
  databases.add(key());
  return new Promise((resolve, reject) => {
    const request = factory.open(key(), version);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore("batches", {
        keyPath: "sequence",
        autoIncrement: true,
      });
      store.createIndex("id", "id", { unique: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function seed(records: unknown[]): Promise<void> {
  const database = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction("batches", "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      for (const record of records) transaction.objectStore("batches").put(record);
    });
  } finally {
    database.close();
  }
}

beforeEach(() => {
  namespace = crypto.randomUUID();
  local = new MemoryStorage();
  vi.stubGlobal("localStorage", local);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(
    [...databases].map(
      (name) =>
        new Promise<void>((resolve, reject) => {
          const request = factory.deleteDatabase(name);
          request.onsuccess = () => resolve();
          request.onerror = () => reject(request.error);
          request.onblocked = () => reject(new Error("Offline test left a connection open."));
        }),
    ),
  );
  databases.clear();
});

describe("offline batch storage", () => {
  it("does not access any provider without explicit consent", async () => {
    const open = vi.spyOn(factory, "open");
    const get = vi.spyOn(local, "getItem");
    const set = vi.spyOn(local, "setItem");
    for (const options of [{}, { enabled: false }]) {
      const store = new OfflineStore(namespace, options);
      expect(await store.add("private telemetry")).toBeUndefined();
      expect(store.addForUnload("private telemetry")).toBeUndefined();
      expect(await store.read()).toEqual([]);
      expect(await store.remove("id")).toBe(false);
      expect(await store.clean()).toBe(false);
      expect(await store.clear()).toBe(false);
    }
    expect(open).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it.each([
    StorageProviders.LocalStorage,
    StorageProviders.SessionStorage,
    StorageProviders.IndexedDb,
  ])(
    "recovers unchanged batches with provider %s and keeps reads non-destructive",
    async (provider) => {
      const store = createStore({ providers: [provider] });
      const body = '[{"time":"2026-12-09","tags":{"ai.user.id":"original"}}]';
      const before = Date.now();
      const id = await store.add(body);
      expect(id).toEqual(expect.any(String));
      const recovered = createStore({ providers: [provider] });
      const batches = await recovered.read();
      expect(batches).toEqual([{ id, createdAt: expect.any(Number), body, criticalCnt: 0 }]);
      expect(batches[0].createdAt).toBeGreaterThanOrEqual(before);
      expect(await recovered.read()).toEqual(batches);
      expect(await recovered.remove(id!)).toBe(true);
      expect(await recovered.remove(id!)).toBe(false);
      expect(await store.read()).toEqual([]);
      await recovered.add("clear me");
      expect(await recovered.clear()).toBe(true);
      expect(await store.read()).toEqual([]);
    },
  );

  it("is lazy and prefers LocalStorage to IndexedDB by default", async () => {
    const open = vi.spyOn(factory, "open");
    const set = vi.spyOn(local, "setItem");
    const store = createStore();
    expect(open).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    await store.add("default provider");
    expect(local.getItem(key())).toContain("default provider");
    expect(open).not.toHaveBeenCalled();
  });

  it("falls back to IndexedDB when LocalStorage is unavailable", async () => {
    vi.stubGlobal("localStorage", undefined);
    const open = vi.spyOn(factory, "open");
    const store = createStore();
    expect(await store.add("fallback")).toEqual(expect.any(String));
    expect((await store.read()).map((batch) => batch.body)).toEqual(["fallback"]);
    expect(open).toHaveBeenCalled();
    expect(store.addForUnload("cannot store synchronously")).toBeUndefined();
  });

  it("honors configured provider order and tries the next provider after IndexedDB open failure", async () => {
    const store = createStore({
      providers: [StorageProviders.IndexedDb, StorageProviders.SessionStorage],
    });
    vi.spyOn(factory, "open").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    await store.add("session fallback");
    expect(testSessionStorage.getItem(key())).toContain("session fallback");
    expect(local.getItem(key())).toBeNull();
    expect(store.addForUnload("session unload")).toEqual(expect.any(String));
    expect(testSessionStorage.getItem(key())).toContain("session unload");
  });

  it("recovers an early LocalStorage unload write after falling back to SessionStorage", async () => {
    const options = { providers: [StorageProviders.IndexedDb, StorageProviders.SessionStorage] };
    const store = createStore(options);
    const unloadId = store.addForUnload("early unload");
    expect(unloadId).toEqual(expect.any(String));
    vi.spyOn(factory, "open").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    await store.add("session fallback");
    const recovered = createStore(options);
    expect((await recovered.read()).map((batch) => batch.body)).toEqual([
      "early unload",
      "session fallback",
    ]);
    expect(await recovered.remove(unloadId!)).toBe(true);
    expect((await store.read()).map((batch) => batch.body)).toEqual(["session fallback"]);
  });

  it("uses SessionStorage for early unload when it is the first configured provider", async () => {
    const options = { providers: [StorageProviders.SessionStorage] };
    expect(createStore(options).addForUnload("session only")).toEqual(expect.any(String));
    expect(local.getItem(key())).toBeNull();
    expect((await createStore(options).read()).map((batch) => batch.body)).toEqual([
      "session only",
    ]);
  });

  it("recovers an early LocalStorage unload write when preferred SessionStorage is blocked", async () => {
    const options = { providers: [StorageProviders.SessionStorage, StorageProviders.LocalStorage] };
    vi.stubGlobal("sessionStorage", undefined);
    const id = createStore(options).addForUnload("early unload");
    expect(id).toEqual(expect.any(String));
    expect(local.getItem(key())).toContain("early unload");
    vi.stubGlobal("sessionStorage", testSessionStorage);
    const recovered = createStore(options);
    expect((await recovered.read()).map((batch) => batch.id)).toEqual([id]);
    expect(await recovered.remove(id!)).toBe(true);
    expect(local.getItem(key())).toBeNull();
  });

  it("does not use LocalStorage for unload with only unavailable SessionStorage configured", () => {
    vi.stubGlobal("sessionStorage", undefined);
    const store = createStore({ providers: [StorageProviders.SessionStorage] });
    expect(store.addForUnload("session only")).toBeUndefined();
    expect(local.getItem(key())).toBeNull();
  });

  it("does not add an unconfigured normal provider and considers only the first two providers", async () => {
    const open = vi.spyOn(factory, "open");
    vi.stubGlobal("localStorage", undefined);
    const store = createStore({
      providers: [
        StorageProviders.LocalStorage,
        StorageProviders.LocalStorage,
        StorageProviders.IndexedDb,
      ],
    });
    expect(await store.add("not stored")).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
  });

  it("does not access browser storage with an empty provider list", async () => {
    const open = vi.spyOn(factory, "open");
    const get = vi.spyOn(local, "getItem");
    const set = vi.spyOn(local, "setItem");
    const store = createStore({ providers: [] });
    expect(await store.add("not stored")).toBeUndefined();
    expect(store.addForUnload("not stored")).toBeUndefined();
    expect(await store.read()).toEqual([]);
    expect(await store.clear()).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it("writes unload data synchronously to LocalStorage even for an IndexedDB-only primary", async () => {
    const store = createStore(indexedDb);
    await store.add("normal");
    const id = store.addForUnload("unload");
    expect(id).toEqual(expect.any(String));
    expect(local.getItem(key())).toContain("unload");
    const recovered = createStore(indexedDb);
    expect((await recovered.read()).map((batch) => batch.body)).toEqual(["unload", "normal"]);
    expect(await recovered.remove(id!)).toBe(true);
    expect((await store.read()).map((batch) => batch.body)).toEqual(["normal"]);
    store.addForUnload("another unload");
    expect(await store.clear()).toBe(true);
    expect(await recovered.read()).toEqual([]);
  });

  it("continues IndexedDB operations when reading or clearing unload storage fails", async () => {
    const store = createStore(indexedDb);
    const id = await store.add("normal");
    expect(id).toEqual(expect.any(String));
    vi.spyOn(local, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect((await store.read()).map((batch) => batch.body)).toEqual(["normal"]);
    expect(await store.remove(id!)).toBe(true);
    await store.add("clear me");
    vi.spyOn(local, "removeItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(await store.clear()).toBe(false);
    expect(await store.read()).toEqual([]);
  });

  it("reports successful IndexedDB maintenance even without unload storage", async () => {
    vi.stubGlobal("localStorage", undefined);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const store = createStore({ ...indexedDb, inStorageMaxTime: 100 });
    expect(await store.add("expired")).toEqual(expect.any(String));
    clock.mockReturnValue(now + 100);
    expect(await store.add("current")).toEqual(expect.any(String));
    expect(await store.clean()).toBe(true);
    expect((await store.read()).map((batch) => batch.body)).toEqual(["current"]);
    expect(await store.clear()).toBe(true);
    expect(await store.read()).toEqual([]);
  });

  it("clears unload data but reports failure when IndexedDB cannot open", async () => {
    const store = createStore(indexedDb);
    expect(await store.add("primary")).toEqual(expect.any(String));
    expect(store.addForUnload("unload")).toEqual(expect.any(String));
    const open = vi.spyOn(factory, "open").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const recovered = createStore(indexedDb);
    expect(await recovered.clear()).toBe(false);
    expect(local.getItem(key())).toBeNull();
    open.mockRestore();
    expect((await recovered.read()).map((batch) => batch.body)).toEqual(["primary"]);
  });

  it("clears IndexedDB but reports failure when the unload provider cannot be accessed", async () => {
    const store = createStore(indexedDb);
    expect(await store.add("primary")).toEqual(expect.any(String));
    expect(store.addForUnload("unload")).toEqual(expect.any(String));
    const write = vi.spyOn(local, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const recovered = createStore(indexedDb);
    expect(await recovered.clear()).toBe(false);
    write.mockRestore();
    expect((await recovered.read()).map((batch) => batch.body)).toEqual(["unload"]);
  });

  it("recovers unload data while the primary is unavailable and retries primary initialization", async () => {
    const store = createStore(indexedDb);
    expect(store.addForUnload("unload")).toEqual(expect.any(String));
    const open = vi.spyOn(factory, "open").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect((await store.read()).map((batch) => batch.body)).toEqual(["unload"]);
    expect(await store.add("not saved")).toBeUndefined();
    open.mockRestore();
    expect(await store.add("recovered")).toEqual(expect.any(String));
    expect((await store.read()).map((batch) => batch.body)).toEqual(["unload", "recovered"]);
  });

  it("isolates namespaces and storageKeyPrefix without reading or clearing AIJS data", async () => {
    local.setItem("AIOffline_1_example.test", "AIJS telemetry");
    const first = createStore();
    const other = createStore({}, `${namespace}|other`);
    const prefixed = createStore({ storageKeyPrefix: "custom" });
    await first.add("first");
    await other.add("other");
    await prefixed.add("prefixed");
    await first.clear();
    expect((await other.read()).map((batch) => batch.body)).toEqual(["other"]);
    expect((await prefixed.read()).map((batch) => batch.body)).toEqual(["prefixed"]);
    expect(local.getItem("AIOffline_1_example.test")).toBe("AIJS telemetry");
  });

  it("uses the AIJS 5000000 serialized-character limit including metadata, without a batch-count cap", async () => {
    const store = createStore();
    for (let index = 0; index < 101; index++) await store.add(String(index));
    expect(await store.read()).toHaveLength(101);
    await store.clear();
    await store.add("x".repeat(4_999_700));
    expect(local.getItem(key())!.length).toBeLessThanOrEqual(5_000_000);
    const original = local.getItem(key());
    expect(await store.add("x".repeat(5_000_000))).toBeUndefined();
    expect(local.getItem(key())).toBe(original);
  });

  it("matches Web Storage JSON-length accounting for Unicode and custom capacity", async () => {
    const store = createStore({ maxStorageSizeInBytes: 500 });
    expect(await store.add("😀".repeat(120))).toEqual(expect.any(String));
    expect(local.getItem(key())!.length).toBeLessThanOrEqual(500);
    expect(new TextEncoder().encode(local.getItem(key())!).byteLength).toBeGreaterThan(500);
    expect(await store.add("x".repeat(500))).toBeUndefined();
    expect(await store.read()).toHaveLength(1);
  });

  it("does not apply the Web Storage size setting to IndexedDB", async () => {
    const store = createStore({ ...indexedDb, maxStorageSizeInBytes: 1 });
    expect(await store.add("larger than the Web Storage limit")).toEqual(expect.any(String));
    expect(await store.read()).toHaveLength(1);
  });

  it("evicts the lowest critical-count group before older critical batches", async () => {
    const store = createStore();
    await store.add("older critical", 2);
    await store.add("normal", 0);
    const write = local.setItem.bind(local);
    let attempts = 0;
    vi.spyOn(local, "setItem").mockImplementation((name, value) => {
      if (name === key()) {
        attempts++;
        if (attempts === 1) throw new DOMException("full", "QuotaExceededError");
      }
      write(name, value);
    });
    expect(await store.add("new")).toEqual(expect.any(String));
    expect(attempts).toBe(2);
    expect((await store.read()).map((batch) => batch.body)).toEqual(["older critical", "new"]);
  });

  it("does not evict or retry when Web Storage fails for a non-quota reason", async () => {
    const store = createStore();
    await store.add("original");
    const write = vi.spyOn(local, "setItem").mockImplementationOnce(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    expect(await store.add("replacement")).toBeUndefined();
    expect(write).toHaveBeenCalledOnce();
    expect((await store.read()).map((batch) => batch.body)).toEqual(["original"]);
  });

  it("uses the AIJS defaults for zero capacity, retention and critical-count settings", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const store = createStore({
      maxStorageSizeInBytes: 0,
      inStorageMaxTime: 0,
      maxCriticalEvtsDropCnt: 0,
    });
    expect(await store.add("critical", 2)).toEqual(expect.any(String));
    clock.mockReturnValue(now + 1);
    expect(await store.clean()).toBe(true);
    expect(await store.read()).toHaveLength(1);
    vi.spyOn(local, "setItem").mockImplementationOnce(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(await store.add("replacement")).toEqual(expect.any(String));
    expect((await store.read()).map((batch) => batch.body)).toEqual(["replacement"]);
  });

  it("allows removal and expiry cleanup even if the remaining data exceeds a lowered limit", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const store = createStore();
    const id = await store.add("remove me");
    await store.add("expire me");
    clock.mockReturnValue(now + 100);
    await store.add("retain me");
    const reduced = createStore({ maxStorageSizeInBytes: 1, inStorageMaxTime: 100 });
    expect(await reduced.remove(id!)).toBe(true);
    expect(await reduced.clean()).toBe(true);
    expect((await reduced.read()).map((batch) => batch.body)).toEqual(["retain me"]);
  });

  it("defaults to ten evictions per pressure pass and protects batches above two critical events", async () => {
    const store = createStore();
    for (let index = 0; index < 11; index++) await store.add(`normal ${index}`);
    await store.add("protected", 3);
    const write = local.setItem.bind(local);
    let fail = true;
    vi.spyOn(local, "setItem").mockImplementation((name, value) => {
      if (name === key() && fail) {
        fail = false;
        throw new DOMException("full", "QuotaExceededError");
      }
      write(name, value);
    });
    await store.add("replacement");
    expect((await store.read()).map((batch) => batch.body)).toEqual([
      "normal 10",
      "protected",
      "replacement",
    ]);
    await store.clear();
    await store.add("protected", 3);
    fail = true;
    expect(await store.add("cannot evict")).toBeUndefined();
    expect((await store.read()).map((batch) => batch.body)).toEqual(["protected"]);
  });

  it("honors EventsToDropPerTime and maxCriticalEvtsDropCnt, including zero eviction", async () => {
    const seedStore = createStore();
    await seedStore.add("critical", 1);
    await seedStore.add("normal 1");
    await seedStore.add("normal 2");
    const store = createStore({ EventsToDropPerTime: 1, maxCriticalEvtsDropCnt: 1 });
    await store.read();
    const write = local.setItem.bind(local);
    let fail = true;
    const spy = vi.spyOn(local, "setItem").mockImplementation((name, value) => {
      if (name === key() && fail) {
        fail = false;
        throw new DOMException("full", "QuotaExceededError");
      }
      write(name, value);
    });
    await store.add("replacement");
    expect((await store.read()).map((batch) => batch.body)).toEqual([
      "critical",
      "normal 2",
      "replacement",
    ]);
    spy.mockRestore();
    const disabled = createStore({ EventsToDropPerTime: 0 });
    await disabled.read();
    fail = true;
    vi.spyOn(local, "setItem").mockImplementation((name, value) => {
      if (name === key()) throw new DOMException("full", "QuotaExceededError");
      write(name, value);
    });
    expect(await disabled.add("cannot evict")).toBeUndefined();
    expect(await disabled.read()).toHaveLength(3);
  });

  it.each([StorageProviders.LocalStorage, StorageProviders.IndexedDb])(
    "uses seven-day explicit cleanup and does not expire batches during reads/writes (provider %s)",
    async (provider) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const store = createStore({ providers: [provider] });
      await store.add("original");
      clock.mockReturnValue(now + 604_800_000 - 1);
      await store.clean();
      expect(await store.read()).toHaveLength(1);
      clock.mockReturnValue(now + 604_800_000);
      await store.add("new");
      expect((await store.read()).map((batch) => batch.body)).toEqual(["original", "new"]);
      await store.clean();
      expect((await store.read()).map((batch) => batch.body)).toEqual(["new"]);
    },
  );

  it.each([StorageProviders.LocalStorage, StorageProviders.IndexedDb])(
    "cleans on first provider use only when autoClean is enabled (provider %s)",
    async (provider) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const options = { providers: [provider], inStorageMaxTime: 100 };
      await createStore(options).add("old");
      clock.mockReturnValue(now + 100);
      expect(await createStore(options).read()).toHaveLength(1);
      const recovered = createStore({ ...options, autoClean: true });
      expect(await recovered.read()).toEqual([]);
      await recovered.add("retained until next clean");
      clock.mockReturnValue(now + 200);
      expect(await recovered.read()).toHaveLength(1);
    },
  );

  it.each([
    [StorageProviders.LocalStorage, StorageProviders.LocalStorage],
    [StorageProviders.SessionStorage, StorageProviders.SessionStorage],
    [StorageProviders.IndexedDb, StorageProviders.LocalStorage],
  ])(
    "cleans only once when an unload write opens provider %s before async initialization",
    async (provider, webProvider) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const web = webProvider === StorageProviders.LocalStorage ? local : testSessionStorage;
      const seedStore = createStore({ providers: [webProvider] });
      const older = await seedStore.add("a".repeat(250), 3);
      clock.mockReturnValue(now + 1);
      const newer = await seedStore.add("b".repeat(250), 3);
      expect(older).toEqual(expect.any(String));
      expect(newer).toEqual(expect.any(String));
      clock.mockReturnValue(now + 101);
      const options = {
        providers: [provider],
        inStorageMaxTime: 100,
        EventsToDropPerTime: 1,
        maxStorageSizeInBytes: web.getItem(key())!.length,
      };
      const body = "c".repeat(150);
      expect(createStore(options).addForUnload(body)).toBeUndefined();
      const store = createStore({ ...options, autoClean: true });
      const saved = store.addForUnload(body);
      expect(saved).toEqual(expect.any(String));
      expect((await store.read()).map((batch) => batch.id)).toEqual([newer, saved]);
      expect(store.addForUnload(body)).toEqual(expect.any(String));
      expect((await store.read()).map((batch) => batch.id)).toContain(newer);
    },
  );

  it("keeps storage usable when initialization cleanup fails", async () => {
    await createStore().add("original");
    vi.spyOn(local, "getItem").mockImplementationOnce(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const store = createStore({ autoClean: true });
    expect((await store.read()).map((batch) => batch.body)).toEqual(["original"]);
    expect(await store.add("new")).toEqual(expect.any(String));
  });

  it("limits each Web Storage clean pass while IndexedDB cleans all expired batches", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const web = createStore({ inStorageMaxTime: 100, EventsToDropPerTime: 1 });
    const db = createStore({ ...indexedDb, inStorageMaxTime: 100, EventsToDropPerTime: 1 });
    await web.add("web 1");
    await web.add("web 2");
    await db.add("db 1");
    await db.add("db 2");
    clock.mockReturnValue(now + 100);
    await web.clean();
    expect((await web.read()).map((batch) => batch.body)).toEqual(["web 2"]);
    // The primary IndexedDB cleanup and its independent LocalStorage unload cleanup both run.
    await db.clean();
    expect(await db.read()).toEqual([]);
  });

  it("does not erase data when a later instance is disabled", async () => {
    await createStore().add("retained");
    const disabled = createStore({ enabled: false, autoClean: true });
    expect(await disabled.clear()).toBe(false);
    expect(await disabled.clean()).toBe(false);
    expect(await disabled.read()).toEqual([]);
    expect((await createStore().read()).map((batch) => batch.body)).toEqual(["retained"]);
  });

  it("keeps corrupted Web Storage isolated and filters invalid IndexedDB records without implicit expiry", async () => {
    local.setItem(key(), "invalid JSON");
    expect(await createStore().read()).toEqual([]);
    const now = Date.now();
    const valid = {
      version: 1,
      id: "valid",
      createdAt: now - 604_800_000,
      body: "expired but readable",
      criticalCnt: 0,
    };
    await seed([
      valid,
      { ...valid, id: "future-version", version: 2 },
      { ...valid, id: "bad-body", body: {} },
    ]);
    const store = createStore(indexedDb);
    expect((await store.read()).map((batch) => batch.id)).toEqual(["valid"]);
    await store.clean();
    expect(await store.read()).toEqual([]);
  });

  it("keeps concurrent IndexedDB writes distinct", async () => {
    const stores = Array.from({ length: 10 }, () => createStore(indexedDb));
    const ids = await Promise.all(stores.map((store, index) => store.add(String(index))));
    expect(ids.every((id) => typeof id === "string")).toBe(true);
    expect(new Set(ids).size).toBe(10);
    expect(await createStore(indexedDb).read()).toHaveLength(10);
  });

  it("isolates unavailable storage and throwing diagnostics, warning once without payloads", async () => {
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("localStorage", undefined);
    const warn = vi.spyOn(diag, "warn").mockImplementation(() => {
      throw new Error("diagnostic failure");
    });
    const store = createStore();
    expect(await store.add("secret payload")).toBeUndefined();
    expect(await store.read()).toEqual([]);
    expect(await store.remove("id")).toBe(false);
    expect(await store.clear()).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "Offline telemetry storage unavailable; continuing without persistence.",
    );
  });

  it("supports browsers without randomUUID and fails safely when random values are unavailable", async () => {
    const store = createStore();
    const getRandomValues = crypto.getRandomValues.bind(crypto);
    vi.stubGlobal("crypto", { getRandomValues });
    expect(await store.add("normal")).toEqual(expect.any(String));
    expect(store.addForUnload("unload")).toEqual(expect.any(String));
    vi.stubGlobal("crypto", undefined);
    expect(await store.add("not stored")).toBeUndefined();
    expect(store.addForUnload("not stored")).toBeUndefined();
    expect(await store.read()).toHaveLength(2);
  });

  it("handles database version errors and rejects invalid settings before accessing storage", async () => {
    (await openDatabase(2)).close();
    expect(await createStore(indexedDb).read()).toEqual([]);
    const open = vi.spyOn(factory, "open");
    for (const name of [
      "maxStorageSizeInBytes",
      "inStorageMaxTime",
      "EventsToDropPerTime",
      "maxCriticalEvtsDropCnt",
    ]) {
      for (const value of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1])
        expect(() => createStore({ [name]: value })).toThrow(RangeError);
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("rolls back an aborted IndexedDB insertion without evicting existing data", async () => {
    const store = createStore(indexedDb);
    await store.add("original");
    const add = IDBObjectStore.prototype.add;
    vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      const request = add.apply(this, args);
      request.onsuccess = () => this.transaction.abort();
      return request;
    });
    expect(await store.add("replacement")).toBeUndefined();
    expect((await store.read()).map((batch) => batch.body)).toEqual(["original"]);
  });

  it.each([false, true])(
    "commits IndexedDB quota eviction only if the retry succeeds (%s)",
    async (succeeds) => {
      const store = createStore({ ...indexedDb, EventsToDropPerTime: 1 });
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      await store.add("protected", 3);
      clock.mockReturnValue(clock() + 1);
      const random = vi.spyOn(crypto, "getRandomValues");
      random.mockReturnValueOnce(Uint32Array.of(9));
      const olderId = await store.add("oldest eligible", 2);
      random.mockReturnValueOnce(Uint32Array.of(1));
      const newerId = await createStore(indexedDb).add("newest eligible");
      expect(olderId! > newerId!).toBe(true);
      expect((await createStore(indexedDb).read()).map((batch) => batch.body)).toEqual([
        "protected",
        "oldest eligible",
        "newest eligible",
      ]);
      random.mockRestore();
      clock.mockReturnValue(clock() + 1);
      const add = IDBObjectStore.prototype.add;
      let attempts = 0;
      vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
        this: IDBObjectStore,
        ...args
      ) {
        const request = add.apply(this, args);
        if (++attempts === 1 || !succeeds) {
          request.onsuccess = () => {
            const transaction = this.transaction;
            Object.defineProperty(transaction, "error", {
              value: new DOMException("full", "QuotaExceededError"),
            });
            transaction.abort();
          };
        }
        return request;
      });
      const id = await store.add("replacement");
      expect(attempts).toBe(2);
      expect(id).toEqual(succeeds ? expect.any(String) : undefined);
      expect((await store.read()).map((batch) => batch.body)).toEqual(
        succeeds
          ? ["protected", "newest eligible", "replacement"]
          : ["protected", "oldest eligible", "newest eligible"],
      );
    },
  );
});
