import { describe, expect, test } from "bun:test";
import type { SelfCaller } from "@vercel/board";
import { createMetadataCodec, initialMessageMeta } from "../model/metadata.ts";
import { createFileRoutes, memoryBlobStore, type BlobStore } from "./files.ts";
import type { BoardStore, IssueRow } from "./threads.ts";

describe("file routes UploadRecord caching and batched carried readability", () => {
  const signal = new AbortController().signal;
  const uploader: SelfCaller = { self: "alice", origin: {} };
  const reader: SelfCaller = {
    self: "bob",
    can: "shared=read,post",
    origin: {},
  };

  test("caches immutable UploadRecords across resolve/download and batches carried scans across multi-file resolve", async () => {
    const codec = createMetadataCodec();
    const innerBlob = memoryBlobStore();
    let metaGets = 0;
    let dataPuts = 0;
    let metaPuts = 0;
    const trackedBlob: BlobStore = {
      async put(key, data, contentType) {
        if (key.endsWith(".json")) metaPuts += 1;
        else dataPuts += 1;
        return innerBlob.put(key, data, contentType);
      },
      async get(key) {
        if (key.endsWith(".json")) metaGets += 1;
        return innerBlob.get(key);
      },
    };

    const carriedIds: string[] = [];
    let storeRowsCalls = 0;
    const fakeStore = {
      codec,
      ensureReady: async () => undefined,
      rows: async (args: string[]): Promise<IssueRow[]> => {
        storeRowsCalls += 1;
        if (!args.includes("bb.attachments")) return [];
        const meta = initialMessageMeta({
          channel: "shared",
          thread: "bd-1",
          client: null,
          noSync: false,
          attachments: carriedIds.map((id, idx) => ({
            id,
            name: `f${idx}.txt`,
            type: "text/plain",
            size: 5,
          })),
        });
        const encoded = codec.encodeMessage(meta);
        if (!encoded.ok) throw new Error("encode failed");
        return [
          {
            issue: {
              id: "bd-1",
              title: "shared files",
              description: "here",
              status: "open",
              created_at: "2026-12-29T00:00:00Z",
              updated_at: "2026-12-29T00:00:00Z",
              created_by: "alice",
              metadata: { ...encoded.value, "bb.seq": 1 },
            },
            labels: ["bb.channel=shared"],
            seq: 1,
            assignee: null,
          },
        ];
      },
    } as unknown as BoardStore;

    const { routes, attachments } = createFileRoutes({
      store: fakeStore,
      blob: trackedBlob,
    });

    // Upload 4 files as alice
    const uploaded = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        routes.upload(
          uploader,
          {
            data: new TextEncoder().encode(`body-${n}`),
            name: `doc-${n}.txt`,
            type: "text/plain",
          },
          signal,
        ),
      ),
    );
    expect(dataPuts).toBe(4);
    expect(metaPuts).toBe(4);
    const ids = uploaded.map((u) => u.attachment.id);
    carriedIds.push(...ids);

    // Resolving & downloading warm uploads hits in-memory UploadRecord cache (0 metadata blob reads!)
    const resolvedOwn = await attachments.resolve(uploader, ids);
    expect(resolvedOwn).toHaveLength(4);
    await routes.attachment(uploader, { id: ids[0]! }, signal);
    expect(metaGets).toBe(0);
    expect(storeRowsCalls).toBe(0);

    // Narrowed reader resolving all 4 carried attachments runs ONE parallel pair of store.rows
    // reads (2 calls total instead of 2 * 4 = 8 sequential bd spawns) and still 0 metadata blob reads
    const resolvedReader = await attachments.resolve(reader, ids);
    expect(resolvedReader.map((a) => a.id)).toEqual(ids);
    expect(metaGets).toBe(0);
    expect(storeRowsCalls).toBe(2);
  });
});
