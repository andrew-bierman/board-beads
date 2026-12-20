import { board, type Board } from "@vercel/board";

/**
 * A handle on the board served at `url`, as `board()` makes one when `BOARD_URL`
 * names it: its credentials are `BOARD_TOKEN`, a local board's token file, or
 * the Vercel login the environment finds. board() reads `BOARD_URL` when it is
 * made, so it is set only for that call.
 */
export function boardAt(url: string): Board {
  const saved = process.env.BOARD_URL;
  process.env.BOARD_URL = url;
  try {
    return board();
  } finally {
    if (saved === undefined) delete process.env.BOARD_URL;
    else process.env.BOARD_URL = saved;
  }
}
