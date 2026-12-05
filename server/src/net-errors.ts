/**
 * Reading why a request to the model failed when there is no HTTP status.
 *
 * The SDK rethrows fetch's error unchanged: a TypeError saying only "fetch
 * failed" or "terminated", with the reason as a code on its cause, sometimes a
 * level or two further down, or on an AggregateError (one error per address
 * tried) and the errors inside it.
 */

/**
 * Codes for a request that failed before any of it was sent: nothing reached
 * Google, so nothing can have been billed.
 */
const PRE_SEND_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
]);

/**
 * The system calls that come before a byte is sent. They are how a connect
 * timeout (ETIMEDOUT from 'connect') differs from a read timeout (ETIMEDOUT
 * from 'read'), which may come after the whole request went out.
 */
const PRE_SEND_SYSCALLS = new Set(['connect', 'getaddrinfo']);

/** The first string code on the error or anything it was caused by. */
export function networkCode(err: unknown): string | undefined {
  return findInCauses(err, (e) => {
    const { code } = e as { code?: unknown };
    return typeof code === 'string' ? code : undefined;
  });
}

/**
 * Whether the request provably never left this machine: a code above, or a
 * failed connect or address lookup, anywhere in the causes. Anything else (a
 * reset partway, a closed socket, a timeout waiting for the body) may have
 * come after the request was sent.
 */
export function isPreSend(err: unknown): boolean {
  return (
    findInCauses(err, (e) => {
      const { code, syscall } = e as { code?: unknown; syscall?: unknown };
      if (typeof code === 'string' && PRE_SEND_CODES.has(code)) return true;
      if (typeof syscall === 'string' && PRE_SEND_SYSCALLS.has(syscall)) return true;
      return undefined;
    }) ?? false
  );
}

/**
 * The first answer `look` gives for the error or anything it was caused by,
 * breadth first. Bounded in depth and in entries looked at, each looked at
 * once, so a cause that loops back or an AggregateError of thousands cannot
 * hang a decision; a getter that throws counts as nothing found.
 */
function findInCauses<T>(err: unknown, look: (e: object) => T | undefined): T | undefined {
  const MAX_DEPTH = 5;
  const MAX_ENTRIES = 50;
  try {
    const seen = new Set<object>();
    let level: unknown[] = [err];
    for (let depth = 0; depth < MAX_DEPTH && level.length > 0; depth++) {
      const next: unknown[] = [];
      for (const e of level) {
        if (e === null || typeof e !== 'object' || seen.has(e)) continue;
        if (seen.size >= MAX_ENTRIES) return undefined;
        seen.add(e);
        const found = look(e);
        if (found !== undefined) return found;
        const { cause, errors } = e as { cause?: unknown; errors?: unknown };
        if (cause !== undefined) next.push(cause);
        if (Array.isArray(errors)) {
          for (const inner of errors.slice(0, MAX_ENTRIES)) next.push(inner);
        }
      }
      level = next;
    }
  } catch {
    // A getter that throws: treat it as an error with nothing to read.
  }
  return undefined;
}
