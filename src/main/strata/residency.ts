/** All OneCode Strata inference (including titles and compaction) shares a per-port
 * FIFO lease matching Strata's single-slot resident sequence. A cancelled waiter
 * cannot release the preceding owner's lease. */
const tails = new Map<number, Promise<void>>();

export async function withStrataLease<T>(port: number, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const previous = tails.get(port) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => held);
  tails.set(port, tail);
  let abort = () => {};
  try {
    await Promise.race([previous, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]);
    signal.throwIfAborted();
    return await work();
  } finally {
    signal.removeEventListener('abort', abort);
    release();
    void tail.then(() => { if (tails.get(port) === tail) tails.delete(port); });
  }
}
