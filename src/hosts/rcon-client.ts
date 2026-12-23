/**
 * Shared rcon-srcds wrapper used by every host that supports
 * `executeRawCommand` over the Minecraft console protocol.
 *
 * Owns the underlying `Rcon` instance + auth + execute path. The
 * `destroy()` method uses `rcon.connection.destroy()` SYNCHRONOUSLY
 * (NOT `await rcon.disconnect()`) because `disconnect()` waits for the
 * socket's `close` event, which never fires when a request is in
 * flight as the JVM dies — the await would hang forever.
 *
 * Lifecycle for hosts that own the server lifecycle (integrated):
 *   1. Spawn the JVM.
 *   2. Wait for "Done (" + "RCON running on 0.0.0.0:PORT".
 *   3. `await rcon.authenticate(password)`.
 *   4. Use `rcon.execute(command)` for every console command.
 *   5. `rcon.destroy()` on shutdown.
 *
 * Lifecycle for hosts that don't own the server (ssh/ftp):
 *   1. Open the rcon-srcds client whenever `connect()` runs.
 *   2. Authenticate.
 *   3. Reconnect automatically on an unexpected socket close, up to
 *      `MAX_RECONNECT_ATTEMPTS` times; if every attempt fails, fire the
 *      `onClose` liveness handler so the host can assume it's broken.
 */

import RconImport from 'rcon-srcds'
const Rcon = RconImport.default as unknown as new (opts: { host: string; port: number }) => {
  authenticate(password: string): Promise<boolean>
  execute(command: string): Promise<string | unknown>
  disconnect(): Promise<void>
  connection: import('node:net').Socket
}
type RconInstance = InstanceType<typeof Rcon>

import { HostAuthError } from './errors.js'
import type { DaemonLogger } from '../commands/connect/logger.js'

export const MAX_RECONNECT_ATTEMPTS = 3

const RECONNECT_BACKOFF_MS = [500, 1500] as const

const AUTH_TIMEOUT_MS = 5_000

export interface RconClientOptions {
  host: string
  port: number
  password: string
  logger?: Pick<DaemonLogger, 'debug' | 'info' | 'warn' | 'error'>
}

export interface RconLivenessHandlers {
  /**
   * Fired only after every reconnect attempt has failed.
   */
  onClose?: (reason: string) => void
  onError?: (err: Error) => void
  onReconnect?: (attempt: number) => void
}

export class RconClient {
  private rcon: RconInstance | null = null
  /** True when `authenticate` has succeeded and the socket is still live. */
  private connected = false
  /** Permanent teardown set by `destroy()`; disables all reconnection. */
  private disposed = false
  /** Set once all reconnect attempts have failed; no further retries. */
  private gaveUp = false
  /** Set by callers (e.g. integrated.stopServer) before triggering an
   *  intentional teardown so the socket close event doesn't trip the
   *  reconnect path. */
  public closeExpected = false

  private liveness: RconLivenessHandlers = {}
  /** The in-flight reconnect loop, shared by socket-close recovery and
   *  any `execute()` that arrives while disconnected. */
  private reconnectPromise: Promise<boolean> | null = null

  private readonly opts: RconClientOptions
  private readonly logger: RconClientOptions['logger']

  constructor(opts: RconClientOptions) {
    this.opts = opts
    this.logger = opts.logger
  }

  private target(): string {
    return `${this.opts.host}:${this.opts.port}`
  }

  private debug(message: string, ...extra: unknown[]): void {
    this.logger?.debug(`[rcon ${this.target()}] ${message}`, ...extra)
  }

  private info(message: string, ...extra: unknown[]): void {
    this.logger?.info(`[rcon ${this.target()}] ${message}`, ...extra)
  }

  private warn(message: string, ...extra: unknown[]): void {
    this.logger?.warn(`[rcon ${this.target()}] ${message}`, ...extra)
  }

  /** Open the socket and authenticate. Throws {@link HostAuthError} on
   *  bad password or transport error. Resets the give-up state so a
   *  manual (re)connect can recover a client that previously gave up. */
  async authenticate(): Promise<void> {
    if (this.disposed) throw new HostAuthError('RCON client has been disposed')
    this.gaveUp = false
    this.debug('authenticating')
    try {
      await this.openSocket()
      this.info('authenticated')
    } catch (err) {
      this.connected = false
      this.rcon = null
      const message = err instanceof Error ? err.message : String(err)
      this.warn(`authenticate failed: ${message}`)
      if (err instanceof HostAuthError) throw err
      throw new HostAuthError(message || 'RCON authentication failed')
    }
  }

  isConnected(): boolean {
    return this.connected
  }

  /**
   * Run a console command. Returns the server's response string, or
   * `''` when the underlying `Rcon.execute` resolved without text.
   *
   * If the socket is down, this drives the reconnect loop to
   * completion first (up to {@link MAX_RECONNECT_ATTEMPTS} attempts).
   * It only throws once reconnection has been given up on, so a single
   * transient drop doesn't surface as a failed command.
   */
  async execute(command: string): Promise<string> {
    if (this.disposed) throw new Error('RCON client has been disposed')
    if (!this.rcon || !this.connected) {
      this.debug('execute requested while disconnected — reconnecting first')
      const recovered = await this.triggerReconnect('execute')
      if (!recovered || !this.rcon || !this.connected) {
        throw new Error(
          this.gaveUp
            ? `RCON connection lost (gave up after ${MAX_RECONNECT_ATTEMPTS} reconnect attempts)`
            : 'RCON is not connected',
        )
      }
    }
    const out = await this.rcon.execute(command)
    return typeof out === 'string' ? out : ''
  }

  /**
   * Synchronous socket teardown. Idempotent — safe to call from any
   * shutdown path. Does NOT block; the next `authenticate()` will
   * build a fresh socket. Disables reconnection permanently.
   */
  destroy(): void {
    this.disposed = true
    this.connected = false
    const rcon = this.rcon
    this.rcon = null
    if (!rcon) return
    try {
      rcon.connection?.destroy()
    } catch {
      // ignore
    }
  }

  /**
   * Register callbacks for connection-liveness events. Handlers are
   * stored and read at event time, so this can be called before or
   * after `authenticate()`.
   */
  installLivenessHandlers(opts: RconLivenessHandlers): void {
    this.liveness = { ...this.liveness, ...opts }
  }

  private async openSocket(): Promise<void> {
    this.connected = false
    const previous = this.rcon
    this.rcon = null
    if (previous) {
      try { previous.connection?.destroy() } catch {}
    }

    const rcon = new Rcon({ host: this.opts.host, port: this.opts.port })
    try {
      const ok = await this.withTimeout(
        rcon.authenticate(this.opts.password),
        AUTH_TIMEOUT_MS,
        'authenticate',
      )
      if (!ok) throw new HostAuthError('RCON authentication failed')
    } catch (err) {
      try { rcon.connection?.destroy() } catch {}
      throw err
    }

    this.rcon = rcon
    this.connected = true
    this.attachSocketHandlers(rcon)
  }

  private attachSocketHandlers(rcon: RconInstance): void {
    rcon.connection.once('close', () => {
      if (this.rcon !== rcon) {
        this.debug('stale socket closed (ignored)')
        return
      }
      const expected = this.closeExpected
      this.closeExpected = false
      this.connected = false
      this.debug(expected ? 'socket closed (expected)' : 'socket closed unexpectedly')
      if (expected || this.disposed) return
      void this.triggerReconnect('socket closed unexpectedly')
    })

    rcon.connection.once('error', (err: Error) => {
      if (this.rcon !== rcon) return
      this.debug(`socket error: ${err.message}`)
      this.liveness.onError?.(err)
      if (!this.closeExpected && !this.disposed) {
        void this.triggerReconnect(`socket error: ${err.message}`)
      }
    })
  }

  private triggerReconnect(reason: string): Promise<boolean> {
    if (this.connected && this.rcon) return Promise.resolve(true)
    if (this.reconnectPromise) return this.reconnectPromise
    if (this.disposed || this.gaveUp) return Promise.resolve(false)

    this.debug(`reconnect triggered (${reason})`)
    this.reconnectPromise = this.runReconnectLoop()
      .finally(() => { this.reconnectPromise = null })
    return this.reconnectPromise
  }

  private async runReconnectLoop(): Promise<boolean> {
    for (let attempt = 1; attempt <= MAX_RECONNECT_ATTEMPTS; attempt++) {
      if (this.disposed || this.gaveUp) return false
      if (attempt > 1) {
        const delay = RECONNECT_BACKOFF_MS[Math.min(attempt - 2, RECONNECT_BACKOFF_MS.length - 1)]
        this.debug(`waiting ${delay}ms before reconnect attempt ${attempt}/${MAX_RECONNECT_ATTEMPTS}`)
        await sleep(delay)
        if (this.disposed || this.gaveUp) return false
      }

      this.debug(`reconnect attempt ${attempt}/${MAX_RECONNECT_ATTEMPTS}`)
      try {
        await this.openSocket()
        this.info(`reconnected after ${attempt} attempt(s)`)
        this.liveness.onReconnect?.(attempt)
        return true
      } catch (err) {
        this.connected = false
        this.rcon = null
        const message = err instanceof Error ? err.message : String(err)
        this.warn(`reconnect attempt ${attempt}/${MAX_RECONNECT_ATTEMPTS} failed: ${message}`)
      }
    }

    this.giveUp('reconnect attempts exhausted')
    return false
  }

  private giveUp(reason: string): void {
    if (this.gaveUp) return
    this.gaveUp = true
    this.connected = false
    const message = `gave up after ${MAX_RECONNECT_ATTEMPTS} reconnect attempts (${reason})`
    this.warn(`${message} — assuming the connection is gone`)
    this.liveness.onClose?.(`RCON ${message}`)
  }

  private withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
      timer.unref?.()
      promise.then(
        (value) => { clearTimeout(timer); resolve(value) },
        (err) => { clearTimeout(timer); reject(err) },
      )
    })
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}
