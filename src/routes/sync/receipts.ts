import { HttpError, type ProtocolMethods } from "@vercel/board";
import { routeCallerOf } from "../../state/persisted.ts";
import { badRequest, needSyncRecords } from "./helpers.ts";
import type { SyncContext } from "./types.ts";

export function createSyncReceiptHandlers(
  ctx: SyncContext,
): Pick<
  ProtocolMethods,
  "syncReceipt" | "syncThread" | "syncFind" | "syncCopies"
> {
  const { store, state } = ctx;

  return {
    /** What sync did on a platform: a thread target, a copy, files, a failure. */
    async syncReceipt(caller, body) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      needSyncRecords(who, "record a receipt");
      const entry = await ctx.readableEntry(who, body.message);
      const boardThread = entry.meta.thread;

      if (body.kind === "thread") {
        const attached = await store.gate.run(
          `target:${boardThread}|${body.target}`,
          async () => {
            // A platform thread is one board thread's: a target that is a
            // thread claims it, so imports into it land here, and one
            // another thread holds is refused rather than taken over.
            if (body.targetKind === "thread") {
              const owner = await ctx.threadOfExternal(body.target);
              if (owner !== null && owner !== boardThread) {
                throw new HttpError(
                  409,
                  "already_synced",
                  `${body.target} is already synced with another thread`,
                );
              }
              if (owner === null) {
                await state.put("map", `thread:${body.target}`, {
                  sub: "thread",
                  externalThread: body.target,
                  boardThread,
                  owner: who.principalId,
                });
              }
            }
            const existing = (await ctx.targetsOf(boardThread)).some(
              (row) => row.target === body.target,
            );
            if (existing) return false;
            await state.put("target", `${boardThread}|${body.target}`, {
              boardThread,
              target: body.target,
              targetKind: body.targetKind,
              cause: body.cause,
              owner: who.principalId,
            });
            return true;
          },
        );
        return { ok: true, attached };
      }

      // message / files / failed: the target must already be the thread's.
      if (
        !(await ctx.targetsOf(boardThread)).some(
          (row) => row.target === body.target,
        )
      ) {
        throw badRequest(
          `${body.target} isn't one of this thread's targets`,
          "not_a_target",
        );
      }

      if (body.kind === "message") {
        // Its platform IDs must be no other message's.
        const clash = await ctx.messageOfExternal(
          body.external.thread,
          body.external.message,
        );
        if (clash !== null && clash !== body.message) {
          throw new HttpError(
            409,
            "already_synced",
            `${body.external.message} in ${body.external.thread} is already on the board`,
          );
        }
        await store.gate.run(`issue:${body.message}`, async () => {
          const current = await ctx.entryOf(body.message);
          if (current === null) {
            throw new HttpError(
              404,
              "message_not_found",
              `message not found: ${body.message}`,
            );
          }
          const external: Record<
            string,
            { thread: string; message: string | null }
          > = {
            ...current.meta.external,
            [body.target]: {
              thread: body.external.thread,
              message: body.external.message,
            },
          };
          await ctx.writeIssue(
            body.message,
            { ...current.meta, external },
            store.systemActor,
          );
        });
        await state.putAll("map", [
          {
            key: `message:${body.external.thread}|${body.external.message}`,
            data: {
              sub: "message",
              externalThread: body.external.thread,
              externalMessage: body.external.message,
              boardThread,
              boardMessage: body.message,
              owner: who.principalId,
            },
          },
          {
            key: `copy:${body.message}|${body.target}`,
            data: {
              sub: "copy",
              boardMessage: body.message,
              target: body.target,
              thread: body.external.thread,
              message: body.external.message,
              owner: who.principalId,
            },
          },
        ]);
        return { ok: true };
      }

      if (body.kind === "files") {
        await state.put("map", `files:${body.message}|${body.target}`, {
          boardMessage: body.message,
          target: body.target,
          files: body.files === null ? null : [...body.files],
          owner: who.principalId,
        });
        return { ok: true };
      }

      await state.put("map", `failed:${body.message}|${body.target}`, {
        boardMessage: body.message,
        target: body.target,
        error: body.error,
        owner: who.principalId,
      });
      return { ok: true };
    },

    /** A board thread's sync, by its key. */
    async syncThread(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const entry = await ctx.readableEntry(who, input.thread);
      const boardThread = entry.meta.thread;
      const external: Record<string, string> = {};
      const names: string[] = [];
      for (const row of await ctx.targetsOf(boardThread)) {
        const target = typeof row.target === "string" ? row.target : "";
        if (target === "") continue;
        names.push(target);
        if (row.targetKind === "thread") external[target] = target;
      }
      return {
        thread: boardThread,
        root: boardThread,
        channel: entry.meta.channel,
        targets: names,
        external,
      };
    },

    /** What platform IDs are on the board. */
    async syncFind(
      caller,
      input,
    ): Promise<{ thread: string | null; message: string | null }> {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      let thread: string | null = null;
      let message: string | null = null;
      if (input.post !== undefined) {
        message = await ctx.findByClientId(input.post);
      }
      if (input.thread !== undefined) {
        if (input.message !== undefined) {
          // One map list resolves both thread and message mappings together.
          const mapByKey = new Map(
            (await state.list("map")).map((row) => [row.key, row.data]),
          );
          const threadRec = mapByKey.get(`thread:${input.thread}`);
          thread =
            typeof threadRec?.boardThread === "string"
              ? threadRec.boardThread
              : null;
          if (thread !== null) {
            const msgRec = mapByKey.get(
              `message:${input.thread}|${input.message}`,
            );
            message =
              typeof msgRec?.boardMessage === "string"
                ? msgRec.boardMessage
                : null;
          }
        } else {
          thread = await ctx.threadOfExternal(input.thread);
        }
      }
      const toCheck = [message, thread].filter(
        (id): id is string => id !== null,
      );
      if (toCheck.length > 0) {
        const checked = await store.entriesByIds(toCheck);
        if (message !== null) {
          const entry = checked.get(message) ?? null;
          if (entry === null || !who.access.readable(entry.meta.channel)) {
            message = null;
          }
        }
        if (thread !== null) {
          const entry = checked.get(thread) ?? null;
          if (entry === null || !who.access.readable(entry.meta.channel)) {
            thread = null;
          }
        }
      }
      return { thread, message };
    },

    /** Messages' copies on platforms the caller's sync recorded. */
    async syncCopies(caller, input) {
      await store.ensureReady();
      const who = routeCallerOf(caller);
      const wanted = new Set(input.message);
      const copies: Record<
        string,
        Record<string, { thread: string; message: string }>
      > = {};
      if (wanted.size === 0) return { copies };
      for (const record of await state.list("map")) {
        if (record.data.sub !== "copy" || record.data.owner !== who.principalId)
          continue;
        const { boardMessage, target, thread, message } = record.data;
        if (
          typeof boardMessage !== "string" ||
          typeof target !== "string" ||
          typeof thread !== "string" ||
          typeof message !== "string" ||
          !wanted.has(boardMessage)
        ) {
          continue;
        }
        const slot = copies[boardMessage] ?? {};
        slot[target] = { thread, message };
        copies[boardMessage] = slot;
      }
      return { copies };
    },
  };
}
