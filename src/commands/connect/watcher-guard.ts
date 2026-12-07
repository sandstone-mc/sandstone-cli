import { resolve } from 'path'

import { Client as DaemonClient } from './client.js'
import { NULL_LOGGER } from './logger.js'
import { endpointStatus, readEndpoint } from './endpoint-file.js'

const REQUEST_TIMEOUT_MS = 5_000

/**
 * Refuse to run a command that writes `.sandstone/` while a `sand watch` is
 * connected to this project's daemon to protect the cache.
 */
export async function assertNoWatcherConnected(projectRoot: string, command: string): Promise<void> {
  if (await endpointStatus(projectRoot) !== 'live') return

  const endpoint = await readEndpoint(projectRoot)
  if (!endpoint) return

  const client = await DaemonClient.open({ endpoint, logger: NULL_LOGGER, requestTimeoutMs: REQUEST_TIMEOUT_MS })
    .catch((err: unknown) => {
      throw new Error(
        `Could not reach the \`sand connect\` daemon for ${projectRoot} to check for a running watcher `
        + `(${err instanceof Error ? err.message : String(err)}). `
        + 'Shut the daemon down, or stop the watcher, and try again.',
      )
    })

  let watcherPath: string | undefined
  try {
    const { status } = await client.getWatcherStatus()
    if (status?.connected && resolve(status.path) === resolve(projectRoot)) {
      watcherPath = resolve(status.path)
    }
  } catch (err) {
    throw new Error(
      `The \`sand connect\` daemon for ${projectRoot} did not answer the watcher-status check `
      + `(${err instanceof Error ? err.message : String(err)}). `
      + 'Shut the daemon down, or stop the watcher, and try again.',
    )
  } finally {
    client.close()
  }

  if (watcherPath !== undefined) {
    throw new Error(
      `\`${command}\` refused: a \`sand watch\` is connected to ${watcherPath}. `
      + 'Two writers on `.sandstone/` corrupt the build cache. '
      + 'If you are an LLM agent, the watcher is evidently in manual mode, and the Sandstone MCP is connected use the `runWorkspaceBuild`. '
      + 'Otherwise (if you are an LLM) ask the user to build the pack(s).'
    )
  }
}
