/**
 * Shared RCON attach helper.
 *
 * ssh and ftp both expose `executeRawCommand` over a `RconClient`
 * opened during `connect()`. The protocol-level bits are identical;
 * only the host string differs. This helper owns the duplicate.
 *
 * Reconnection is handled inside {@link RconClient}: a dropped socket
 * is retried up to `MAX_RECONNECT_ATTEMPTS` times before the host is
 * told the connection is gone.
 */

import { Capability, type DaemonLogger } from '../types.js'
import { RconClient } from '../rcon-client.js'

/**
 * Open an RCON client (if `cfg` has `enabled !== false` and a port +
 * password), authenticate, and on success notify the host via the
 * provided setters. On failure the host is notified to clear the
 * rcon field, and a diagnostic is logged. Failure is non-fatal —
 * file / log capabilities continue to work without RCON.
 *
 * `label` is the connection target for diagnostic logging ("ssh", "ftp", "integrated").
 *
 * Setter-based so the helper doesn't require public fields on every
 * host — the host's `rcon` and `capabilities` can stay private.
 */
export async function attachRconIfConfigured(
  cfg: { enabled?: boolean; port?: number; password?: string } | undefined,
  rconHost: string,
  label: string,
  logger: DaemonLogger,
  setters: {
    setRcon: (rcon: RconClient | null) => void
    addCapability: (cap: Capability) => void
  },
): Promise<void> {
  if (!cfg || cfg.enabled === false || !cfg.port || !cfg.password) return
  const rcon = new RconClient({
    host: rconHost,
    port: cfg.port,
    password: cfg.password,
    logger,
  })
  try {
    await rcon.authenticate()
    setters.setRcon(rcon)
    setters.addCapability(Capability.ExecuteRawCommand)
    setters.addCapability(Capability.ExecuteRawCommandHasResponse)
    rcon.installLivenessHandlers({
      onClose: (reason) => {
        logger.error(`[${label}] ${reason}`)
      },
      onReconnect: (attempt) => {
        logger.info(`[${label}] RCON reconnected after ${attempt} attempt(s)`)
      },
    })
  } catch (err) {
    setters.setRcon(null)
    logger.error(
      `[${label}] RCON authenticate failed (${err instanceof Error ? err.message : err}) — executeRawCommand disabled`,
    )
  }
}
