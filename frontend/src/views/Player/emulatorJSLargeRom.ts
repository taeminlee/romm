// EmulatorJS 4.2.3 downloads a game into memory whole, copies it to its unzip
// worker and writes every file into the emulator's in-memory file system, so a
// 1.6 GB multi-file game peaks near 12 GB. A big game streams into the OPFS
// download cache instead, and a cached game of any size is mounted from there:
// the core reads a file's bytes only as it asks for them.
import { isOpfsWritable, OpfsStorage } from "./emulatorJSStorage";

/**
 * Games this big stream into the OPFS cache rather than into memory.
 *
 * Below it the in-memory download costs a few hundred MB at most, which every
 * browser handles, so smaller games launch as they always have.
 */
export const LARGE_ROM_BYTES = 100 * 1024 * 1024;

/**
 * How much of a mounted file a cache miss reads while the core waits.
 *
 * A blocking read costs about as much as the bytes it reads, and cores ask for
 * a few KB at a time (a CHD hunk, a CD sector), so a miss reads little.
 */
export const CHUNK_BYTES = 256 * 1024;

/** How far past the core's last read a mounted file is read ahead, unblocked. */
export const READ_AHEAD_BYTES = 4 * 1024 * 1024;

/** How many chunks a mounted game keeps in memory (96 MB). */
export const CACHED_CHUNKS = 384;

/** A file in a zip, as its central directory describes it. */
export interface ZipEntry {
  name: string;
  /** 0 for stored, 8 for deflated. */
  method: number;
  compressedSize: number;
  size: number;
  /** Where the entry's data starts in the zip. */
  offset: number;
}

// The 22-byte end of central directory record, then a comment of up to 64 KB.
const END_RECORD_SEARCH = 22 + 0xffff;
// What zip64 puts in a 32-bit field whose value lives in its extra record.
const ZIP64 = 0xffffffff;

/**
 * The files of a zip, read from its central directory alone, or null for a
 * zip that can't be mounted (zip64, encrypted, damaged).
 */
export async function readZipIndex(zip: Blob): Promise<ZipEntry[] | null> {
  const tailStart = Math.max(0, zip.size - END_RECORD_SEARCH);
  const tail = new DataView(await zip.slice(tailStart).arrayBuffer());
  let end = -1;
  for (let at = tail.byteLength - 22; at >= 0; at--) {
    if (tail.getUint32(at, true) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) return null;
  const count = tail.getUint16(end + 10, true);
  const directorySize = tail.getUint32(end + 12, true);
  const directoryStart = tail.getUint32(end + 16, true);
  if (count === 0xffff || directorySize === ZIP64 || directoryStart === ZIP64) {
    return null;
  }

  const directory = new DataView(
    await zip
      .slice(directoryStart, directoryStart + directorySize)
      .arrayBuffer(),
  );
  const decoder = new TextDecoder();
  const entries: (ZipEntry & { header: number })[] = [];
  for (let at = 0, n = 0; n < count; n++) {
    if (
      at + 46 > directory.byteLength ||
      directory.getUint32(at, true) !== 0x02014b50
    ) {
      return null;
    }
    const nameLength = directory.getUint16(at + 28, true);
    const entry = {
      name: decoder.decode(
        new Uint8Array(
          directory.buffer,
          directory.byteOffset + at + 46,
          nameLength,
        ),
      ),
      method: directory.getUint16(at + 10, true),
      compressedSize: directory.getUint32(at + 20, true),
      size: directory.getUint32(at + 24, true),
      header: directory.getUint32(at + 42, true),
      offset: 0,
    };
    if (directory.getUint16(at + 8, true) & 1) return null; // Encrypted.
    if ([entry.compressedSize, entry.size, entry.header].includes(ZIP64)) {
      return null;
    }
    entries.push(entry);
    at +=
      46 +
      nameLength +
      directory.getUint16(at + 30, true) +
      directory.getUint16(at + 32, true);
  }
  // The data follows each entry's local header, whose name and extra field
  // lengths can differ from the central directory's.
  for (const entry of entries) {
    const local = new DataView(
      await zip.slice(entry.header, entry.header + 30).arrayBuffer(),
    );
    if (local.byteLength < 30 || local.getUint32(0, true) !== 0x04034b50) {
      return null;
    }
    entry.offset =
      entry.header + 30 + local.getUint16(26, true) + local.getUint16(28, true);
  }
  return entries.map(({ header: _, ...entry }) => entry);
}

// The core reads files with blocking calls, so a chunk not yet in memory is
// read with a synchronous request for the blob.
function readBlobSync(blob: Blob): Uint8Array {
  const url = URL.createObjectURL(blob);
  try {
    const request = new XMLHttpRequest();
    request.open("GET", url, false);
    request.overrideMimeType("text/plain; charset=x-user-defined");
    request.send();
    const text = request.responseText;
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
    return bytes;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The chunks a mounted game keeps in memory, least recently used first out. */
export class ChunkCache {
  readonly #chunks = new Map<string, Uint8Array>();
  readonly #limit: number;

  constructor(limit = CACHED_CHUNKS) {
    this.#limit = limit;
  }

  get size(): number {
    return this.#chunks.size;
  }

  has(key: string): boolean {
    return this.#chunks.has(key);
  }

  get(key: string): Uint8Array | undefined {
    const chunk = this.#chunks.get(key);
    if (chunk) this.set(key, chunk);
    return chunk;
  }

  set(key: string, chunk: Uint8Array): void {
    this.#chunks.delete(key);
    this.#chunks.set(key, chunk);
    for (const oldest of this.#chunks.keys()) {
      if (this.#chunks.size <= this.#limit) break;
      this.#chunks.delete(oldest);
    }
  }
}

let readers = 0;

/**
 * Reads `size` bytes of `blob` from `start` on demand, through `cache`.
 *
 * Returns a function that copies the bytes at `position` into `into` and
 * returns how many it copied. A chunk not in memory is read while the caller
 * waits; the chunks up to READ_AHEAD_BYTES past it are read in the
 * background, so a file read front to back rarely waits.
 */
export function chunkReader(
  blob: Blob,
  start: number,
  size: number,
  cache: ChunkCache,
  readSync: (blob: Blob) => Uint8Array = readBlobSync,
): (into: Uint8Array, position: number) => number {
  const id = ++readers;
  const chunks = Math.ceil(size / CHUNK_BYTES);
  const ahead = Math.ceil(READ_AHEAD_BYTES / CHUNK_BYTES);
  const pending = new Set<number>();
  const keyOf = (index: number) => `${id}:${index}`;
  const slice = (from: number, to: number) =>
    blob.slice(
      start + from * CHUNK_BYTES,
      start + Math.min(size, to * CHUNK_BYTES),
    );
  // Reads chunks [from, to) at once, then caches them one by one.
  const readAsync = (from: number, to: number) => {
    for (let index = from; index < to; index++) pending.add(index);
    slice(from, to)
      .arrayBuffer()
      .then((buffer) => {
        for (let index = from; index < to; index++) {
          const at = (index - from) * CHUNK_BYTES;
          // A copy, so that each chunk the cache drops frees its memory.
          const chunk = new Uint8Array(buffer.slice(at, at + CHUNK_BYTES));
          if (!cache.has(keyOf(index))) cache.set(keyOf(index), chunk);
        }
      })
      .catch(() => {})
      .finally(() => {
        for (let index = from; index < to; index++) pending.delete(index);
      });
  };
  let readAheadFrom = -1;
  const readAhead = (index: number) => {
    if (index === readAheadFrom) return;
    readAheadFrom = index;
    const last = Math.min(chunks, index + 1 + ahead);
    let run = -1;
    for (let next = index + 1; next <= last; next++) {
      const missing =
        next < last && !cache.has(keyOf(next)) && !pending.has(next);
      if (missing && run < 0) run = next;
      if (!missing && run >= 0) {
        readAsync(run, next);
        run = -1;
      }
    }
  };
  return (into, position) => {
    if (position >= size) return 0;
    const length = Math.min(into.length, size - position);
    let copied = 0;
    while (copied < length) {
      const at = position + copied;
      const index = Math.floor(at / CHUNK_BYTES);
      let chunk = cache.get(keyOf(index));
      if (!chunk) {
        chunk = readSync(slice(index, index + 1));
        cache.set(keyOf(index), chunk);
      }
      readAhead(index);
      const from = at - index * CHUNK_BYTES;
      const count = Math.min(length - copied, chunk.length - from);
      if (count <= 0) break;
      into.set(chunk.subarray(from, from + count), copied);
      copied += count;
    }
    return copied;
  };
}

/** What EmulatorJS 4.2.3 picks the file to boot by. */
export interface MainFileRules {
  /** The extensions the core loads. */
  extensions: readonly string[];
  /** EmulatorJS' system name for the core, like `psx`. */
  system: string;
  disableCue: boolean;
  /** Writes a cue sheet for the files and returns its name, if it can. */
  createCueFile: (names: string[]) => string | null;
}

/** The file EmulatorJS 4.2.3 would boot among a game's files. */
export function pickMainFile(
  names: string[],
  rules: MainFileRules,
): string | null {
  const supports = (ext: string) => rules.extensions.includes(ext);
  let iso: string | null = null;
  let supported: string | null = null;
  let cue: string | null = null;
  let cueExt: string | null = null;
  for (const name of names) {
    const ext = name.split(".").pop()!.toLowerCase();
    if (supported === null && supports(ext)) supported = name;
    if (iso === null && ["iso", "cso", "chd", "elf"].includes(ext)) iso = name;
    if (!["cue", "ccd", "toc", "m3u"].includes(ext)) continue;
    if (rules.system === "psx") {
      // PlayStation prefers a playlist, others a cue or ccd sheet.
      if (cueExt !== "m3u" && (cue === null || ext === "m3u")) {
        cue = name;
        cueExt = ext;
      }
    } else if (
      !["cue", "ccd"].includes(cueExt ?? "") &&
      (cue === null || ["cue", "ccd"].includes(ext))
    ) {
      cue = name;
      cueExt = ext;
    }
  }
  let main = supported ?? names[0] ?? null;
  if (iso !== null && ["iso", "cso", "chd", "elf"].some(supports)) {
    main = iso;
  } else if (["cue", "ccd", "toc", "m3u"].some(supports)) {
    if (cue !== null) main = cue;
    else if (!rules.disableCue) main = rules.createCueFile(names);
  }
  return main;
}

// The cores 4.2.3 boots without a generated cue sheet unless told otherwise.
const NO_CUE_CORES = [
  "pcsx_rearmed",
  "genesis_plus_gx",
  "picodrive",
  "mednafen_pce",
  "smsplus",
  "vice_x64",
  "vice_x64sc",
  "vice_x128",
  "vice_xvic",
  "vice_xplus4",
  "vice_xpet",
  "puae",
];

/**
 * How a launch gets its game: mounted from the cache, streamed into it first,
 * or left to EmulatorJS.
 */
export type LaunchPlan = "cached" | "download" | "default";

/**
 * Decides how to launch a game.
 *
 * Args:
 *   cachedSize: The size of the cached copy, if there is one.
 *   serverSize: The length the server announces, or null when it sends none
 *     (multi-file games streamed as a zip).
 *   expectedSize: The game's size as RomM records it.
 */
export function planLaunch(
  cachedSize: number | undefined,
  serverSize: number | null,
  expectedSize: number,
): LaunchPlan {
  if (cachedSize !== undefined && (serverSize ?? cachedSize) === cachedSize) {
    return "cached";
  }
  // A cached copy the server's size no longer matches is downloaded again.
  return (serverSize ?? expectedSize) < LARGE_ROM_BYTES
    ? "default"
    : "download";
}

/** The bytes a launch downloads, as RomM records them. */
export function expectedRomSize(
  rom: {
    fs_size_bytes: number;
    files?: { id: number; file_size_bytes: number }[];
  },
  fileIds: number[],
): number {
  if (fileIds.length === 0) return rom.fs_size_bytes;
  return (rom.files ?? [])
    .filter((file) => fileIds.includes(file.id))
    .reduce((total, file) => total + file.file_size_bytes, 0);
}

// The parts of EmulatorJS 4.2.3 the loader uses.
interface EmscriptenNode {
  usedBytes: number;
  stream_ops: Record<string, unknown>;
}
interface EmscriptenFS {
  analyzePath(path: string): { exists: boolean };
  mkdir(path: string): void;
  writeFile(path: string, data: Uint8Array, options?: object): void;
  lookupPath(path: string): { node: EmscriptenNode };
  unlink(path: string): void;
}
interface Emulator {
  config: { gameUrl: unknown; disableCue?: boolean };
  debug?: boolean;
  storage?: { rom?: unknown };
  gameManager?: {
    FS?: EmscriptenFS;
    createCueFile(names: string[]): string | null;
  };
  extensions?: string[];
  fileName?: string | null;
  textElem?: HTMLElement;
  getCore(generic?: boolean): string;
  getBaseFileName(force?: boolean): string;
  localization(text: string): string;
  startGameError(message: string): void;
  on(event: string, listener: () => void): void;
  downloadRom: (this: Emulator) => Promise<void>;
}
export interface EmulatorJSClass {
  prototype: object;
}

/**
 * The progress EmulatorJS 4.2.3 appends to "Download Game Data": a percentage
 * when the length is known, megabytes otherwise.
 */
export function progressText(loaded: number, total: number): string {
  return total
    ? ` ${Math.floor((loaded / total) * 100)}%`
    : ` ${(loaded / 1048576).toFixed(2)}MB`;
}

/**
 * A download that failed on the network side, where 4.2.3's own would report
 * "Network Error" too.
 */
export class NetworkError extends Error {}

// The length a HEAD request announces, or null when there is none.
async function serverSize(url: string): Promise<number | null> {
  try {
    const response = await fetch(url, {
      method: "HEAD",
      credentials: "same-origin",
    });
    const length = Number(response.headers.get("content-length"));
    return response.ok && length > 0 ? length : null;
  } catch {
    return null;
  }
}

/**
 * Streams `url` into the cache under `key`, reporting the bytes received and
 * the announced length (0 when unknown). Network failures, including a body
 * cut short, reject with a NetworkError; storage failures with their own.
 */
export async function streamToCache(
  storage: OpfsStorage,
  url: string,
  key: string,
  signal: AbortSignal,
  onProgress: (loaded: number, total: number) => void,
): Promise<void> {
  const failed = (error: unknown) =>
    signal.aborted ? error : new NetworkError(String(error));
  let response: Response;
  try {
    response = await fetch(url, { credentials: "same-origin", signal });
  } catch (error) {
    throw failed(error);
  }
  if (!response.ok || !response.body) {
    throw new NetworkError(`Downloading ${key} failed with ${response.status}`);
  }
  // A length counts the encoded bytes, not the ones read here.
  const total = response.headers.has("content-encoding")
    ? 0
    : Number(response.headers.get("content-length")) || 0;
  const source = response.body.getReader();
  let loaded = 0;
  const counted = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await source.read();
      } catch (error) {
        throw failed(error);
      }
      if (chunk.done) {
        if (total && loaded !== total) {
          throw new NetworkError(`Got ${loaded} of ${total} bytes of ${key}`);
        }
        controller.close();
        return;
      }
      loaded += chunk.value.byteLength;
      onProgress(loaded, total);
      controller.enqueue(chunk.value);
    },
    cancel: (reason) => source.cancel(reason),
  });
  await storage.putStream(key, counted, total || undefined);
}

function mkdirs(FS: EmscriptenFS, path: string) {
  let dir = "";
  for (const part of path.split("/")) {
    if (!part) continue;
    dir += `/${part}`;
    if (!FS.analyzePath(dir).exists) FS.mkdir(dir);
  }
}
// An empty in-memory file whose reads come from `read` instead.
function mountFile(
  FS: EmscriptenFS,
  path: string,
  size: number,
  read: (into: Uint8Array, position: number) => number,
) {
  FS.writeFile(path, new Uint8Array(0));
  const node = FS.lookupPath(path).node;
  node.usedBytes = size;
  node.stream_ops = {
    ...node.stream_ops,
    read: (
      _stream: unknown,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number,
    ) =>
      read(
        new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length),
        position,
      ),
    // A game is read-only; a core writing to it has nowhere to keep the bytes.
    write: (
      _stream: unknown,
      _buffer: unknown,
      _offset: number,
      length: number,
    ) => length,
  };
}

// The files in a cached download, found by its first bytes as 4.2.3 does,
// since RomM serves multi-file games as a zip under a name without .zip.
async function filesOf(
  file: File,
  baseName: string,
): Promise<ZipEntry[] | null> {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const magic = String.fromCharCode(...head);
  if (magic.startsWith("PK")) return readZipIndex(file);
  // 7z and rar archives are left to EmulatorJS.
  if (magic === "7z\xbc\xaf" || magic === "Rar!") return null;
  return [
    {
      name: baseName,
      method: 0,
      compressedSize: file.size,
      size: file.size,
      offset: 0,
    },
  ];
}

/**
 * Mounts a cached download into the emulator's file system, reading stored
 * files on demand and inflating deflated ones, and picks the file to boot.
 * Resolves to false, having mounted nothing, when the download can't be.
 */
export async function mountCachedRom(
  emulator: Emulator,
  file: File,
  cache = new ChunkCache(),
): Promise<boolean> {
  const FS = emulator.gameManager?.FS;
  if (!FS) return false;
  const entries = await filesOf(file, emulator.getBaseFileName(true));
  if (
    !entries ||
    entries.some(
      (entry) =>
        (entry.method !== 0 && entry.method !== 8) ||
        entry.name.split("/").includes(".."),
    )
  ) {
    return false;
  }
  const names: string[] = [];
  try {
    for (const entry of entries) {
      const name = entry.name.replace(/^\/+/, "");
      if (!name) continue;
      const path = `/${name}`;
      mkdirs(FS, path.slice(0, path.lastIndexOf("/") + 1));
      if (name.endsWith("/")) continue;
      if (entry.method === 0) {
        mountFile(
          FS,
          path,
          entry.size,
          chunkReader(file, entry.offset, entry.size, cache),
        );
      } else {
        const inflated = file
          .slice(entry.offset, entry.offset + entry.compressedSize)
          .stream()
          .pipeThrough(new DecompressionStream("deflate-raw"));
        const bytes = new Uint8Array(
          await new Response(inflated).arrayBuffer(),
        );
        FS.writeFile(path, bytes, { canOwn: true });
      }
      names.push(name);
    }
  } catch (error) {
    for (const name of names) {
      try {
        FS.unlink(`/${name}`);
      } catch {
        // Already gone.
      }
    }
    throw error;
  }
  const core = emulator.getCore();
  emulator.fileName = pickMainFile(names, {
    extensions: emulator.extensions ?? [],
    system: emulator.getCore(true),
    disableCue: emulator.config.disableCue ?? NO_CUE_CORES.includes(core),
    createCueFile: (files) => emulator.gameManager!.createCueFile(files),
  });
  return true;
}

// Settles never: where 4.2.3's downloadRom stops after an error, or the game
// is being left, nothing that follows it may run.
const halt = () => new Promise<never>(() => {});

// Streams a big game into the cache, with 4.2.3's own progress text. Resolves
// to false when the original downloadRom should run instead.
async function download(
  emulator: Emulator,
  storage: OpfsStorage,
  url: string,
  key: string,
): Promise<boolean> {
  const label = emulator.localization("Download Game Data");
  const controller = new AbortController();
  // RomM's player fires "exit" as it leaves, before reloading the page.
  emulator.on("exit", () => controller.abort());
  let shown = "";
  try {
    await streamToCache(
      storage,
      url,
      key,
      controller.signal,
      (loaded, total) => {
        const text = label + progressText(loaded, total);
        if (text !== shown && emulator.textElem) {
          emulator.textElem.innerText = shown = text;
        }
      },
    );
    return true;
  } catch (error) {
    if (controller.signal.aborted) return halt();
    // Downloading it again into memory would most likely fail the same way.
    if (error instanceof NetworkError) {
      console.warn("Could not download the game", error);
      emulator.startGameError(emulator.localization("Network Error"));
      return halt();
    }
    console.warn("Could not store the game in the browser cache", error);
    return false;
  }
}

// Resolves to whether the game was mounted from the cache; when not, 4.2.3's
// own download runs.
async function loadRom(
  emulator: Emulator,
  expectedSize: number,
): Promise<boolean> {
  const storage = emulator.storage?.rom;
  const url = emulator.config.gameUrl;
  // Only 4.2.3 with the cache on builds OpfsStorage; debug mode skips caches.
  if (!(storage instanceof OpfsStorage) || typeof url !== "string") {
    return false;
  }
  if (emulator.debug) return false;
  if (emulator.textElem) {
    emulator.textElem.innerText = emulator.localization("Download Game Data");
  }
  const key = url.split("/").pop()!;
  const [cached, size] = await Promise.all([
    storage.file(key),
    serverSize(url),
  ]);
  const plan = planLaunch(cached?.size, size, expectedSize);
  if (plan === "default") return false;
  let file = cached;
  if (plan === "download") {
    // Without OPFS the game downloads as it always has.
    if (!(await isOpfsWritable())) return false;
    if (!(await download(emulator, storage, url, key))) return false;
    file = await storage.file(key);
  }
  // Arcade cores take the archive whole, which 4.2.3 reads from the cache.
  if (!file || ["arcade", "mame"].includes(emulator.getCore(true))) {
    return false;
  }
  if (emulator.textElem) {
    emulator.textElem.innerText = emulator.localization("Decompress Game Data");
  }
  return mountCachedRom(emulator, file);
}

let expected = 0;
const patched = new WeakSet<object>();

function patchDownloadRom(EmulatorJS: EmulatorJSClass | undefined) {
  const proto = EmulatorJS?.prototype as Emulator | undefined;
  if (!proto || typeof proto.downloadRom !== "function") return;
  if (patched.has(proto)) return;
  patched.add(proto);
  const downloadRom = proto.downloadRom;
  proto.downloadRom = async function (this: Emulator) {
    try {
      if (await loadRom(this, expected)) return;
    } catch (error) {
      console.warn("Could not mount the game from the browser cache", error);
    }
    return downloadRom.call(this);
  };
}

// 4.2.3 assigns window.EmulatorJS as its script loads, so the assignment is
// trapped, as installOpfsStorageTrap does for EJS_STORAGE. Only a launch with
// OpfsStorage as its ROM cache is changed, which leaves nightly and a
// disabled cache alone.
/**
 * Streams big games into the OPFS cache and mounts cached games without
 * reading them into memory.
 *
 * Args:
 *   expectedSize: The game's size as RomM records it, for servers that send
 *     no length.
 */
export function installLargeRomLoader(expectedSize: number): void {
  expected = expectedSize;
  let EmulatorJS = window.EmulatorJS;
  patchDownloadRom(EmulatorJS);
  Object.defineProperty(window, "EmulatorJS", {
    configurable: true,
    get: () => EmulatorJS,
    set: (value: EmulatorJSClass | undefined) => {
      EmulatorJS = value;
      patchDownloadRom(value);
    },
  });
}
