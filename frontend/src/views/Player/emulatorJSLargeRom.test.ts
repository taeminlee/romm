import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHUNK_BYTES,
  ChunkCache,
  chunkReader,
  expectedRomSize,
  installLargeRomLoader,
  LARGE_ROM_BYTES,
  type MainFileRules,
  mountCachedRom,
  pickMainFile,
  planLaunch,
  progressText,
  READ_AHEAD_BYTES,
  readZipIndex,
} from "./emulatorJSLargeRom";
import { OpfsStorage, resetOpfsProbe } from "./emulatorJSStorage";

// A zip as RomM serves a multi-file game: stored entries, a local header
// whose extra field the central directory doesn't repeat, and a deflated one.
function zip(
  files: {
    name: string;
    data: Uint8Array;
    deflate?: boolean;
    flags?: number;
  }[],
  { zip64 = false } = {},
): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = new TextEncoder().encode(file.name);
    const body = file.deflate ? deflateRawSync(file.data) : file.data;
    const extra = new Uint8Array(4);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(6, file.flags ?? 0, true);
    local.setUint16(8, file.deflate ? 8 : 0, true);
    local.setUint32(18, body.length, true);
    local.setUint32(22, file.data.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, extra.length, true);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(8, file.flags ?? 0, true);
    entry.setUint16(10, file.deflate ? 8 : 0, true);
    entry.setUint32(20, body.length, true);
    entry.setUint32(24, zip64 ? 0xffffffff : file.data.length, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    parts.push(new Uint8Array(local.buffer), name, extra, body);
    central.push(new Uint8Array(entry.buffer), name);
    offset += 30 + name.length + extra.length + body.length;
  }
  const directorySize = central.reduce((total, part) => total + part.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const bytes = new Uint8Array(
    all.reduce((total, part) => total + part.length, 0),
  );
  let at = 0;
  for (const part of all) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

const text = (value: string) => new TextEncoder().encode(value);

describe("readZipIndex", () => {
  it("finds every entry's data past its local header", async () => {
    const bytes = zip([
      { name: "Game/Game.cue", data: text("FILE"), deflate: true },
      { name: "Game/Game.bin", data: text("TRACK-ONE") },
    ]);

    const entries = await readZipIndex(new Blob([bytes]));

    expect(entries).toEqual([
      expect.objectContaining({ name: "Game/Game.cue", method: 8, size: 4 }),
      expect.objectContaining({ name: "Game/Game.bin", method: 0, size: 9 }),
    ]);
    const bin = entries![1]!;
    expect(
      new TextDecoder().decode(
        bytes.subarray(bin.offset, bin.offset + bin.size),
      ),
    ).toBe("TRACK-ONE");
  });

  it("gives up on zip64, encrypted entries and non-zips", async () => {
    const one = [{ name: "a.bin", data: text("a") }];
    expect(
      await readZipIndex(new Blob([zip(one, { zip64: true })])),
    ).toBeNull();
    expect(
      await readZipIndex(new Blob([zip([{ ...one[0]!, flags: 1 }])])),
    ).toBeNull();
    expect(await readZipIndex(new Blob([text("not a zip at all")]))).toBeNull();
  });
});

describe("ChunkCache", () => {
  it("drops the least recently used chunk past its limit", () => {
    const cache = new ChunkCache(2);
    cache.set("a", new Uint8Array(1));
    cache.set("b", new Uint8Array(1));
    cache.get("a");
    cache.set("c", new Uint8Array(1));

    expect(cache.size).toBe(2);
    expect(cache.has("a")).toBe(true);
    expect(cache.has("b")).toBe(false);
    expect(cache.has("c")).toBe(true);
  });
});

describe("chunkReader", () => {
  // A file past the read-ahead after a 7-byte header; byte n of the file is
  // n % 251.
  const chunks = READ_AHEAD_BYTES / CHUNK_BYTES + 4;
  const size = chunks * CHUNK_BYTES + 10;
  const bytes = new Uint8Array(7 + size);
  for (let i = 7; i < bytes.length; i++) bytes[i] = (i - 7) % 251;

  // The sync read can't read a blob in tests, so it hands back the bytes of
  // the slice it was given. Every slice is recorded, as [from, to) of the file.
  function readerWith(cache: ChunkCache) {
    const blob = new Blob([bytes]);
    const sliced = new Map<Blob, Uint8Array>();
    const slices: [number, number][] = [];
    const slice = blob.slice.bind(blob);
    vi.spyOn(blob, "slice").mockImplementation((start = 0, end = 0) => {
      const part = slice(start, end);
      sliced.set(part, bytes.slice(start, end));
      slices.push([start - 7, end - 7]);
      return part;
    });
    const readSync = vi.fn((part: Blob) => sliced.get(part)!);
    return {
      read: chunkReader(blob, 7, size, cache, readSync),
      readSync,
      slices,
    };
  }

  it("reads across chunk boundaries and stops at the end", () => {
    const { read } = readerWith(new ChunkCache());
    const into = new Uint8Array(20);

    expect(read(into, CHUNK_BYTES - 10)).toBe(20);
    expect([...into]).toEqual(
      Array.from({ length: 20 }, (_, i) => (CHUNK_BYTES - 10 + i) % 251),
    );
    expect(read(into, size - 4)).toBe(4);
    expect(read(into, size)).toBe(0);
  });

  it("waits for one chunk and reads the next ones ahead at once", async () => {
    const cache = new ChunkCache();
    const { read, readSync, slices } = readerWith(cache);
    const into = new Uint8Array(8);

    read(into, 0);
    read(into, 100);
    expect(readSync).toHaveBeenCalledTimes(1);
    expect(slices).toEqual([
      [0, CHUNK_BYTES],
      [CHUNK_BYTES, CHUNK_BYTES + READ_AHEAD_BYTES],
    ]);

    await vi.waitFor(() =>
      expect(cache.size).toBe(1 + READ_AHEAD_BYTES / CHUNK_BYTES),
    );
    read(into, READ_AHEAD_BYTES + 1);
    expect(readSync).toHaveBeenCalledTimes(1);
    expect(into[0]).toBe((READ_AHEAD_BYTES + 1) % 251);
  });

  it("reads ahead only the chunks it doesn't have", async () => {
    const cache = new ChunkCache();
    const { read, slices } = readerWith(cache);
    const into = new Uint8Array(8);

    read(into, 2 * CHUNK_BYTES);
    await vi.waitFor(() =>
      expect(cache.size).toBe(1 + READ_AHEAD_BYTES / CHUNK_BYTES),
    );
    slices.length = 0;
    read(into, 0);

    // Chunk 0 waits; chunk 1 is read ahead; the rest are cached.
    expect(slices).toEqual([
      [0, CHUNK_BYTES],
      [CHUNK_BYTES, 2 * CHUNK_BYTES],
    ]);
  });

  it("reads ahead no further than the end of the file", () => {
    const cache = new ChunkCache();
    const { read, slices } = readerWith(cache);

    read(new Uint8Array(8), size - 1);

    expect(slices).toEqual([[chunks * CHUNK_BYTES, size]]);
  });

  it("reads an evicted chunk again", () => {
    const { read, readSync } = readerWith(new ChunkCache(1));
    const into = new Uint8Array(8);

    read(into, 0);
    read(into, 2 * CHUNK_BYTES);
    read(into, 0);

    expect(readSync).toHaveBeenCalledTimes(3);
    expect([...into]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
});

describe("pickMainFile", () => {
  const rules = (overrides: Partial<MainFileRules>): MainFileRules => ({
    extensions: [],
    system: "segaCD",
    disableCue: false,
    createCueFile: () => "generated.cue",
    ...overrides,
  });

  it("prefers a cue sheet over a playlist, and a playlist on PlayStation", () => {
    const names = ["Game (Disc 1).bin", "Game.m3u", "Game (Disc 1).cue"];
    expect(
      pickMainFile(names, rules({ extensions: ["bin", "cue", "m3u"] })),
    ).toBe("Game (Disc 1).cue");
    expect(
      pickMainFile(
        names,
        rules({ extensions: ["bin", "cue", "m3u"], system: "psx" }),
      ),
    ).toBe("Game.m3u");
  });

  it("boots an image the core supports before anything else", () => {
    expect(
      pickMainFile(
        ["Game.cue", "Game.chd"],
        rules({ extensions: ["cue", "chd"] }),
      ),
    ).toBe("Game.chd");
  });

  it("boots the first supported file, as for an MSU-1 bundle", () => {
    expect(
      pickMainFile(
        ["Game-1.pcm", "Game.msu", "Game.sfc"],
        rules({ extensions: ["sfc", "smc"], system: "snes" }),
      ),
    ).toBe("Game.sfc");
  });

  it("writes a cue sheet when there is none, unless cues are off", () => {
    const names = ["Track 01.bin", "Track 02.bin"];
    expect(pickMainFile(names, rules({ extensions: ["bin", "cue"] }))).toBe(
      "generated.cue",
    );
    expect(
      pickMainFile(
        names,
        rules({ extensions: ["bin", "cue"], disableCue: true }),
      ),
    ).toBe("Track 01.bin");
  });
});

describe("planLaunch", () => {
  const big = LARGE_ROM_BYTES + 1;

  it("runs a cached copy whose size the server confirms or can't tell", () => {
    expect(planLaunch(5, 5, 5)).toBe("cached");
    expect(planLaunch(big, null, 1)).toBe("cached");
  });

  it("leaves small games to EmulatorJS", () => {
    expect(planLaunch(undefined, 5, big)).toBe("default");
    expect(planLaunch(4, 5, 5)).toBe("default");
  });

  it("downloads a big game, again when the server's copy changed", () => {
    expect(planLaunch(undefined, big, 1)).toBe("download");
    expect(planLaunch(undefined, null, big)).toBe("download");
    expect(planLaunch(big, big + 1, 1)).toBe("download");
  });
});

describe("progressText", () => {
  it("reads as EmulatorJS' own download progress", () => {
    expect(progressText(1, 3)).toBe(" 33%");
    expect(progressText(3, 3)).toBe(" 100%");
    expect(progressText(1572864, 0)).toBe(" 1.50MB");
  });
});

describe("expectedRomSize", () => {
  it("counts the picked files, or the whole game", () => {
    const rom = {
      fs_size_bytes: 30,
      files: [
        { id: 1, file_size_bytes: 10 },
        { id: 2, file_size_bytes: 20 },
      ],
    };
    expect(expectedRomSize(rom, [])).toBe(30);
    expect(expectedRomSize(rom, [2])).toBe(20);
  });
});

// Enough of Emscripten's in-memory file system to mount into.
class FakeFS {
  readonly dirs = new Set(["/"]);
  readonly files = new Map<
    string,
    {
      contents: Uint8Array;
      usedBytes: number;
      stream_ops: Record<string, unknown>;
    }
  >();

  analyzePath(path: string) {
    return { exists: this.dirs.has(path) || this.files.has(path) };
  }
  mkdir(path: string) {
    this.dirs.add(path);
  }
  writeFile(path: string, data: Uint8Array) {
    if (!this.dirs.has(path.slice(0, path.lastIndexOf("/")) || "/")) {
      throw new Error(`No directory for ${path}`);
    }
    this.files.set(path, {
      contents: data,
      usedBytes: data.length,
      stream_ops: { read: "memfs" },
    });
  }
  lookupPath(path: string) {
    return { node: this.files.get(path)! };
  }
  unlink(path: string) {
    this.files.delete(path);
  }
}

function fakeEmulator(rom: unknown, core = "snes9x", system = "snes") {
  const FS = new FakeFS();
  return {
    FS,
    emulator: {
      config: { gameUrl: "/api/roms/7/content/Game%20(USA)?purpose=play" },
      storage: { rom },
      gameManager: { FS, createCueFile: () => null },
      extensions: ["sfc", "smc"],
      fileName: null as string | null,
      textElem: document.createElement("div"),
      listeners: [] as [string, () => void][],
      localization: (text: string) => `[${text}]`,
      startGameError: vi.fn(),
      on(event: string, listener: () => void) {
        this.listeners.push([event, listener]);
      },
      getCore: (generic?: boolean) => (generic ? system : core),
      getBaseFileName: () => "Game%20(USA)",
      downloadRom: vi.fn(() => Promise.resolve()),
    },
  };
}

describe("mountCachedRom", () => {
  it("mounts stored files lazily, inflates the rest and picks the boot file", async () => {
    const pcm = new Uint8Array(3 * 1024);
    const file = new File(
      [
        zip([
          { name: "Game/", data: new Uint8Array() },
          { name: "Game/Game.msu", data: text("msu"), deflate: true },
          { name: "Game/Game-1.pcm", data: pcm },
          { name: "Game/Game.sfc", data: text("rom") },
        ]),
      ],
      "game",
    );
    const { FS, emulator } = fakeEmulator(null);

    expect(await mountCachedRom(emulator, file)).toBe(true);

    expect(FS.dirs.has("/Game")).toBe(true);
    expect(
      new TextDecoder().decode(FS.files.get("/Game/Game.msu")!.contents),
    ).toBe("msu");
    const lazy = FS.files.get("/Game/Game-1.pcm")!;
    expect(lazy.contents.length).toBe(0);
    expect(lazy.usedBytes).toBe(pcm.length);
    expect(lazy.stream_ops.read).toBeTypeOf("function");
    expect(emulator.fileName).toBe("Game/Game.sfc");
  });

  it("mounts a single file under the name EmulatorJS would give it", async () => {
    const { FS, emulator } = fakeEmulator(null);

    expect(await mountCachedRom(emulator, new File([text("rom")], "x"))).toBe(
      true,
    );

    expect(FS.files.get("/Game%20(USA)")!.usedBytes).toBe(3);
    expect(emulator.fileName).toBe("Game%20(USA)");
  });

  it("leaves 7z archives and unsafe paths to EmulatorJS", async () => {
    const { FS, emulator } = fakeEmulator(null);
    const sevenZip = new File(
      [new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])],
      "x",
    );
    const escaping = new File(
      [zip([{ name: "../evil.sfc", data: text("x") }])],
      "x",
    );

    expect(await mountCachedRom(emulator, sevenZip)).toBe(false);
    expect(await mountCachedRom(emulator, escaping)).toBe(false);
    expect(FS.files.size).toBe(0);
  });
});

describe("installLargeRomLoader", () => {
  const big = LARGE_ROM_BYTES + 1;
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

  // HEAD announces `length`; GET sends `body`, announcing `sent` if given.
  function serve(
    length: number | null,
    body: () => ReadableStream<Uint8Array> = () =>
      new Blob([new Uint8Array(4)]).stream(),
    { sent }: { sent?: number } = {},
  ) {
    fetchMock.mockImplementation((_url, init) =>
      Promise.resolve(
        init?.method === "HEAD"
          ? new Response(null, {
              headers:
                length === null ? {} : { "content-length": String(length) },
            })
          : new Response(body(), {
              headers: sent ? { "content-length": String(sent) } : {},
            }),
      ),
    );
  }

  // Bytes in two chunks, then `end`: closing, or an error.
  function chunks(end?: Error) {
    return () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(1));
          controller.enqueue(new Uint8Array(3));
          if (end) controller.error(end);
          else controller.close();
        },
      });
  }

  // An OpfsStorage whose cache holds `cached`, if anything; `put` reads the
  // stream as the real one does, noting the progress shown after each chunk.
  function storage(cached?: File, shown?: () => string) {
    const rom = Object.create(OpfsStorage.prototype) as OpfsStorage;
    let stored = cached;
    const texts: string[] = [];
    return Object.assign(rom, {
      texts,
      file: vi.fn(() => Promise.resolve(stored)),
      putStream: vi.fn(
        async (
          _key: string,
          body: ReadableStream<Uint8Array>,
          _size?: number,
        ) => {
          const reader = body.getReader();
          const parts: Uint8Array[] = [];
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            parts.push(value);
            if (shown) texts.push(shown());
          }
          stored = new File(parts as BlobPart[], "x");
          return stored;
        },
      ),
    });
  }

  function launch(rom: unknown, expectedSize = 1) {
    installLargeRomLoader(expectedSize);
    const { FS, emulator } = fakeEmulator(rom);
    const { downloadRom: original, ...fields } = emulator;
    class EmulatorJS {}
    Object.assign(EmulatorJS.prototype, { downloadRom: original });
    window.EmulatorJS = EmulatorJS;
    const instance = Object.assign(
      Object.create(EmulatorJS.prototype) as typeof emulator,
      fields,
    );
    let settled = false;
    return {
      FS,
      original,
      instance,
      settled: () => settled,
      run: () =>
        instance.downloadRom().finally(() => {
          settled = true;
        }),
      exit: () =>
        instance.listeners.forEach(([event, listener]) => {
          if (event === "exit") listener();
        }),
    };
  }

  const gets = () =>
    fetchMock.mock.calls.filter(([, init]) => init?.method !== "HEAD");

  beforeEach(() => {
    resetOpfsProbe();
    fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const root = {
      getFileHandle: () =>
        Promise.resolve({
          createWritable: () =>
            Promise.resolve({
              write: () => Promise.resolve(),
              close: () => Promise.resolve(),
            }),
        }),
      removeEntry: () => Promise.resolve(),
    };
    vi.stubGlobal("navigator", {
      ...navigator,
      storage: { getDirectory: () => Promise.resolve(root) },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(window, "EmulatorJS");
  });

  it("leaves EmulatorJS alone without the OPFS cache (nightly, cache off)", async () => {
    serve(3);
    // Shaped like the OPFS cache, holding the game, but another class.
    const { original, run } = launch({
      file: () => Promise.resolve(new File([text("rom")], "x")),
    });

    await run();

    expect(original).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("leaves a small game it hasn't cached to EmulatorJS", async () => {
    serve(5);
    const { original, run } = launch(storage());

    await run();

    expect(original).toHaveBeenCalledOnce();
    expect(gets()).toHaveLength(0);
  });

  it("mounts a cached game after a HEAD request alone", async () => {
    serve(3);
    const { FS, original, run } = launch(storage(new File([text("rom")], "x")));

    await run();

    expect(original).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: "HEAD" });
    expect(FS.files.get("/Game%20(USA)")!.usedBytes).toBe(3);
  });

  it("streams a big game in with EmulatorJS' progress, then mounts it", async () => {
    // A multi-file game: no length on HEAD, RomM's size, a length on GET.
    serve(null, chunks(), { sent: 4 });
    let shown = () => "";
    const rom = storage(undefined, () => shown());
    const { FS, instance, original, run } = launch(rom, big);
    shown = () => instance.textElem.innerText;

    await run();

    expect(rom.putStream).toHaveBeenCalledWith(
      "Game%20(USA)?purpose=play",
      expect.anything(),
      4,
    );
    expect(rom.texts).toEqual([
      "[Download Game Data] 25%",
      "[Download Game Data] 100%",
    ]);
    expect(original).not.toHaveBeenCalled();
    expect(FS.files.get("/Game%20(USA)")!.usedBytes).toBe(4);
  });

  it("counts megabytes when the server sends no length", async () => {
    serve(null, chunks());
    let shown = () => "";
    const rom = storage(undefined, () => shown());
    const { instance, run } = launch(rom, big);
    shown = () => instance.textElem.innerText;

    await run();

    expect(rom.putStream.mock.calls[0]![2]).toBeUndefined();
    expect(rom.texts.at(-1)).toBe("[Download Game Data] 0.00MB");
  });

  it("downloads again when the server's copy changed size", async () => {
    serve(big, chunks());
    const rom = storage(new File([new Uint8Array(4)], "x"));
    const { original, run } = launch(rom);

    await run();

    expect(rom.putStream).toHaveBeenCalledOnce();
    expect(original).not.toHaveBeenCalled();
  });

  it("leaves a big game to EmulatorJS when OPFS can't be written", async () => {
    serve(big);
    vi.stubGlobal("navigator", {
      ...navigator,
      storage: {
        getDirectory: () =>
          Promise.reject(new DOMException("", "SecurityError")),
      },
    });
    const rom = storage();
    const { original, run } = launch(rom);

    await run();

    expect(original).toHaveBeenCalledOnce();
    expect(rom.putStream).not.toHaveBeenCalled();
    expect(gets()).toHaveLength(0);
  });

  it("falls back to EmulatorJS when the cache can't store the game", async () => {
    serve(big, chunks());
    const rom = storage();
    rom.putStream.mockRejectedValue(new DOMException("", "QuotaExceededError"));
    const { instance, original, run } = launch(rom);

    await run();

    expect(original).toHaveBeenCalledOnce();
    expect(instance.startGameError).not.toHaveBeenCalled();
  });

  it.each([
    [
      "the server fails",
      () => serve(big, () => new Blob([text("Bad Gateway")]).stream()),
      502,
    ],
    [
      "the connection drops",
      () => serve(big, chunks(new TypeError("reset"))),
      200,
    ],
    ["the body ends short", () => serve(big, chunks(), { sent: 9 }), 200],
  ])(
    "reports a network error as EmulatorJS would when %s",
    async (_, set, status) => {
      set();
      if (status !== 200) {
        const served = fetchMock.getMockImplementation()!;
        fetchMock.mockImplementation(async (url, init) => {
          const response = await served(url, init);
          return init?.method === "HEAD"
            ? response
            : new Response(response.body, { status });
        });
      }
      const rom = storage();
      const { instance, original, run, settled } = launch(rom);

      void run();

      await vi.waitFor(() =>
        expect(instance.startGameError).toHaveBeenCalledWith("[Network Error]"),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(original).not.toHaveBeenCalled();
      // 4.2.3 stops there too: nothing goes on to start the game.
      expect(settled()).toBe(false);
    },
  );

  it("stops downloading, quietly, when the player leaves", async () => {
    let pulled = 0;
    fetchMock.mockImplementation((_url, init) => {
      if (init?.method === "HEAD") {
        return Promise.resolve(
          new Response(null, { headers: { "content-length": `${big}` } }),
        );
      }
      // The body stops with the request, as a browser's does.
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (init?.signal?.aborted) {
            controller.error(init.signal.reason);
            return;
          }
          pulled++;
          controller.enqueue(new Uint8Array(1));
          return new Promise((resolve) => setTimeout(resolve, 5));
        },
      });
      return Promise.resolve(new Response(body));
    });
    const rom = storage();
    const { exit, instance, original, run, settled } = launch(rom);

    void run();
    await vi.waitFor(() => expect(pulled).toBeGreaterThan(2));
    exit();
    await expect(rom.putStream.mock.results[0]!.value).rejects.toThrow();

    expect(instance.startGameError).not.toHaveBeenCalled();
    expect(original).not.toHaveBeenCalled();
    expect(settled()).toBe(false);
  });
});
