import type { WidgetAnnotation } from './protocol'

/** Shortens an absolute source file path relative to the workspace root when possible. */
export function shortenFilePath(filePath: string, workspacePath?: string | null): string {
  const cleaned = filePath.startsWith('file://') ? decodeURIComponent(filePath.slice('file://'.length)) : filePath
  if (workspacePath) {
    const normalizedRoot = workspacePath.endsWith('/') ? workspacePath : `${workspacePath}/`
    if (cleaned.startsWith(normalizedRoot)) {
      return cleaned.slice(normalizedRoot.length)
    }
  }
  const libIndex = cleaned.indexOf('/lib/')
  if (libIndex >= 0) {
    return cleaned.slice(libIndex + 1)
  }
  const packagesIndex = cleaned.indexOf('/packages/')
  if (packagesIndex >= 0) {
    return cleaned.slice(packagesIndex + 1)
  }
  return cleaned
}

/** Formats widget annotations into a structured Markdown payload for AI coding agents. */
export function formatFlutterFeedbackMarkdown(
  annotations: readonly WidgetAnnotation[],
  workspacePath?: string | null
): string {
  if (annotations.length === 0) {
    return ''
  }

  const lines: string[] = ['## Flutter Design Feedback', '']

  annotations.forEach((item, index) => {
    const preview = item.textPreview?.trim()
    const titleSuffix = preview ? ` "${preview.slice(0, 60)}"` : ''
    lines.push(`### ${index + 1}. ${item.widgetName}${titleSuffix}`)
    lines.push(`**Intent:** ${item.intent}`)

    if (item.location) {
      const displayPath = shortenFilePath(item.location.file, workspacePath)
      lines.push(`**Source:** \`${displayPath}:${item.location.line}:${item.location.column}\``)
    }

    if (item.widgetPath.length > 0) {
      lines.push(`**Widget Tree:** \`${item.widgetPath.join(' > ')}\``)
    }

    if (preview) {
      lines.push(`**Text:** "${preview}"`)
    }

    const feedback = item.feedback.trim()
    lines.push(`**Feedback:** ${feedback || '(no comment)'}`)
    lines.push('')
  })

  return lines.join('\n').trim()
}
