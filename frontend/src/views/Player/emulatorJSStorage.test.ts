import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearOpfsCache,
  type EJSStorage,
  type EJSStorageClass,
  type EJSStoredValue,
  installOpfsStorageTrap,
  isOpfsWritable,
  OpfsStorage,
  resetOpfsProbe,
  routeDownloadCachesToOpfs,
} from "./emulatorJSStorage";

// An in-memory origin private file system, as much of it as the storage uses.
type Entry = FakeDirectory | { kind: "file"; bytes: Uint8Array };

const fake = { readBytes: 0, failWrites: false };

function notFound() {
  return new DOMException("missing", "NotFoundError");
}

// Runs `fn` as an async OPFS call would: a throw becomes a rejection.
function settle<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error as Error);
  }
}

function toBytes(chunk: string | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (typeof chunk === "string") return new TextEncoder().encode(chunk);
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk.slice(0));
  return new Uint8Array(
    chunk.buffer,
    chunk.byteOffset,
    chunk.byteLength,
  ).slice();
}

function fakeWritable(files: Map<string, Entry>, name: string) {
  const chunks: Uint8Array[] = [];
  return {
    write: (chunk: string | ArrayBuffer | ArrayBufferView) =>
      settle(() => {
        if (fake.failWrites)
          throw new DOMException("full", "QuotaExceededError");
        chunks.push(toBytes(chunk));
      }),
    close: () =>
      settle(() => {
        const bytes = new Uint8Array(
          chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
        );
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        files.set(name, { kind: "file", bytes });
      }),
    abort: () => Promise.resolve(),
  };
}

function fakeFile(bytes: Uint8Array) {
  return {
    size: bytes.byteLength,
    text: () => Promise.resolve(new TextDecoder().decode(bytes)),
    arrayBuffer: () => {
      fake.readBytes += bytes.byteLength;
      return Promise.resolve(bytes.slice().buffer);
    },
  };
}

class FakeDirectory {
  readonly kind = "directory";
  readonly files = new Map<string, Entry>();

  getDirectoryHandle(name: string, options?: { create?: boolean }) {
    return settle(() => {
      let entry = this.files.get(name);
      if (!entry && options?.create) {
        entry = new FakeDirectory();
        this.files.set(name, entry);
      }
      if (!(entry instanceof FakeDirectory)) throw notFound();
      return entry;
    });
  }

  getFileHandle(name: string, options?: { create?: boolean }) {
    return settle(() => {
      if (!this.files.has(name)) {
        if (!options?.create) throw notFound();
        this.files.set(name, { kind: "file", bytes: new Uint8Array() });
      }
      return {
        kind: "file",
        getFile: () =>
          settle(() =>
            fakeFile((this.files.get(name) as { bytes: Uint8Array }).bytes),
          ),
        createWritable: () => settle(() => fakeWritable(this.files, name)),
      };
    });
  }

  removeEntry(name: string) {
    return settle(() => {
      if (!this.files.delete(name)) throw notFound();
    });
  }

  // `for await` takes a plain iterator too.
  *entries() {
    for (const [name, entry] of this.files) {
      yield [name, entry.kind === "file" ? { kind: "file" } : entry] as const;
    }
  }
}

// What EmulatorJS 4.2.3's IndexedDB storage keeps, without the database.
class FakeLegacyStorage implements EJSStorage {
  readonly records = new Map<string, EJSStoredValue>();
  readonly dbName: string;

  constructor(dbName = "EmulatorJS-roms") {
    this.dbName = dbName;
  }

  get = vi.fn((key: string) => Promise.resolve(this.records.get(key)));
  put = vi.fn((key: string, value: EJSStoredValue) =>
    settle(() => void this.records.set(key, value)),
  );
  remove = vi.fn((key: string) => settle(() => void this.records.delete(key)));
  getSizes = vi.fn(() =>
    Promise.resolve(
      Object.fromEntries(
        [...this.records].map(([key, value]) => [
          key,
          (value.data as ArrayBuffer).byteLength,
        ]),
      ),
    ),
  );
}

let root: FakeDirectory;

function useOpfs(getDirectory: () => Promise<unknown>) {
  vi.stubGlobal("navigator", { ...navigator, storage: { getDirectory } });
}

function storeDir() {
  const db = root.files.get("EmulatorJS-roms") as FakeDirectory;
  return db.files.get("rom") as FakeDirectory;
}

beforeEach(() => {
  resetOpfsProbe();
  fake.readBytes = 0;
  fake.failWrites = false;
  root = new FakeDirectory();
  useOpfs(() => Promise.resolve(root));
});

afterEach(() => {
  Reflect.deleteProperty(window, "EJS_STORAGE");
});

describe("isOpfsWritable", () => {
  it("probes with a real write and leaves no file behind", async () => {
    expect(await isOpfsWritable()).toBe(true);
    expect(root.files.size).toBe(0);
  });

  it("is false when the API is there but writes fail", async () => {
    fake.failWrites = true;
    expect(await isOpfsWritable()).toBe(false);
  });

  it("is false without the API", async () => {
    vi.stubGlobal("navigator", { ...navigator, storage: undefined });
    expect(await isOpfsWritable()).toBe(false);
  });
});

describe("OpfsStorage", () => {
  it("keeps a record in OPFS with its fields and data type", async () => {
    const legacy = new FakeLegacyStorage();
    const storage = new OpfsStorage("EmulatorJS-roms", "rom", legacy);
    const data = new Uint8Array([1, 2, 3]).buffer;

    await storage.put("game.zip", { "content-length": "3", type: "rom", data });
    const got = await storage.get("game.zip");

    expect(got).toEqual({ "content-length": "3", type: "rom", data });
    expect(got!.data).toBeInstanceOf(ArrayBuffer);
    expect(legacy.put).not.toHaveBeenCalled();
    expect(storeDir().files.size).toBe(2);
  });

  it("hands Uint8Array data back as a Uint8Array", async () => {
    const storage = new OpfsStorage(
      "EmulatorJS-core",
      "core",
      new FakeLegacyStorage(),
    );

    await storage.put("gba-wasm.data", {
      version: 7,
      data: new Uint8Array([9, 8]),
    });
    const got = await storage.get("gba-wasm.data");

    expect(got!.version).toBe(7);
    expect(got!.data).toBeInstanceOf(Uint8Array);
    expect([...(got!.data as Uint8Array)]).toEqual([9, 8]);
  });

  it("names files by hash, so any key is a valid file name", async () => {
    const storage = new OpfsStorage(
      "EmulatorJS-roms",
      "rom",
      new FakeLegacyStorage(),
    );
    const key = `${"Ys V 이스 ".repeat(40)}/..?.zip`;

    await storage.put(key, { data: new Uint8Array([1]) });

    expect([...storeDir().files.keys()].sort()).toEqual([
      expect.stringMatching(/^[0-9a-f]{64}\.bin$/),
      expect.stringMatching(/^[0-9a-f]{64}\.json$/),
    ]);
    expect(await storage.get(key)).toBeDefined();
  });

  it("treats bytes that disagree with the sidecar as a miss", async () => {
    const storage = new OpfsStorage(
      "EmulatorJS-roms",
      "rom",
      new FakeLegacyStorage(),
    );
    await storage.put("game.zip", { data: new Uint8Array([1, 2, 3]) });
    const bin = [...storeDir().files].find(([name]) => name.endsWith(".bin"))!;
    (bin[1] as { bytes: Uint8Array }).bytes = new Uint8Array([1]);

    expect(await storage.get("game.zip")).toBeUndefined();
  });

  it("sizes records without reading their bytes", async () => {
    const legacy = new FakeLegacyStorage();
    legacy.records.set("old.zip", { data: new ArrayBuffer(5) });
    const storage = new OpfsStorage("EmulatorJS-roms", "rom", legacy);
    await storage.put("a.zip", { data: new ArrayBuffer(4) });
    await storage.put("b.zip", { data: new Uint8Array(2) });

    expect(await storage.getSizes()).toEqual({
      "a.zip": 4,
      "b.zip": 2,
      "old.zip": 5,
    });
    expect(fake.readBytes).toBe(0);
  });

  it("removes a record from OPFS and IndexedDB", async () => {
    const legacy = new FakeLegacyStorage();
    const storage = new OpfsStorage("EmulatorJS-roms", "rom", legacy);
    await storage.put("game.zip", { data: new ArrayBuffer(4) });

    await storage.remove("game.zip");

    expect(await storage.get("game.zip")).toBeUndefined();
    expect(storeDir().files.size).toBe(0);
    expect(legacy.remove).toHaveBeenCalledWith("game.zip");
  });

  it("moves a record found only in IndexedDB to OPFS on its first read", async () => {
    const legacy = new FakeLegacyStorage();
    const data = new Uint8Array([4, 5]).buffer;
    legacy.records.set("game.zip", { "content-length": "2", data });
    const storage = new OpfsStorage("EmulatorJS-roms", "rom", legacy);

    expect(await storage.get("game.zip")).toEqual({
      "content-length": "2",
      data,
    });

    expect(legacy.records.has("game.zip")).toBe(false);
    legacy.get.mockClear();
    expect(await storage.get("game.zip")).toEqual({
      "content-length": "2",
      data,
    });
    expect(legacy.get).not.toHaveBeenCalled();
  });

  it("keeps the IndexedDB record when it can't be moved", async () => {
    const legacy = new FakeLegacyStorage();
    const data = new ArrayBuffer(2);
    legacy.records.set("game.zip", { data });
    const storage = new OpfsStorage("EmulatorJS-roms", "rom", legacy);
    await isOpfsWritable();
    fake.failWrites = true;
    vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await storage.get("game.zip")).toEqual({ data });
    expect(legacy.records.has("game.zip")).toBe(true);
  });

  it("hands every call to IndexedDB when OPFS can't be written", async () => {
    useOpfs(() => Promise.reject(new DOMException("private", "SecurityError")));
    const legacy = new FakeLegacyStorage();
    const storage = new OpfsStorage("EmulatorJS-roms", "rom", legacy);
    const value = { data: new ArrayBuffer(1) };

    await storage.put("game.zip", value);
    expect(await storage.get("game.zip")).toBe(value);
    expect(await storage.getSizes()).toEqual({ "game.zip": 1 });
    await storage.remove("game.zip");

    expect(legacy.put).toHaveBeenCalledWith("game.zip", value);
    expect(legacy.records.size).toBe(0);
  });

  it("streams a download in as 4.2.3 would store it whole", async () => {
    const storage = new OpfsStorage(
      "EmulatorJS-roms",
      "rom",
      new FakeLegacyStorage(),
    );
    const body = new Blob([new Uint8Array([1, 2]), new Uint8Array([3])]);

    const file = await storage.putStream("big.zip", body.stream(), 3);

    expect(file.size).toBe(3);
    expect((await storage.file("big.zip"))?.size).toBe(3);
    expect(fake.readBytes).toBe(0);
    const got = await storage.get("big.zip");
    expect(got!["content-length"]).toBe("3");
    expect([...new Uint8Array(got!.data as ArrayBuffer)]).toEqual([1, 2, 3]);
  });

  it("keeps nothing of a stream that ends short", async () => {
    const storage = new OpfsStorage(
      "EmulatorJS-roms",
      "rom",
      new FakeLegacyStorage(),
    );

    await expect(
      storage.putStream("big.zip", new Blob([new Uint8Array(2)]).stream(), 3),
    ).rejects.toThrow();

    expect(storeDir().files.size).toBe(0);
    expect(await storage.file("big.zip")).toBeUndefined();
  });

  it("drops the old copy and keeps nothing when the body fails", async () => {
    const storage = new OpfsStorage(
      "EmulatorJS-roms",
      "rom",
      new FakeLegacyStorage(),
    );
    await storage.putStream("big.zip", new Blob([new Uint8Array(3)]).stream());
    const failure = new TypeError("connection reset");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2));
        controller.error(failure);
      },
    });

    await expect(storage.putStream("big.zip", body, 5)).rejects.toBe(failure);

    expect(storeDir().files.size).toBe(0);
    expect(await storage.file("big.zip")).toBeUndefined();
  });

  it("finds no file for a write cut short or without OPFS", async () => {
    const storage = new OpfsStorage(
      "EmulatorJS-roms",
      "rom",
      new FakeLegacyStorage(),
    );
    await storage.put("game.zip", { data: new Uint8Array([1, 2, 3]) });
    const bin = [...storeDir().files].find(([name]) => name.endsWith(".bin"))!;
    (bin[1] as { bytes: Uint8Array }).bytes = new Uint8Array([1]);

    expect(await storage.file("game.zip")).toBeUndefined();
    resetOpfsProbe();
    useOpfs(() => Promise.reject(new DOMException("private", "SecurityError")));
    await expect(
      storage.putStream("big.zip", new Blob([]).stream()),
    ).rejects.toThrow();
  });
});

describe("clearOpfsCache", () => {
  it("deletes the named caches and leaves the rest", async () => {
    const roms = new OpfsStorage(
      "EmulatorJS-roms",
      "rom",
      new FakeLegacyStorage(),
    );
    const cores = new OpfsStorage(
      "EmulatorJS-core",
      "core",
      new FakeLegacyStorage(),
    );
    await roms.put("game.zip", { data: new ArrayBuffer(1) });
    await cores.put("gba-wasm.data", { data: new ArrayBuffer(1) });

    await clearOpfsCache(["EmulatorJS-roms"]);

    expect(await roms.get("game.zip")).toBeUndefined();
    expect(await cores.get("gba-wasm.data")).toBeDefined();
    await clearOpfsCache();
    expect(root.files.has("EmulatorJS-core")).toBe(false);
  });

  it("does nothing without OPFS", async () => {
    vi.stubGlobal("navigator", { ...navigator, storage: undefined });
    await expect(clearOpfsCache()).resolves.toBeUndefined();
  });
});

describe("routeDownloadCachesToOpfs", () => {
  const Legacy = FakeLegacyStorage as unknown as EJSStorageClass;

  it("builds the download caches on OPFS and the rest on IndexedDB", () => {
    const Routed = routeDownloadCachesToOpfs(Legacy);

    for (const name of [
      "EmulatorJS-roms",
      "EmulatorJS-bios",
      "EmulatorJS-core",
    ]) {
      expect(new Routed(name, "store")).toBeInstanceOf(OpfsStorage);
    }
    const states = new Routed("EmulatorJS-states", "states");
    expect(states).toBeInstanceOf(FakeLegacyStorage);
    expect((states as FakeLegacyStorage).dbName).toBe("EmulatorJS-states");
  });

  it("routes the class EmulatorJS assigns after the trap is set", () => {
    installOpfsStorageTrap();
    window.EJS_STORAGE = Legacy;

    expect(new window.EJS_STORAGE("EmulatorJS-roms", "rom")).toBeInstanceOf(
      OpfsStorage,
    );
  });

  it("wraps the class once however many times the trap is set", () => {
    window.EJS_STORAGE = Legacy;
    installOpfsStorageTrap();
    const once = window.EJS_STORAGE;
    installOpfsStorageTrap();

    expect(window.EJS_STORAGE).toBe(once);
    expect(once).not.toBe(Legacy);
  });
});
