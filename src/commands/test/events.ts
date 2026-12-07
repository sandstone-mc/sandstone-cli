import chalk from 'chalk-template'
import { formatSnbt } from 'sandstone/test'
import { formatDiagnostic, formatMs, formatTestResult } from './format.js'
import type {
  ErrorTrace,
  TestEvent,
  TestEventSink,
  TestLogExtra,
} from './types.js'
import { add } from 'src/utils/index.js'

/** Renders a log entry's extras: `ext:` followed by one `- name: value` each. */
export function formatLogExtras(extras: TestLogExtra[], keyword: string): string {
  const pad = ' '.repeat(Math.max(0, keyword.length - 'ext'.length))
  const bulletPad = pad + ' '
  const lines = [chalk`${pad}ext{gray :}`]

  for (const extra of extras) {
    const prefix = chalk`${bulletPad}{gray - }${extra.name}{gray :}`
    if (extra.type === 'data') {
      lines.push(chalk`${prefix} ${formatSnbt(extra.value)}{gray ,}`)
    } else {
      lines.push(chalk`${prefix} {greenBright ${extra.value}}{gray ,}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}

export function emitStatus(
  message: string,
  onEvent: TestEventSink,
  type?: string,
  fields?: Record<string, unknown>,
): void {
  onEvent({
    event: 'status',
    message,
    ...add({ type }),
    ...(fields ?? {}),
  } as TestEvent)
}

export function emitError(message: string, onEvent: TestEventSink): void {
  onEvent({ event: 'error', message })
}

export function renderTestEvent(event: TestEvent): string[] {
  switch (event.event) {
    case 'status': {
      const message = event.message
      const text = chalk`{cyan [test]} ${message}`
      return [text]
    }
    case 'error': {
      return [chalk`{red Error:} ${event.message}`]
    }
    case 'test_log': {
      const level = typeof event.level === 'string' ? event.level : 'info'
      const out = formatDiagnostic(
        typeof event.message === 'string' ? event.message : '',
        [
          ...(event.server_trace !== undefined ? [event.server_trace as ErrorTrace] : []),
          ...(event.build_trace !== undefined ? [event.build_trace as ErrorTrace] : []),
        ],
        {
          keyword: level,
          keywordColor: level === 'warning' ? 'yellow' : level === 'info' ? 'white' : 'red',
          ...add({ extra: event.extras?.length ? formatLogExtras(event.extras, level) : undefined }),
        },
      )
      return [out]
    }
    case 'test_result': {
      const line = '\n' + formatTestResult(
        event.name,
        event.passed,
        event.optional,
        event.ticks_elapsed || null,
        event.description
      )
      if (event.error !== undefined) {
        const trace: ErrorTrace[] = []
        if (event.error.server_trace !== undefined) trace.push(event.error.server_trace as ErrorTrace)
        if (event.error.build_trace !== undefined) trace.push(event.error.build_trace as ErrorTrace)
        const diag = formatDiagnostic(
          event.error.message,
          trace,
          {
            keyword: 'error',
            keywordColor: 'red',
            position: event.error.position,
            footer: line,
          },
        )
        return [diag]
      }
      return [line]
    }
    case 'server_log': {
      const level = event.level
      let levelColor: string | undefined
      if (level === 'warning') levelColor = 'yellow'
      else if (level === 'error') levelColor = 'red'
      const prefix = level !== undefined && level !== 'info'
        ? chalk`{${levelColor} ${level}}{gray :} `
        : ''
      return [chalk`{cyan [connect]} ${prefix}${event.line}`]
    }
    case 'summary': {
      const lines: string[] = []
      const fail = event.fail
      const pass = event.pass
      const total = event.total
      const fileCount = event.file_count
      lines.push(
        chalk`\n {green ${pass} pass}`,
        chalk`\n {${fail === 0 ? 'gray' : 'red'} ${fail} fail}`,
        chalk`\nRan ${total} test${total === 1 ? '' : 's'} across ${fileCount} file${fileCount === 1 ? '' : 's'}. {gray [${formatMs(event.elapsed_ms)}]}`,
      )
      return lines
    }
  }
}