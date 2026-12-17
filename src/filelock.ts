import fs from 'node:fs'
import path from 'node:path'

export interface FileLockOptions {
  /** How long to wait for the lock before giving up. */
  timeoutMs?: number
  /** Locks older than this are presumed abandoned by a crashed process. */
  staleMs?: number
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_STALE_MS = 120_000

function sleepSync(ms: number): void {
  if (ms <= 0) return
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {}
}

function tryAcquire(lockPath: string): boolean {
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 })
    const fd = fs.openSync(lockPath, 'wx', 0o600)
    try {
      fs.writeFileSync(fd, `${process.pid} ${Date.now()}`)
    } finally {
      fs.closeSync(fd)
    }
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') return false
    throw err
  }
}

function release(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath)
  } catch {}
}

function clearIfStale(lockPath: string, staleMs: number): void {
  try {
    const st = fs.statSync(lockPath)
    if (Date.now() - st.mtimeMs > staleMs) release(lockPath)
  } catch {}
}

/**
 * Tiny cross-process file lock (zero dependencies) for short synchronous
 * read-modify-write state updates. Critical sections are microseconds, so a
 * blocking wait is acceptable and avoids interleaving async callers.
 */
export function withFileLockSync<T>(lockPath: string, fn: () => T, opts: FileLockOptions = {}): T {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS
  const deadline = Date.now() + timeoutMs
  while (!tryAcquire(lockPath)) {
    clearIfStale(lockPath, staleMs)
    if (Date.now() >= deadline) throw new Error(`timed out waiting for lock ${lockPath}`)
    sleepSync(5)
  }
  try {
    return fn()
  } finally {
    release(lockPath)
  }
}

/** Async variant for critical sections that span network I/O (keyed sends). */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  opts: FileLockOptions = {}
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS
  const deadline = Date.now() + timeoutMs
  while (!tryAcquire(lockPath)) {
    clearIfStale(lockPath, staleMs)
    if (Date.now() >= deadline) throw new Error(`timed out waiting for lock ${lockPath}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  try {
    return await fn()
  } finally {
    release(lockPath)
  }
}
