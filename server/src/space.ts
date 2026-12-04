import fsp from 'node:fs/promises';

/**
 * How many bytes can still be written to `dir`, as far as can be told.
 *
 * statfs alone is not enough in a container: it reports the host's disk
 * (496 GB under `docker run --memory 2g`). On Cloud Run the writable
 * filesystem is not a disk at all but the instance's memory, so a file
 * written there is memory used, and the real bound is the container's
 * memory limit. Where the cgroup has one, the answer is the smaller of the
 * two: what statfs says, and the limit less what is in use.
 *
 * "In use" leaves out page cache the kernel can drop (file-backed memory that
 * is not shmem): writing to a real disk fills that cache, and counting it
 * would refuse uploads that fit. Files on tmpfs and Cloud Run's in-memory
 * filesystem are shmem, and are counted.
 *
 * Null if nothing can be read: the caller then has nothing to check against.
 */
export async function freeBytes(dir: string): Promise<number | null> {
  let free: number | null = null;
  try {
    const stats = await fsp.statfs(dir);
    free = stats.bavail * stats.bsize;
  } catch {
    /* a filesystem that cannot say */
  }
  const headroom = await memoryHeadroom();
  if (headroom === null) return free;
  return free === null ? headroom : Math.min(free, headroom);
}

/** No real limit is this large; cgroup v1 reports "unlimited" as about 2^63. */
const UNLIMITED = 2 ** 60;

/** The cgroup's memory limit less what it cannot give back, or null without a limit. */
async function memoryHeadroom(): Promise<number | null> {
  const read = (file: string) => fsp.readFile(file, 'utf8').then((t) => t.trim(), () => null);
  // cgroup v2, then v1. Neither (not Linux, or no memory controller): no bound.
  const v2 = await read('/sys/fs/cgroup/memory.max');
  const [limitText, usageText, statText] =
    v2 !== null
      ? [v2, await read('/sys/fs/cgroup/memory.current'), await read('/sys/fs/cgroup/memory.stat')]
      : [
          await read('/sys/fs/cgroup/memory/memory.limit_in_bytes'),
          await read('/sys/fs/cgroup/memory/memory.usage_in_bytes'),
          await read('/sys/fs/cgroup/memory/memory.stat'),
        ];
  if (limitText === null || usageText === null || limitText === 'max') return null;
  const limit = Number(limitText);
  const usage = Number(usageText);
  if (!Number.isFinite(limit) || limit >= UNLIMITED || !Number.isFinite(usage)) return null;

  // v2 names: file, shmem. v1 names: cache, shmem (or total_* for the tree).
  const stat = new Map<string, number>();
  for (const line of (statText ?? '').split('\n')) {
    const [key, value] = line.split(' ');
    if (key && value !== undefined) stat.set(key, Number(value));
  }
  const file = stat.get('file') ?? stat.get('cache') ?? 0;
  const shmem = stat.get('shmem') ?? 0;
  const droppable = Math.max(0, file - shmem);
  return Math.max(0, limit - Math.max(0, usage - droppable));
}
