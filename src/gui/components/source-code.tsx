import { memo, useMemo } from "react"
import {
  languageForPath,
  syntaxTokenStyle,
  useSyntaxTokens,
} from "../lib/syntax-highlighter.ts"
import "./source-code.css"

export const SourceCode = memo(function SourceCode({
  code,
  path,
  offset = 1,
  wrap = false,
  highlightRange,
  className,
}: Readonly<{
  code: string
  path: string
  offset?: number
  wrap?: boolean
  highlightRange?: Readonly<{ startLine: number; endLine?: number }>
  className?: string
}>) {
  const language = languageForPath(path)
  const tokens = useSyntaxTokens(code, language)
  const lines = useMemo(() => code.split("\n"), [code])
  const highlightStart = highlightRange?.startLine
  const highlightEnd = highlightRange?.endLine ?? highlightStart
  return (
    <div
      className={`source-code${className ? ` ${className}` : ""}`}
      data-wrap={wrap}
      data-language={language ?? "text"}
    >
      <table
        aria-label={`Source code for ${path}`}
        className="source-code-table"
      >
        <tbody>
          {lines.map((line, index) => {
            const lineNumber = offset + index
            const isHighlighted =
              highlightStart !== undefined &&
              highlightEnd !== undefined &&
              lineNumber >= highlightStart &&
              lineNumber <= highlightEnd
            const highlighted = tokens?.[index]
            const content = line.endsWith("\r") ? line.slice(0, -1) : line
            // Preserve exact source, including CRLF and blank lines, even if a
            // grammar normalizes a character or returns a different line shape.
            const faithful =
              highlighted?.map((token) => token.content).join("") === content
            return (
              <tr
                // biome-ignore lint/suspicious/noArrayIndexKey: source lines are ordered positions
                key={index}
                className="source-code-line"
                data-line={lineNumber}
                data-highlighted={isHighlighted ? "true" : undefined}
              >
                <td className="source-code-number">{lineNumber}</td>
                <td className="source-code-content">
                  <code>
                    {faithful ? (
                      <>
                        {highlighted?.map((token) => (
                          <span
                            key={token.offset}
                            className="source-code-token"
                            style={syntaxTokenStyle(token)}
                          >
                            {token.content}
                          </span>
                        ))}
                        {line.slice(content.length)}
                      </>
                    ) : (
                      line
                    )}
                  </code>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
})
