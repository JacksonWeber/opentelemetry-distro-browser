// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { diag } from "@opentelemetry/api";

const DATABASE_PREFIX = "opentelemetry-offline|";
const STORE = "batches";
const STORAGE_TIMEOUT_MS = 5_000;

/** Internal equivalents of the Application Insights offline storage provider values. */
export const StorageProviders = { LocalStorage: 1, SessionStorage: 2, IndexedDb: 3 } as const;
type StorageProvider = (typeof StorageProviders)[keyof typeof StorageProviders];

/** Storage-only subset of the Application Insights offline-channel configuration. */
export interface OfflineStoreOptions {
  /** SDK consent gate. No storage is accessed unless explicitly true. */
  readonly enabled?: boolean;
  /** Web Storage JSON length limit. Zero or omitted uses 5000000; not an IndexedDB limit. */
  readonly maxStorageSizeInBytes?: number;
  /** Storage lifetime in milliseconds, used by clean(). Zero or omitted uses seven days. */
  readonly inStorageMaxTime?: number;
  /** Defaults to false. Cleans expired batches when a provider is first opened. */
  readonly autoClean?: boolean;
  /** First available provider wins; defaults to LocalStorage, then IndexedDb. First two only. */
  readonly providers?: readonly StorageProvider[];
  /** Optional prefix within the SDK-owned namespace; never reads AIJS storage. */
  readonly storageKeyPrefix?: string;
  /** Maximum batches removed per Web Storage cleanup/eviction pass or IndexedDB eviction. */
  readonly EventsToDropPerTime?: number;
  /** Only batches with at most this many critical events may be evicted. Zero or omitted uses two. */
  readonly maxCriticalEvtsDropCnt?: number;
}

export interface OfflineBatch {
  readonly id: string;
  readonly createdAt: number;
  readonly body: string;
  /** Number of critical events in this batch, not an event's persistence-level enum. */
  readonly criticalCnt: number;
}

interface StoredBatch extends OfflineBatch {
  readonly version: 1;
}

interface IndexedDbBatch extends StoredBatch {
  readonly sequence: number;
}

interface StoragePolicy {
  readonly maxStorageSizeInBytes: number;
  readonly inStorageMaxTime: number;
  readonly EventsToDropPerTime: number;
  readonly maxCriticalEvtsDropCnt: number;
}

interface BatchStore {
  add(batch: StoredBatch): boolean | Promise<boolean>;
  read(): StoredBatch[] | Promise<StoredBatch[]>;
  remove(id: string): boolean | Promise<boolean>;
  clear(): boolean | Promise<boolean>;
  clean(): boolean | Promise<boolean>;
}

/**
 * Internal storage for serialized batches; callers own delivery and replay coordination.
 * Follows AIJS v3.4.5 provider defaults, pressure eviction and explicit expiry cleanup.
 * LocalStorage is also used for synchronous unload storage when the primary is IndexedDB.
 * Web Storage writes are not coordinated across documents. Apart from the unload store,
 * operations use the selected primary; data from a previous fallback may need recovery.
 * The application/destination namespace and schema are SDK-owned, not shared with AIJS.
 * No exporter, listener, replay timer or runtime consent controller is installed here.
 */
export class OfflineStore {
  readonly #name: string;
  readonly #enabled: boolean;
  readonly #providers: readonly StorageProvider[];
  readonly #autoClean: boolean;
  readonly #policy: StoragePolicy;
  readonly #autoCleanedWebStorage = new WeakSet<Storage>();
  #primary: BatchStore | undefined;
  #unload: WebStorageBatchStore | undefined;
  #ready: Promise<BatchStore | undefined> | undefined;
  #warned = false;

  public constructor(namespace: string, options: OfflineStoreOptions = {}) {
    this.#name = `${DATABASE_PREFIX}${JSON.stringify([options.storageKeyPrefix ?? "", namespace])}`;
    this.#enabled = options.enabled === true;
    this.#providers = [
      ...(options.providers ?? [StorageProviders.LocalStorage, StorageProviders.IndexedDb]),
    ].slice(0, 2);
    this.#autoClean = options.autoClean === true;
    this.#policy = {
      maxStorageSizeInBytes: options.maxStorageSizeInBytes || 5_000_000,
      inStorageMaxTime: options.inStorageMaxTime || 604_800_000,
      EventsToDropPerTime: options.EventsToDropPerTime ?? 10,
      maxCriticalEvtsDropCnt: options.maxCriticalEvtsDropCnt || 2,
    };
    for (const [name, value] of Object.entries(this.#policy)) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new RangeError(`${name} must be a nonnegative safe integer.`);
      }
    }
  }

  /** Stores an export-ready body. Undefined means disabled or storage failed. */
  public async add(body: string, criticalCnt = 0): Promise<string | undefined> {
    const batch = this.#batch(body, criticalCnt);
    if (!batch) return undefined;
    const store = await this.#getPrimary();
    return store && (await this.#attempt(() => store.add(batch))) ? batch.id : undefined;
  }

  /** Writes synchronously; IndexedDB-only configurations still use LocalStorage for unload. */
  public addForUnload(body: string, criticalCnt = 0): string | undefined {
    const batch = this.#batch(body, criticalCnt);
    if (!batch) return undefined;
    try {
      const store = this.#getSynchronousStore();
      if (store?.add(batch)) return batch.id;
    } catch {
      // Unload must not throw, including when browser storage is blocked.
    }
    this.#warn();
    return undefined;
  }

  /** Non-destructive read, with unload batches first. Expiration requires clean/autoClean. */
  public read(): Promise<OfflineBatch[]> {
    return this.#acrossStores((store) => store.read()).then((results) =>
      results.flatMap((batches) =>
        (batches ?? []).map(({ id, createdAt, body, criticalCnt }) => ({
          id,
          createdAt,
          body,
          criticalCnt,
        })),
      ),
    );
  }

  /** The caller decides when a batch can be removed; this does not acknowledge network delivery. */
  public remove(id: string): Promise<boolean> {
    if (typeof id !== "string" || !id) return Promise.resolve(false);
    return this.#acrossStores((store) => store.remove(id)).then((results) =>
      results.includes(true),
    );
  }

  public clear(): Promise<boolean> {
    return this.#maintain((store) => store.clear());
  }

  /** Explicit expiry cleanup. Web Storage removes at most EventsToDropPerTime batches. */
  public clean(): Promise<boolean> {
    return this.#maintain((store) => store.clean());
  }

  async #maintain(operation: (store: BatchStore) => boolean | Promise<boolean>): Promise<boolean> {
    if (!this.#enabled || !this.#providers.length) return false;
    const primary = await this.#getPrimary();
    const results = await this.#runAcrossStores(primary, operation);
    return primary !== undefined && results.every((result) => result === true);
  }

  async #acrossStores<T>(
    operation: (store: BatchStore) => T | Promise<T>,
  ): Promise<(T | undefined)[]> {
    if (!this.#enabled || !this.#providers.length) return [];
    const primary = await this.#getPrimary();
    return this.#runAcrossStores(primary, operation);
  }

  #runAcrossStores<T>(
    primary: BatchStore | undefined,
    operation: (store: BatchStore) => T | Promise<T>,
  ): Promise<(T | undefined)[]> {
    // A SessionStorage fallback must not hide a prior synchronous LocalStorage write.
    const needsUnload =
      !(primary instanceof WebStorageBatchStore && primary.area === "localStorage") &&
      (primary instanceof IndexedDbBatchStore ||
        this.#providers.some((provider) => provider !== StorageProviders.SessionStorage));
    const results: Promise<T | undefined>[] = [];
    if (needsUnload) {
      try {
        const unload = this.#getUnload();
        if (unload) results.push(this.#attempt(() => operation(unload)));
      } catch {
        this.#warn();
        results.push(Promise.resolve(undefined));
      }
    }
    if (primary) results.push(this.#attempt(() => operation(primary)));
    return Promise.all(results);
  }

  #batch(body: string, criticalCnt: number): StoredBatch | undefined {
    if (!this.#enabled || !this.#providers.length || !body) return undefined;
    if (!Number.isSafeInteger(criticalCnt) || criticalCnt < 0) {
      throw new RangeError("criticalCnt must be a nonnegative safe integer.");
    }
    const createdAt = Date.now();
    try {
      const random = globalThis.crypto.getRandomValues(new Uint32Array(4));
      return { version: 1, id: `${createdAt}.${random.join("-")}`, createdAt, body, criticalCnt };
    } catch {
      this.#warn();
      return undefined;
    }
  }

  async #getPrimary(): Promise<BatchStore | undefined> {
    const ready = (this.#ready ??= this.#attempt(() => this.#initialize()));
    const primary = await ready;
    if (!primary) {
      if (this.#ready === ready) this.#ready = undefined;
      this.#warn();
    }
    return primary;
  }

  async #attempt<T>(operation: () => T | Promise<T>): Promise<T | undefined> {
    try {
      return await operation();
    } catch {
      // Storage failures and diagnostic hooks must not become application failures.
      this.#warn();
      return undefined;
    }
  }

  async #initialize(): Promise<BatchStore | undefined> {
    for (const provider of this.#providers) {
      try {
        if (provider === StorageProviders.IndexedDb) {
          const store = new IndexedDbBatchStore(this.#name, this.#policy);
          await store.read();
          this.#primary = store;
        } else {
          this.#primary = this.#web(provider);
        }
        if (this.#primary) break;
      } catch {
        // Try the next configured provider, rather than silently changing the provider order.
      }
    }
    if (!this.#primary) return undefined;
    if (this.#autoClean) {
      // Web Storage is cleaned when opened, including when opened first for unload.
      await this.#runAcrossStores(this.#primary, (store) =>
        store instanceof IndexedDbBatchStore ? store.clean() : true,
      );
    }
    return this.#primary;
  }

  #web(provider: StorageProvider): WebStorageBatchStore | undefined {
    const area =
      provider === StorageProviders.LocalStorage
        ? "localStorage"
        : provider === StorageProviders.SessionStorage
          ? "sessionStorage"
          : undefined;
    if (!area) return undefined;
    const storage = globalThis[area];
    if (!storage) return undefined;
    const probe = `${this.#name}|probe`;
    try {
      storage.setItem(probe, "1");
      storage.removeItem(probe);
    } catch (error) {
      // A full store is still usable: an add can evict this namespace's eligible batches.
      if (!isQuotaError(error) || !storage.getItem(this.#name)) throw error;
    }
    const store = new WebStorageBatchStore(storage, this.#name, this.#policy, area);
    if (this.#autoClean && !this.#autoCleanedWebStorage.has(storage)) {
      this.#autoCleanedWebStorage.add(storage);
      try {
        store.clean();
      } catch {
        // Cleanup is best effort; the provider may still accept writes.
        this.#warn();
      }
    }
    return store;
  }

  #getUnload(): WebStorageBatchStore | undefined {
    return (this.#unload ??= this.#web(StorageProviders.LocalStorage));
  }

  #getSynchronousStore(): WebStorageBatchStore | undefined {
    if (this.#primary instanceof WebStorageBatchStore) return this.#primary;
    if (this.#primary) return this.#getUnload();
    for (const provider of this.#providers) {
      if (provider === StorageProviders.IndexedDb) return this.#getUnload();
      try {
        const store = this.#web(provider);
        if (store) return store;
      } catch {
        // Try the next configured synchronous provider.
      }
    }
    return undefined;
  }

  #warn(): void {
    if (this.#warned) return;
    this.#warned = true;
    try {
      diag.warn("Offline telemetry storage unavailable; continuing without persistence.");
    } catch {
      // Diagnostics must not turn a storage failure into an application failure.
    }
  }
}

class WebStorageBatchStore implements BatchStore {
  public constructor(
    readonly storage: Storage,
    readonly name: string,
    readonly policy: StoragePolicy,
    readonly area: "localStorage" | "sessionStorage",
  ) {}

  public read(): StoredBatch[] {
    const text = this.storage.getItem(this.name);
    if (!text) return [];
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      this.storage.removeItem(this.name);
      return [];
    }
    if (
      !value ||
      typeof value !== "object" ||
      !("evts" in value) ||
      !value.evts ||
      typeof value.evts !== "object"
    ) {
      this.storage.removeItem(this.name);
      return [];
    }
    return Object.values(value.evts)
      .filter(isStoredBatch)
      .sort((left, right) => left.createdAt - right.createdAt);
  }

  public add(batch: StoredBatch): boolean {
    const singleBatchValue = JSON.stringify({
      lastAccessTime: Date.now(),
      evts: { [batch.id]: batch },
    });
    if (singleBatchValue.length > this.policy.maxStorageSizeInBytes) return false;
    let batches = this.read();
    for (;;) {
      try {
        if (this.#write([...batches, batch], this.policy.maxStorageSizeInBytes)) return true;
      } catch (error) {
        if (!isQuotaError(error)) throw error;
      }
      const candidates = evictionCandidates(batches, this.policy, true);
      if (!candidates.length) return false;
      const ids = new Set(candidates.map((item) => item.id));
      batches = batches.filter((item) => !ids.has(item.id));
    }
  }

  public remove(id: string): boolean {
    const batches = this.read();
    const rest = batches.filter((batch) => batch.id !== id);
    return rest.length !== batches.length && this.#write(rest);
  }

  public clear(): boolean {
    this.storage.removeItem(this.name);
    return true;
  }

  public clean(): boolean {
    let removed = 0;
    const now = Date.now();
    const rest = this.read().filter((batch) => {
      if (
        removed < this.policy.EventsToDropPerTime &&
        now - batch.createdAt >= this.policy.inStorageMaxTime
      ) {
        removed++;
        return false;
      }
      return true;
    });
    return removed === 0 || this.#write(rest);
  }

  #write(batches: readonly StoredBatch[], limit = Infinity): boolean {
    if (!batches.length) return this.clear();
    const value = JSON.stringify({
      lastAccessTime: Date.now(),
      evts: Object.fromEntries(batches.map((batch) => [batch.id, batch])),
    });
    // AIJS uses serialized string length here, including metadata, not UTF-8 payload bytes.
    if (value.length > limit) return false;
    this.storage.setItem(this.name, value);
    return true;
  }
}

class IndexedDbBatchStore implements BatchStore {
  public constructor(
    readonly name: string,
    readonly policy: StoragePolicy,
  ) {}

  public async add(batch: StoredBatch): Promise<boolean> {
    const insert = () =>
      this.#run(false, "readwrite", (store, result) => {
        store.add(batch);
        result(true);
      });
    try {
      return await insert();
    } catch (error) {
      // Capacity is browser-managed for IndexedDB. Do not evict for cancellation/security errors.
      if (!isQuotaError(error)) throw error;
      return this.#run(false, "readwrite", (store, result) => {
        const request = store.getAll();
        request.onsuccess = () => {
          const candidates = evictionCandidates(
            (request.result as unknown[]).filter(isIndexedDbBatch),
            this.policy,
            false,
          );
          if (!candidates.length) return;
          // Keep the evictions only if the replacement commits in the same transaction.
          for (const item of candidates) store.delete(item.sequence);
          store.add(batch);
          result(true);
        };
      });
    }
  }

  public read(): Promise<StoredBatch[]> {
    return this.#run<StoredBatch[]>([], "readonly", (store, result) => {
      const request = store.getAll();
      request.onsuccess = () =>
        result(
          (request.result as unknown[])
            .filter(isIndexedDbBatch)
            .sort((left, right) => left.createdAt - right.createdAt),
        );
    });
  }

  public remove(id: string): Promise<boolean> {
    return this.#run(false, "readwrite", (store, result) => {
      const request = store.index("id").getKey(id);
      request.onsuccess = () => {
        if (request.result !== undefined) store.delete(request.result);
        result(request.result !== undefined);
      };
    });
  }

  public clear(): Promise<boolean> {
    return this.#run(false, "readwrite", (store, result) => {
      store.clear();
      result(true);
    });
  }

  public clean(): Promise<boolean> {
    return this.#run(false, "readwrite", (store, result) => {
      const now = Date.now();
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) {
          result(true);
          return;
        }
        const batch: unknown = cursor.value;
        if (!isIndexedDbBatch(batch) || now - batch.createdAt >= this.policy.inStorageMaxTime)
          cursor.delete();
        cursor.continue();
      };
    });
  }

  #run<T>(
    fallback: T,
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore, result: (value: T) => void) => void,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      let database: IDBDatabase | undefined;
      let transaction: IDBTransaction | undefined;
      let finished = false;
      let result = fallback;
      const finish = (success: boolean, error?: unknown): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (!success) {
          try {
            transaction?.abort();
          } catch {
            /* Already aborted or committed. */
          }
        }
        database?.close();
        if (success) resolve(result);
        else
          reject(error instanceof Error ? error : new Error("Offline storage transaction failed."));
      };
      const timer = setTimeout(() => finish(false), STORAGE_TIMEOUT_MS);
      try {
        const request = globalThis.indexedDB.open(this.name, 1);
        request.onupgradeneeded = () => {
          if (finished) request.transaction?.abort();
          else {
            // getAll() returns primary-key order, preserving enqueue order for timestamp ties.
            const store = request.result.createObjectStore(STORE, {
              keyPath: "sequence",
              autoIncrement: true,
            });
            store.createIndex("id", "id", { unique: true });
          }
        };
        request.onblocked = () => finish(false);
        request.onerror = () => finish(false, request.error);
        request.onsuccess = () => {
          database = request.result;
          if (finished) {
            database.close();
            return;
          }
          database.onversionchange = () => database?.close();
          try {
            transaction = database.transaction(STORE, mode);
            transaction.oncomplete = () => finish(true);
            transaction.onabort = () => finish(false, transaction?.error);
            operation(transaction.objectStore(STORE), (value) => {
              result = value;
            });
          } catch (error) {
            finish(false, error);
          }
        };
      } catch (error) {
        finish(false, error);
      }
    });
  }
}

function evictionCandidates<T extends StoredBatch>(
  batches: readonly T[],
  policy: StoragePolicy,
  byPriority: boolean,
): T[] {
  const eligible = batches.filter((batch) => batch.criticalCnt <= policy.maxCriticalEvtsDropCnt);
  // AIJS Web Storage selects the lowest critical-count group; IndexedDB selects oldest eligible.
  const minimum = byPriority ? Math.min(...eligible.map((batch) => batch.criticalCnt)) : undefined;
  return eligible
    .filter((batch) => minimum === undefined || batch.criticalCnt === minimum)
    .sort((left, right) => left.createdAt - right.createdAt)
    .slice(0, policy.EventsToDropPerTime);
}

function isStoredBatch(value: unknown): value is StoredBatch {
  if (!value || typeof value !== "object") return false;
  const batch = value as Partial<StoredBatch>;
  return (
    batch.version === 1 &&
    typeof batch.id === "string" &&
    !!batch.id &&
    Number.isSafeInteger(batch.createdAt) &&
    (batch.createdAt ?? -1) >= 0 &&
    typeof batch.body === "string" &&
    !!batch.body &&
    Number.isSafeInteger(batch.criticalCnt) &&
    (batch.criticalCnt ?? -1) >= 0
  );
}

function isIndexedDbBatch(value: unknown): value is IndexedDbBatch {
  return (
    isStoredBatch(value) &&
    "sequence" in value &&
    typeof value.sequence === "number" &&
    Number.isSafeInteger(value.sequence) &&
    value.sequence > 0
  );
}

function isQuotaError(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === "QuotaExceededError" || error.name === "NS_ERROR_DOM_QUOTA_REACHED")
  );
}
