/**
 * The file routes: `upload`, `attachment`, `uploadStart`, `uploadFinish` —
 * the files a message, a task, or a schedule carries.
 *
 * What the protocol holds here:
 *   - an upload is stored once, under a fresh ID the board draws, and never
 *     changes. Its name, type, and size are the board's record of it, never
 *     what a later request says.
 *   - uploading takes `post` (or `sync`) somewhere: a file exists to be
 *     carried. A file is at most 4 MiB (`ATTACHMENT_BYTES_MAX`), 25 MiB for
 *     the board's own sync importing one; an empty file is refused, and a
 *     name that would download as a dotfile or hides formatting characters
 *     is 400 `invalid_attachment`.
 *   - its uploader reads it before any message carries it; after, whoever
 *     reads a channel a live message carrying it is in reads it too. Anyone
 *     else gets 404 `attachment_not_found`, as if it didn't exist.
 *   - direct uploads (a URL the client `PUT`s bytes to) need a store that
 *     signs one (`uploadUrl` and `head`). The default filesystem store can't,
 *     so `uploadStart` answers 501 `no_direct_uploads` there, as Board's own
 *     local board does.
 *
 * Storage: bytes and the upload's record live in a blob store, with Board's
 * own key layout (`board/attachments/<id>` and `<id>.json`) — the record sits
 * beside the bytes so a board holds as many files as its store does. (A bd
 * state document caps out near 56 KB, a couple of hundred files.) Which
 * message carries which file is bd's: each message's metadata lists its
 * files, so readability is answered from the tracker.
 *
 * The default store is the filesystem under `<dir>/.board-beads/attachments`,
 * beside the tracker it belongs to, outside bd's own `.beads/` (which bd
 * manages and may sync), with a `.gitignore` of its own so a tracker that is
 * also a git checkout never commits the bytes. `beads({ blob })` takes any
 * store of the same shape instead.
 *
 * Export shape: `createFileRoutes({ store, blob })` builds the route table
 * and the resolver posts, tasks, and schedules use to turn attachment IDs
 * into the files they carry.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  HttpError,
  type Attachment,
  type Caller,
  type Protocol,
  type ProtocolMethods,
} from "@vercel/board";
import { routeCallerOf, type RouteCaller } from "../state/persisted.ts";
import type { BoardStore } from "./threads.ts";
import { guardBdRoutes } from "./unavailable.ts";

/** Board's own limit on a file sent in a request: under a function's 4.5 MB body. */
export const ATTACHMENT_BYTES_MAX: number = 4 * 1024 * 1024;
/** Board's own limit on a file its sync imports in-process, where no request carries it. */
export const IMPORT_BYTES_MAX: number = 25 * 1024 * 1024;
/** Board's own limit on a direct upload, straight to a store that signs one. */
export const DIRECT_UPLOAD_BYTES_MAX: number = 100 * 1024 * 1024;
/** How long a direct upload's URL takes bytes: long enough for 100 MB on a slow link. */
const DIRECT_UPLOAD_TTL_MS = 30 * 60 * 1000;
/** How many files one message carries. */
export const ATTACHMENTS_PER_MESSAGE_MAX: number = 10;
/** Bounded in-memory cache of immutable UploadRecords. */
const UPLOAD_RECORD_CACHE_MAX = 2_048;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

/**
 * Where a board's files' bytes live, in the shape Board's own blob stores
 * take: written once under a key the board chose, never overwritten.
 */
export interface BlobStore {
  put(key: string, data: Uint8Array, contentType: string): Promise<void>;
  /** Null when there's nothing under the key. */
  get(key: string): Promise<{
    data: ReadableStream<Uint8Array> | Uint8Array;
    contentType: string;
  } | null>;
  /**
   * For direct uploads: a URL a client `PUT`s `key`'s bytes to, straight to
   * the store. The store binds it to `key`, refuses more than `maxBytes`,
   * refuses to overwrite, and stops taking it at `expiresAt`.
   */
  uploadUrl?(
    key: string,
    options: { contentType: string; maxBytes: number; expiresAt: Date },
  ): Promise<{ url: string; headers: Record<string, string> }>;
  /** The size of what's under the key, or null: how a direct upload is checked to have landed. */
  head?(key: string): Promise<{ size: number } | null>;
}

/** The default store's directory, beside the tracker it belongs to. */
export function defaultAttachmentsDir(trackerDir: string): string {
  return join(trackerDir, ".board-beads", "attachments");
}

/**
 * Files on disk under `dir`, as Board's local board keeps them: the bytes,
 * and the content type beside them. Signs no direct uploads. The directory
 * ignores itself for git the first time it is written.
 */
export function fsBlobStore(dir: string): BlobStore {
  const pathOf = (key: string): string => {
    const parts = key.split("/");
    if (parts.some((part) => part === "" || part === "." || part === "..")) {
      throw new HttpError(400, "invalid_request", `not a blob key: ${key}`);
    }
    return join(dir, ...parts);
  };
  let ignorePromise: Promise<void> | null = null;
  const createdDirs = new Set<string>();

  const ignoreSelf = (): Promise<void> => {
    if (ignorePromise !== null) return ignorePromise;
    ignorePromise = (async () => {
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, ".gitignore"),
        "# board-beads attachments: bytes stay out of git\n*\n",
        { flag: "w" },
      );
      createdDirs.add(dir);
    })().catch((err: unknown) => {
      ignorePromise = null;
      throw err;
    });
    return ignorePromise;
  };

  const ensureParentDir = async (parent: string): Promise<void> => {
    if (createdDirs.has(parent)) return;
    await mkdir(parent, { recursive: true });
    createdDirs.add(parent);
  };

  return {
    async put(key, data, contentType) {
      await ignoreSelf();
      const path = pathOf(key);
      await ensureParentDir(dirname(path));
      await Promise.all([
        writeFile(path, data),
        writeFile(`${path}.type`, contentType),
      ]);
    },
    async get(key) {
      const path = pathOf(key);
      try {
        const [data, contentType] = await Promise.all([
          readFile(path),
          readFile(`${path}.type`, "utf8"),
        ]);
        return { data: new Uint8Array(data), contentType };
      } catch {
        return null;
      }
    },
    async head(key) {
      const path = pathOf(key);
      try {
        const info = await stat(path);
        return info.isFile() ? { size: info.size } : null;
      } catch {
        return null;
      }
    },
  };
}

/** Files in memory: gone with the process. For tests and throwaway boards. */
export function memoryBlobStore(): BlobStore {
  const files = new Map<string, { data: Uint8Array; contentType: string }>();
  return {
    put: async (key, data, contentType) => {
      files.set(key, { data: data.slice(), contentType });
    },
    get: async (key) => files.get(key) ?? null,
    head: async (key) => {
      const found = files.get(key);
      return found === undefined ? null : { size: found.data.byteLength };
    },
  };
}

export {
  type DirectUploadsOptions,
  type DirectUploadsResult,
  withDirectUploads,
} from "./files/direct-uploads.ts";

const dataKey = (id: string): string => `board/attachments/${id}`;
const metaKey = (id: string): string => `board/attachments/${id}.json`;
const ticketKey = (id: string): string => `board/uploads/${id}.json`;

/** An attachment ID as Board's protocol takes one. */
const ATTACHMENT_ID =
  /^(?:[A-Za-z0-9_-]{22}|att_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** 128 random bits, base64url, drawn again when they'd start with `-`, which a command line reads as a flag. */
function attachmentId(): string {
  for (;;) {
    const id = randomBytes(16).toString("base64url");
    if (!id.startsWith("-")) return id;
  }
}

/** Formatting characters a name can't hold: bidi overrides, zero-width, line and paragraph separators. */
const INVISIBLE = /[\p{Cf}\u2028\u2029]/u;

/** A file's name as the board stores it: its last path segment, no control characters, 255 at most. */
export function uploadName(name: string | null | undefined): string {
  const named =
    (name ?? "")
      .split(/[\\/]/)
      .pop()
      ?.replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 255) || "file";
  if (named.startsWith(".")) {
    throw new HttpError(
      400,
      "invalid_attachment",
      `attachment names can't start with a dot: ${JSON.stringify(named)}`,
    );
  }
  if (INVISIBLE.test(named)) {
    throw new HttpError(
      400,
      "invalid_attachment",
      `attachment names can't hold invisible formatting characters: ${JSON.stringify(named)}`,
    );
  }
  return named;
}

/** `image/png`, or `application/octet-stream` when the type isn't one. */
export function mediaType(type: string | null | undefined): string {
  const value = (type ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(
    value,
  ) && value.length <= 255
    ? value
    : "application/octet-stream";
}

/** What the store keeps beside an upload's bytes: the attachment, who sent it, and its digest. */
interface UploadRecord {
  attachment: Attachment;
  /** The principal that sent it, who reads it before any message carries it. */
  uploadedBy: string | null;
  sha256: string | null;
}

async function bytesOf(
  data: ReadableStream<Uint8Array> | Uint8Array,
): Promise<Uint8Array> {
  return data instanceof Uint8Array
    ? data
    : new Uint8Array(await new Response(data).arrayBuffer());
}

function decodeRecord(raw: unknown): UploadRecord | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return null;
  const row = raw as Record<string, unknown>;
  const { id, name, type, size } = row;
  if (
    typeof id !== "string" ||
    !ATTACHMENT_ID.test(id) ||
    typeof name !== "string" ||
    name === "" ||
    typeof type !== "string" ||
    type === "" ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0
  ) {
    return null;
  }
  return {
    attachment: { id, name, type, size },
    uploadedBy: typeof row.uploadedBy === "string" ? row.uploadedBy : null,
    sha256: typeof row.sha256 === "string" ? row.sha256 : null,
  };
}

const notFound = (id: string): HttpError =>
  new HttpError(404, "attachment_not_found", `no attachment: ${id}`);

const encode = (value: unknown): Uint8Array =>
  TEXT_ENCODER.encode(JSON.stringify(value));

/** Turns a write's attachment IDs into the files it carries, held to the caller's reach. */
export interface AttachmentResolver {
  /**
   * The files `ids` name, deduplicated, in order: each one the caller
   * uploaded or may read. Any other is 404 `attachment_not_found`; more
   * than a message carries is 400.
   */
  resolve(
    caller: Caller,
    ids: readonly string[] | undefined,
  ): Promise<Attachment[]>;
}

export type FileRouteTable = Pick<
  ProtocolMethods,
  "upload" | "attachment" | "uploadStart" | "uploadFinish"
>;

export interface FileRouteDeps {
  store: BoardStore;
  /** Where the bytes live. */
  blob: BlobStore;
}

export interface FileRoutes {
  routes: FileRouteTable;
  attachments: AttachmentResolver;
}

/** The board's own sync, importing in-process: its files may be larger. */
const ownSync = (caller: Caller): boolean =>
  "self" in caller && caller.origin.via?.kind === "engine";

export function createFileRoutes(deps: FileRouteDeps): FileRoutes {
  const { store, blob } = deps;
  const ns = store.codec.namespace;

  // UploadRecords are write-once immutable facts keyed by random 128-bit IDs.
  const recordCache = new Map<string, UploadRecord>();
  const cacheRecord = (id: string, record: UploadRecord): void => {
    if (recordCache.has(id)) {
      recordCache.delete(id);
    } else if (recordCache.size >= UPLOAD_RECORD_CACHE_MAX) {
      const oldest = recordCache.keys().next().value;
      if (oldest !== undefined) recordCache.delete(oldest);
    }
    recordCache.set(id, record);
  };

  const readRecord = async (id: string): Promise<UploadRecord | null> => {
    if (!ATTACHMENT_ID.test(id)) return null;
    const cached = recordCache.get(id);
    if (cached !== undefined) {
      recordCache.delete(id);
      recordCache.set(id, cached);
      return cached;
    }
    const found = await blob.get(metaKey(id));
    if (found === null) return null;
    try {
      const decoded = decodeRecord(
        JSON.parse(TEXT_DECODER.decode(await bytesOf(found.data))),
      );
      if (decoded !== null) cacheRecord(id, decoded);
      return decoded;
    } catch {
      return null;
    }
  };

  /**
   * Scans live messages carrying attachments or copied link files in parallel,
   * indexing `attachmentId -> channels` so multi-attachment resolution checks
   * readability without spawning 2*N sequential bd queries.
   */
  const loadCarriedChannelIndex = async (): Promise<
    Map<string, Set<string>>
  > => {
    const [attRows, linkRows] = await Promise.all([
      store.rows([
        "list",
        "--all",
        "--limit",
        "0",
        "--has-metadata-key",
        `${ns}.attachments`,
      ]),
      store.rows([
        "list",
        "--all",
        "--limit",
        "0",
        "--has-metadata-key",
        `${ns}.links`,
      ]),
    ]);
    const index = new Map<string, Set<string>>();
    const addChannel = (fileId: string, channel: string): void => {
      let set = index.get(fileId);
      if (set === undefined) {
        set = new Set<string>();
        index.set(fileId, set);
      }
      set.add(channel);
    };

    const seenIssues = new Set<string>();
    for (const row of [...attRows, ...linkRows]) {
      if (seenIssues.has(row.issue.id)) continue;
      seenIssues.add(row.issue.id);
      const decoded = store.codec.decode(row.issue.metadata);
      if (!decoded.ok || decoded.value.role !== "message") continue;
      const meta = decoded.value;
      if (meta.deleted) continue;
      for (const file of meta.attachments ?? []) {
        addChannel(file.id, meta.channel);
      }
      for (const link of meta.links ?? []) {
        for (const file of link.snapshot?.files ?? []) {
          if (file.attachment !== undefined) {
            addChannel(file.attachment.id, meta.channel);
          }
        }
      }
    }
    return index;
  };

  const isDirectlyReadable = (
    who: RouteCaller,
    record: UploadRecord,
  ): boolean =>
    who.access.readsAll ||
    (record.uploadedBy !== null && record.uploadedBy === who.principalId);

  /** Whether `who` may have the file: its own upload, or one a message it reads carries. */
  const readable = async (
    who: RouteCaller,
    record: UploadRecord,
  ): Promise<boolean> => {
    if (isDirectlyReadable(who, record)) return true;
    const index = await loadCarriedChannelIndex();
    const channels = index.get(record.attachment.id);
    if (channels === undefined) return false;
    for (const ch of channels) {
      if (who.access.readable(ch)) return true;
    }
    return false;
  };

  const ensureMayUpload = (who: RouteCaller): void => {
    if (!who.access.anywhere("post") && !who.access.anywhere("sync")) {
      throw new HttpError(
        403,
        "forbidden",
        "this token can't post anywhere, so it can't upload",
      );
    }
  };

  const attachments: AttachmentResolver = {
    async resolve(caller, ids) {
      const wanted = [...new Set(ids ?? [])];
      if (wanted.length === 0) return [];
      if (wanted.length > ATTACHMENTS_PER_MESSAGE_MAX) {
        throw new HttpError(
          400,
          "invalid_request",
          `attachments: a message carries at most ${ATTACHMENTS_PER_MESSAGE_MAX}`,
        );
      }
      const who = routeCallerOf(caller);
      const records = await Promise.all(wanted.map(readRecord));

      let carriedIndex: Map<string, Set<string>> | null = null;
      const out: Attachment[] = [];
      for (let i = 0; i < wanted.length; i += 1) {
        const id = wanted[i]!;
        const record = records[i] ?? null;
        if (record === null) throw notFound(id);
        if (!isDirectlyReadable(who, record)) {
          carriedIndex ??= await loadCarriedChannelIndex();
          const channels = carriedIndex.get(record.attachment.id);
          let allowed = false;
          if (channels !== undefined) {
            for (const ch of channels) {
              if (who.access.readable(ch)) {
                allowed = true;
                break;
              }
            }
          }
          if (!allowed) throw notFound(id);
        }
        out.push({ ...record.attachment });
      }
      return out;
    },
  };

  const routes: FileRouteTable = {
    /** Stores one file under a fresh ID, with its record beside it. */
    async upload(
      caller,
      input: Protocol["upload"]["input"],
    ): Promise<Protocol["upload"]["output"]> {
      const who = routeCallerOf(caller);
      ensureMayUpload(who);
      const max = ownSync(caller) ? IMPORT_BYTES_MAX : ATTACHMENT_BYTES_MAX;
      if (input.data.byteLength === 0) {
        throw new HttpError(400, "invalid_request", "the file is empty");
      }
      if (input.data.byteLength > max) {
        throw new HttpError(
          413,
          "too_large",
          `attachments are at most ${max / 1024 / 1024} MB`,
        );
      }
      const attachment: Attachment = {
        id: attachmentId(),
        name: uploadName(input.name),
        type: mediaType(input.type),
        size: input.data.byteLength,
      };
      const sha256 = createHash("sha256").update(input.data).digest("hex");
      const record: UploadRecord = {
        attachment,
        uploadedBy: who.principalId,
        sha256,
      };
      await Promise.all([
        blob.put(dataKey(attachment.id), input.data, attachment.type),
        blob.put(
          metaKey(attachment.id),
          encode({ ...attachment, uploadedBy: who.principalId, sha256 }),
          "application/json",
        ),
      ]);
      cacheRecord(attachment.id, record);
      return { attachment };
    },

    /** One file and its bytes, to its uploader or whoever reads a message carrying it. */
    async attachment(
      caller,
      { id },
    ): Promise<Protocol["attachment"]["output"]> {
      await store.ensureReady();
      const record = await readRecord(id);
      if (record === null) throw notFound(id);
      if (!(await readable(routeCallerOf(caller), record))) throw notFound(id);
      const found = await blob.get(dataKey(record.attachment.id));
      if (found === null) throw notFound(id);
      return { attachment: { ...record.attachment }, data: found.data };
    },

    /** A direct upload's ticket, from a store that signs one: 501 `no_direct_uploads` otherwise. */
    async uploadStart(
      caller,
      input,
    ): Promise<Protocol["uploadStart"]["output"]> {
      const who = routeCallerOf(caller);
      ensureMayUpload(who);
      if (blob.uploadUrl === undefined || blob.head === undefined) {
        throw new HttpError(
          501,
          "no_direct_uploads",
          `this board's blob store can't take direct uploads, so files are at most ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB`,
        );
      }
      if (input.size > DIRECT_UPLOAD_BYTES_MAX) {
        throw new HttpError(
          413,
          "too_large",
          `direct uploads are at most ${DIRECT_UPLOAD_BYTES_MAX / 1024 / 1024} MB`,
        );
      }
      const expires = new Date(Date.now() + DIRECT_UPLOAD_TTL_MS);
      const ticket = {
        id: attachmentId(),
        name: uploadName(input.name ?? null),
        type: mediaType(input.type ?? null),
        size: input.size,
        sha256: input.sha256 ?? null,
        uploadedBy: who.principalId,
        expiresAt: expires.toISOString(),
      };
      await blob.put(ticketKey(ticket.id), encode(ticket), "application/json");
      const signed = await blob.uploadUrl(dataKey(ticket.id), {
        contentType: ticket.type,
        maxBytes: ticket.size,
        expiresAt: expires,
      });
      return {
        id: ticket.id,
        url: signed.url,
        headers: { ...signed.headers, "content-type": ticket.type },
        expiresAt: ticket.expiresAt,
      };
    },

    /**
     * Records a direct upload once the store holds exactly the bytes its
     * start said: only its uploader finishes it, and finishing twice answers
     * the same attachment.
     */
    async uploadFinish(
      caller,
      { id },
    ): Promise<Protocol["uploadFinish"]["output"]> {
      const who = routeCallerOf(caller);
      const missing = (): HttpError =>
        new HttpError(404, "upload_not_found", `no upload: ${id}`);
      if (!ATTACHMENT_ID.test(id)) throw missing();
      const found = await blob.get(ticketKey(id));
      if (found === null) throw missing();
      let ticket: Record<string, unknown>;
      try {
        ticket = JSON.parse(
          TEXT_DECODER.decode(await bytesOf(found.data)),
        ) as Record<string, unknown>;
      } catch {
        throw missing();
      }
      if (ticket.uploadedBy !== who.principalId) throw missing();
      const done = await readRecord(id);
      if (done !== null) return { attachment: { ...done.attachment } };
      if (blob.head === undefined) {
        throw new HttpError(
          501,
          "no_direct_uploads",
          "this board's blob store can't take direct uploads",
        );
      }
      const stored = await blob.head(dataKey(id));
      if (stored === null) {
        throw new HttpError(
          409,
          "not_uploaded",
          `nothing's been uploaded for ${id} yet: PUT the file to its URL first`,
        );
      }
      if (stored.size !== ticket.size) {
        throw new HttpError(
          400,
          "size_mismatch",
          `the store has ${stored.size} bytes for ${id}, but its upload said ${String(ticket.size)}`,
        );
      }
      const attachment: Attachment = {
        id,
        name: typeof ticket.name === "string" ? ticket.name : "file",
        type:
          typeof ticket.type === "string"
            ? ticket.type
            : "application/octet-stream",
        size: stored.size,
      };
      const sha256 = typeof ticket.sha256 === "string" ? ticket.sha256 : null;
      await blob.put(
        metaKey(id),
        encode({
          ...attachment,
          uploadedBy: who.principalId,
          sha256,
        }),
        "application/json",
      );
      cacheRecord(id, {
        attachment,
        uploadedBy: who.principalId,
        sha256,
      });
      return { attachment };
    },
  };

  return { routes: guardBdRoutes(routes), attachments };
}
