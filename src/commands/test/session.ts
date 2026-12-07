import * as path from 'path'
import chalk from 'chalk-template'
import { emitError, emitStatus } from './events.js'
import { parseFailureLog, parsePassLog, parseTestLogLine, type ParsedFailureLog } from './logParser.js'
import type { HostLogHandler, HostType, LogSubscription } from '../../hosts/types.js'
import type { ExecuteRawCommandResult } from '../connect/rpc.js'
import type {
  CollectionState,
  ErrorTrace,
  TestEvent,
  TestEventSink,
  TestEntry,
  TestsManifest,
  ThrowableEntry,
} from './types.js'
import { add } from 'src/utils/index.js'

const TRIGGER_PREFIX = 'Running test environment'
const COMPLETE_PREFIX = 'Game Test complete!'
const LOG_PREFIX_RE = /^\[\d{2}:\d{2}:\d{2}\] \[([^\]]+)\/(\w+)\]: (.*)$/
const RCON_START_ECHO_RE =
  /^System chat: \[Rcon: Starting environment [a-z0-9\-_]+:[a-z0-9\-_]+ batch \d+\]$/

export interface TestSession {
  attachLog(handler: HostLogHandler): Promise<LogSubscription>
  executeRawCommand(): Promise<string | ExecuteRawCommandResult | undefined>
  cleanup(): Promise<void>
}

export async function runSession(
  session: TestSession,
  manifest: TestsManifest,
  onEvent: TestEventSink,
  hostType: HostType,
  projectRoot: string,
  outputDir: string,
  signal?: AbortSignal,
): Promise<number> {
  const startMs = Date.now()
  const state: CollectionState = {
    collecting: false,
    failed: new Set<string>(),
    seen: new Set<string>(),
  }

  let resolveComplete!: () => void
  let rejectAborted!: (err: Error) => void
  const completed = new Promise<void>((resolve, reject) => {
    resolveComplete = resolve
    rejectAborted = reject
  })
  if (signal !== undefined) {
    if (signal.aborted) rejectAborted(new Error('aborted'))
    else signal.addEventListener('abort', () => rejectAborted(new Error('aborted')), { once: true })
  }

  const subscription = await session.attachLog((lines) => {
    if (signal?.aborted === true) return
    for (const entry of lines) {
      processLine(entry.line, state, manifest, onEvent, outputDir)
      if (entry.line.includes(COMPLETE_PREFIX) && !state.collecting) {
        resolveComplete()
      }
    }
  })
  emitStatus(chalk`Running tests...`, onEvent, 'tests_running')
  const cmdPromise = session.executeRawCommand().catch(() => undefined)

  let exitCode = 0
  try {
    await completed
    printSummary(state, manifest, Date.now() - startMs, onEvent)
    exitCode = state.failed.size > 0 ? 1 : 0
    await cmdPromise.catch(() => {})
  } catch (err) {
    if (signal?.aborted === true) {
      emitStatus('Tests cancelled by user', onEvent, 'tests_cancelled')
      exitCode = 130
    } else {
      emitError(err instanceof Error ? err.message : String(err), onEvent)
      exitCode = 1
    }
  } finally {
    await subscription.unattach().catch(() => {})
    await session.cleanup()
  }
  return exitCode
}

function processLine(
  line: string,
  state: CollectionState,
  manifest: TestsManifest,
  onEvent: TestEventSink,
  outputDir: string,
): void {
  if (line.includes(TRIGGER_PREFIX)) {
    state.collecting = true
    return
  }
  if (line.includes(COMPLETE_PREFIX)) {
    state.collecting = false
    return
  }
  if (!state.collecting) return

  const parsed = parseFailureLog(line)
  if (parsed) {
    const entry = manifest.tests.find((t) => t.name === parsed.source)
    if (entry === undefined) return
    const optional = entry.optional === true
    const { description } = entry
    if (!optional) {
      state.failed.add(parsed.source)
    }
    state.seen.add(parsed.source)
    const throwableKey = findThrowableKey(parsed, manifest.throwables)
    const throwable = throwableKey !== undefined ? manifest.throwables[throwableKey] : undefined
    const [namespace, id] = parsed.source.split(':')
    const anonymous = parsed.line === 0
    const serverTrace = {
      blame: anonymous ? '<anonymous>' : 'fail',
      file: path.join(outputDir, 'data', namespace, 'test', `${id.replaceAll('/', path.sep)}.mcfunction`),
      line: parsed.line || 1,
      column: 0,
    }
    const buildTrace = buildTraceFromFailure(throwable, entry)

    onEvent({
      event: 'test_result',
      name: parsed.source,
      ...add({ description }),
      passed: optional,
      optional,
      ticks_elapsed: parsed.tick ?? 0,
      error: {
        message: parsed.message,
        position: [parsed.x, parsed.y, parsed.z],
        server_trace: serverTrace,
        ...(buildTrace !== undefined ? { build_trace: buildTrace } : {}),
      },
    })
    return
  }

  const passParsed = parsePassLog(line)
  if (passParsed !== null) {
    const entry = manifest.tests.find((t) => t.name === passParsed.source)
    if (entry === undefined) return
    const { description, sourceFile, optional } = entry
    state.seen.add(passParsed.source)
    onEvent({
      event: 'test_result',
      name: passParsed.source,
      ...add({ description }),
      passed: true,
      optional: optional === true,
      ticks_elapsed: passParsed.tick,
      ...add({ source_file: sourceFile }),
    })
    return
  }

  const logParsed = parseTestLogLine(line)
  if (logParsed !== null) {
    const { source, payload, values } = logParsed
    const traceId = payload.trace
    const entry = traceId !== undefined ? manifest.log_traces[traceId as `${number}`] : undefined
    const extras = (payload.extras ?? []).map((extra, index) => ({
      ...extra,
      value: values[index] ?? '',
    }))
    onEvent({
      event: 'test_log',
      message: payload.message,
      level: typeof payload.level === 'string' ? payload.level : 'info',
      test: source,
      ...(traceId !== undefined ? { trace: traceId } : {}),
      ...(entry?.server_trace !== undefined ? { server_trace: entry.server_trace } : {}),
      ...(entry?.build_trace !== undefined ? { build_trace: entry.build_trace } : {}),
      ...(extras.length > 0 ? { extras } : {}),
    })
    return
  }

  const parsedPrefix = line.match(LOG_PREFIX_RE)
  const content = parsedPrefix ? parsedPrefix[3] : line
  if (RCON_START_ECHO_RE.test(content)) return
  const event: TestEvent = {
    event: 'server_log',
    line: content,
    ...(parsedPrefix !== null ? {
      source: parsedPrefix[1]!,
      level: parsedPrefix[2] === 'WARN' ? 'warning' : parsedPrefix[2]!.toLowerCase(),
    } : {}),
  }
  onEvent(event)
}

function findThrowableKey(
  failure: ParsedFailureLog,
  throwables: Record<string, ThrowableEntry>,
): string | undefined {
  const prefix = `${failure.source}@`
  const suffix = `:${failure.line}`
  for (const key of Object.keys(throwables)) {
    if (key.startsWith(prefix) && key.endsWith(suffix)) return key
  }
  return undefined
}

function buildTraceFromFailure(
  throwable: ThrowableEntry | undefined,
  entry: TestEntry,
): ErrorTrace | undefined {
  if (throwable?.trace?.file !== undefined) {
    return {
      blame: 'Test#create',
      file: throwable.trace.file,
      line: throwable.trace.line ?? 1,
      column: throwable.trace.column ?? 0,
    }
  }
  if (entry.sourceFile === undefined) return undefined
  return {
    blame: 'Test#create',
    file: entry.sourceFile,
    line: entry.sourceLine!,
    column: entry.sourceColumn!,
  }
}

function printSummary(
  state: CollectionState,
  manifest: TestsManifest,
  elapsedMs: number,
  onEvent: TestEventSink,
): void {
  let requiredCount = 0
  let optionalCount = 0
  for (const t of manifest.tests) {
    if (t.optional === true) optionalCount++
    else requiredCount++
  }

  for (const test of manifest.tests) {
    const { name, description, optional, sourceFile, sourceLine, sourceColumn } = test
    if (state.seen.has(name)) continue
    state.failed.add(name)
    onEvent({
      event: 'test_result',
      name: name,
      ...add({ description}),
      passed: false,
      optional: optional === true,
      ticks_elapsed: 0,
      error: {
        message: 'Missing test result',
        position: [0, 0, 0],
        ...(sourceFile !== undefined ? {
          build_trace: {
            blame: 'Test#create',
            file: sourceFile,
            line: sourceLine ?? 1,
            column: sourceColumn ?? 0,
          },
        } : {}),
      },
      ...add({ source_file: sourceFile }),
    })
  }

  const total = manifest.tests.length
  const fail = state.failed.size
  const pass = total - fail

  onEvent({
    event: 'summary',
    total,
    pass,
    fail,
    required_count: requiredCount,
    optional_count: optionalCount,
    elapsed_ms: elapsedMs,
    file_count: manifest.tests.length,
  })
}