// EmulatorJS 4.2.3 caches its downloads in IndexedDB, where Firefox refuses a
// record past about 1 GB and the Cache Manager reads every file back to size it.
// Its rom, bios and core caches live in the origin private file system instead.

/** A record EmulatorJS stores: the bytes in `data`, plus fields it checks on a hit. */
export type EJSStoredValue = { data?: unknown; [field: string]: unknown };

/** The methods of EmulatorJS' `EJS_STORAGE` that the player calls. */
export interface EJSStorage {
  get(key: string): Promise<EJSStoredValue | undefined>;
  put(key: string, value: EJSStoredValue): Promise<void>;
  remove(key: string): Promise<void>;
  getSizes(): Promise<Record<string, number>>;
}

export type EJSStorageClass = new (
  dbName: string,
  storeName: string,
) => EJSStorage;

/** The EmulatorJS download caches kept in OPFS; saves and states stay in IndexedDB. */
export const OPFS_CACHED_DATABASES = [
  "EmulatorJS-roms",
  "EmulatorJS-bios",
  "EmulatorJS-core",
] as const;

const PROBE_FILE = "romm-opfs-probe";

// The bytes live in `<hash>.bin`, and the sidecar `<hash>.json` holds the key
// and the other fields. `data` names the type `get` hands back, or is null for
// a record without bytes, whose fields are the whole record.
interface Sidecar {
  key: string;
  data: "ArrayBuffer" | "Uint8Array" | null;
  size: number;
  fields: Record<string, unknown>;
}

let writable: Promise<boolean> | null = null;

/** Whether this browser can write to OPFS, probed once per page. */
export function isOpfsWritable(): Promise<boolean> {
  // Private windows and plain-HTTP origins can expose the API and still fail,
  // so only a real write counts.
  writable ??= (async () => {
    try {
      const root = await navigator.storage.getDirectory();
      const handle = await root.getFileHandle(PROBE_FILE, { create: true });
      const stream = await handle.createWritable();
      await stream.write(new Uint8Array(1));
      await stream.close();
      await root.removeEntry(PROBE_FILE);
      return true;
    } catch {
      return false;
    }
  })();
  return writable;
}

/** Forget the probe result, for tests that swap the OPFS implementation. */
export function resetOpfsProbe(): void {
  writable = null;
}

let clearing: Promise<void> = Promise.resolve();

/**
 * Deletes the OPFS copies of EmulatorJS download caches.
 *
 * Args:
 *   dbNames: The caches to delete, by their IndexedDB database name.
 */
export function clearOpfsCache(
  dbNames: readonly string[] = OPFS_CACHED_DATABASES,
): Promise<void> {
  // Reads and writes wait for this, so a launch never sees a half-cleared cache.
  clearing = clearing.then(async () => {
    try {
      const root = await navigator.storage.getDirectory();
      await Promise.all(
        dbNames.map((name) =>
          root.removeEntry(name, { recursive: true }).catch(ignoreNotFound),
        ),
      );
    } catch {
      // No OPFS, so nothing to clear.
    }
  });
  return clearing;
}

function ignoreNotFound(error: unknown) {
  if (!(error instanceof DOMException && error.name === "NotFoundError")) {
    throw error;
  }
}

// Keys are download file names, which may be too long or hold characters a
// file name can't, so the file is named after a hash of the key.
async function fileName(key: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function readSidecar(
  dir: FileSystemDirectoryHandle,
  name: string,
): Promise<Sidecar | undefined> {
  try {
    const file = await (await dir.getFileHandle(`${name}.json`)).getFile();
    return JSON.parse(await file.text()) as Sidecar;
  } catch {
    return undefined;
  }
}

async function writeFile(
  dir: FileSystemDirectoryHandle,
  name: string,
  contents: FileSystemWriteChunkType,
) {
  const handle = await dir.getFileHandle(name, { create: true });
  const stream = await handle.createWritable();
  try {
    await stream.write(contents);
    await stream.close();
  } catch (error) {
    await stream.abort().catch(() => {});
    throw error;
  }
}

/**
 * An `EJS_STORAGE` that keeps records as OPFS files, or hands every call to
 * `legacy` when OPFS can't be written.
 *
 * A record found only in `legacy` moves to OPFS when it is first read.
 */
export class OpfsStorage implements EJSStorage {
  readonly #dbName: string;
  readonly #storeName: string;
  readonly #legacy: EJSStorage;

  constructor(dbName: string, storeName: string, legacy: EJSStorage) {
    this.#dbName = dbName;
    this.#storeName = storeName;
    this.#legacy = legacy;
  }

  // Looked up on every call, since a cleared cache takes the folder with it.
  async #directory(): Promise<FileSystemDirectoryHandle | null> {
    await clearing;
    if (!(await isOpfsWritable())) return null;
    try {
      const root = await navigator.storage.getDirectory();
      const db = await root.getDirectoryHandle(this.#dbName, { create: true });
      return await db.getDirectoryHandle(this.#storeName, { create: true });
    } catch {
      return null;
    }
  }

  async get(key: string): Promise<EJSStoredValue | undefined> {
    const dir = await this.#directory();
    if (!dir) return this.#legacy.get(key);
    const stored = await this.#read(dir, key);
    if (stored) return stored;
    const value = await this.#legacy.get(key);
    if (value === undefined) return undefined;
    // Not awaited: 4.2.3's remove never settles when IndexedDB errors.
    if (await this.#write(dir, key, value)) void this.#legacy.remove(key);
    return value;
  }

  async put(key: string, value: EJSStoredValue): Promise<void> {
    const dir = await this.#directory();
    if (!dir) return this.#legacy.put(key, value);
    await this.#write(dir, key, value);
  }

  async remove(key: string): Promise<void> {
    const dir = await this.#directory();
    if (!dir) return this.#legacy.remove(key);
    const name = await fileName(key);
    await Promise.all(
      [`${name}.json`, `${name}.bin`].map((file) =>
        dir.removeEntry(file).catch(() => {}),
      ),
    );
    void this.#legacy.remove(key);
  }

  async getSizes(): Promise<Record<string, number>> {
    const dir = await this.#directory();
    if (!dir) return this.#legacy.getSizes();
    // Records not yet moved are listed too, so the Cache Manager can clear them.
    const sizes = await this.#legacy.getSizes();
    for await (const [entry, handle] of dir.entries()) {
      if (handle.kind !== "file" || !entry.endsWith(".json")) continue;
      const name = entry.slice(0, -".json".length);
      const sidecar = await readSidecar(dir, name);
      if (!sidecar?.data) continue;
      try {
        const bin = await (await dir.getFileHandle(`${name}.bin`)).getFile();
        sizes[sidecar.key] = bin.size;
      } catch {
        // A record whose bytes are gone is a miss.
      }
    }
    return sizes;
  }

  /**
   * The cached bytes of `key` as a file that is read only as it is used, or
   * undefined on a miss or without OPFS.
   */
  async file(key: string): Promise<File | undefined> {
    const dir = await this.#directory();
    if (!dir) return undefined;
    const name = await fileName(key);
    const sidecar = await readSidecar(dir, name);
    if (!sidecar?.data || sidecar.key !== key) return undefined;
    try {
      const file = await (await dir.getFileHandle(`${name}.bin`)).getFile();
      return file.size === sidecar.size ? file : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Streams a ROM download into the cache, stored as 4.2.3 stores one it
   * downloaded whole, and resolves to the stored file. Unlike `put`, a failed
   * write rejects, with the body's own error when reading it failed, and
   * leaves nothing behind.
   *
   * Args:
   *   size: The length the server announced, if any; a body of any other
   *     length is not kept.
   */
  async putStream(
    key: string,
    body: ReadableStream<Uint8Array>,
    size?: number,
  ): Promise<File> {
    const dir = await this.#directory();
    if (!dir) throw new DOMException("No OPFS", "InvalidStateError");
    const name = await fileName(key);
    try {
      // A page closed mid-download leaves at most an empty file behind.
      await dir.removeEntry(`${name}.json`).catch(ignoreNotFound);
      await dir.removeEntry(`${name}.bin`).catch(ignoreNotFound);
      const handle = await dir.getFileHandle(`${name}.bin`, { create: true });
      const stream = await handle.createWritable();
      const reader = body.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await stream.write(value as BufferSource);
        }
        await stream.close();
      } catch (error) {
        await stream.abort().catch(() => {});
        await reader.cancel().catch(() => {});
        throw error;
      }
      const file = await handle.getFile();
      if (size !== undefined && file.size !== size) {
        throw new Error(`Got ${file.size} of ${size} bytes of ${key}`);
      }
      const sidecar: Sidecar = {
        key,
        data: "ArrayBuffer",
        size: file.size,
        fields: { "content-length": String(file.size) },
      };
      await writeFile(dir, `${name}.json`, JSON.stringify(sidecar));
      return file;
    } catch (error) {
      await dir.removeEntry(`${name}.bin`).catch(() => {});
      throw error;
    }
  }

  async #read(
    dir: FileSystemDirectoryHandle,
    key: string,
  ): Promise<EJSStoredValue | undefined> {
    const name = await fileName(key);
    const sidecar = await readSidecar(dir, name);
    if (!sidecar || sidecar.key !== key) return undefined;
    if (!sidecar.data) return sidecar.fields;
    try {
      const file = await (await dir.getFileHandle(`${name}.bin`)).getFile();
      // A size that disagrees with the sidecar is a write cut short.
      if (file.size !== sidecar.size) return undefined;
      const buffer = await file.arrayBuffer();
      return {
        ...sidecar.fields,
        data: sidecar.data === "Uint8Array" ? new Uint8Array(buffer) : buffer,
      };
    } catch {
      return undefined;
    }
  }

  // Resolves to whether the record was written. Like 4.2.3's IndexedDB put, a
  // failed write (quota, say) is not an error: the game still runs, uncached.
  async #write(
    dir: FileSystemDirectoryHandle,
    key: string,
    value: EJSStoredValue,
  ): Promise<boolean> {
    const name = await fileName(key);
    const { data, ...fields } = value;
    // EmulatorJS downloads into plain ArrayBuffers, never shared memory.
    const bytes =
      data instanceof ArrayBuffer || ArrayBuffer.isView(data)
        ? (data as BufferSource)
        : null;
    const sidecar: Sidecar = bytes
      ? {
          key,
          data: bytes instanceof ArrayBuffer ? "ArrayBuffer" : "Uint8Array",
          size: bytes.byteLength,
          fields,
        }
      : { key, data: null, size: 0, fields: value };
    try {
      // The sidecar goes last, so a record without one was never finished.
      await dir.removeEntry(`${name}.json`).catch(ignoreNotFound);
      if (bytes) await writeFile(dir, `${name}.bin`, bytes);
      await writeFile(dir, `${name}.json`, JSON.stringify(sidecar));
      return true;
    } catch (error) {
      console.warn(`Could not cache ${key} in OPFS`, error);
      await dir.removeEntry(`${name}.bin`).catch(() => {});
      return false;
    }
  }
}

const routed = new WeakSet<object>();

/** Wraps EmulatorJS' storage class so its download caches are built on OPFS. */
export function routeDownloadCachesToOpfs(
  Legacy: EJSStorageClass,
): EJSStorageClass {
  if (routed.has(Legacy)) return Legacy;
  const Routed = new Proxy(Legacy, {
    construct(target, args: [string, string], newTarget) {
      const legacy = Reflect.construct(target, args, newTarget) as EJSStorage;
      const [dbName, storeName] = args;
      return (OPFS_CACHED_DATABASES as readonly string[]).includes(dbName)
        ? new OpfsStorage(dbName, storeName, legacy)
        : legacy;
    },
  });
  routed.add(Routed);
  return Routed;
}

// 4.2.3 assigns window.EJS_STORAGE as its script loads and constructs every
// store from it in the EmulatorJS constructor, so the assignment is trapped.
// Nightly imports its storage as a module and never reads the global.
/** Moves EmulatorJS 4.2.3's download caches to OPFS for the next launch. */
export function installOpfsStorageTrap(): void {
  let storage: EJSStorageClass | undefined;
  const assign = (value: EJSStorageClass | undefined) => {
    storage =
      typeof value === "function" ? routeDownloadCachesToOpfs(value) : value;
  };
  assign(window.EJS_STORAGE);
  Object.defineProperty(window, "EJS_STORAGE", {
    configurable: true,
    get: () => storage,
    set: assign,
  });
  // Started now, so the probe is done before the first download is looked up.
  void isOpfsWritable();
}
