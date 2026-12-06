/**
 * Keep the screen awake for the length of the meeting.
 *
 * This is not a nicety. On iOS, Safari suspends the audio context when the
 * screen locks, and a phone left on a table locks after a minute. Without a
 * wake lock the app records the first sixty seconds of a ninety minute meeting
 * and nothing else.
 *
 * Wake Lock is supported in Safari 16.4+ and Chrome. Where it is missing, the
 * caller shows an instruction to turn off auto-lock instead -- the app must not
 * pretend it is safe when it is not.
 *
 * The lock comes and goes: the browser drops it whenever the page is hidden,
 * and a battery saver can refuse it. `onChange` reports each change, so the
 * warning on screen follows what is really held, and a refused lock is asked
 * for again.
 */

/** How long to wait before asking again after a refusal. */
const RETRY_MS = 15_000;

export class ScreenLockGuard {
  private sentinel: WakeLockSentinel | null = null;
  private released = false;
  private retryTimer: number | undefined;
  private listening = false;
  private readonly onChange: (held: boolean) => void;

  constructor(onChange: (held: boolean) => void = () => {}) {
    this.onChange = onChange;
  }

  private onVisibility = () => {
    // The lock is dropped automatically whenever the page is hidden, so it has
    // to be retaken every time the user comes back to the app.
    if (document.visibilityState === 'visible' && !this.released && !this.sentinel) {
      void this.acquire();
    }
  };

  static get supported(): boolean {
    return 'wakeLock' in navigator;
  }

  get held(): boolean {
    return this.sentinel !== null;
  }

  async acquire(): Promise<boolean> {
    if (!ScreenLockGuard.supported || this.released) return false;
    // Listen from the first attempt, not the first success: a lock refused at
    // the start is tried again each time the page comes back.
    if (!this.listening) {
      document.addEventListener('visibilitychange', this.onVisibility);
      this.listening = true;
    }
    window.clearTimeout(this.retryTimer);
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (this.released) {
        await sentinel.release().catch(() => {});
        return false;
      }
      this.sentinel = sentinel;
      sentinel.addEventListener('release', () => {
        if (this.sentinel !== sentinel) return;
        this.sentinel = null;
        this.onChange(false);
      });
      this.onChange(true);
      return true;
    } catch {
      // Denied, or the battery saver refused. Not fatal, but the caller warns,
      // and it is asked for again in a while.
      this.onChange(false);
      this.retryTimer = window.setTimeout(() => {
        if (document.visibilityState === 'visible' && !this.sentinel) void this.acquire();
      }, RETRY_MS);
      return false;
    }
  }

  async release(): Promise<void> {
    this.released = true;
    window.clearTimeout(this.retryTimer);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.listening = false;
    const sentinel = this.sentinel;
    this.sentinel = null;
    try {
      await sentinel?.release();
    } catch {
      /* already gone */
    }
  }
}

export const isIOS = (): boolean =>
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/** A phone (or tablet): something a call can take the microphone from. */
export const isPhone = (): boolean =>
  isIOS() || /Android|Mobile/i.test(navigator.userAgent);
