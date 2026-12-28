import { useMemo } from "react"
import { encodeQrMatrix } from "../lib/qr-encoder.ts"

export function QrCodeSvg({
  value,
  size = 200,
  label,
}: Readonly<{
  value: string
  size?: number
  label: string
}>) {
  const encoded = useMemo(() => {
    try {
      const matrix = encodeQrMatrix(value)
      const quiet = 4
      const viewSize = matrix.size + quiet * 2
      const paths: string[] = []
      for (let r = 0; r < matrix.size; r++) {
        for (let c = 0; c < matrix.size; c++) {
          if (matrix.modules[r * matrix.size + c]) {
            paths.push(`M${c + quiet},${r + quiet}h1v1h-1z`)
          }
        }
      }
      return { viewSize, pathData: paths.join("") }
    } catch {
      return undefined
    }
  }, [value])

  if (!encoded) return null

  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${encoded.viewSize} ${encoded.viewSize}`}
      shapeRendering="crispEdges"
      className="weixin-qr-svg"
    >
      <rect width={encoded.viewSize} height={encoded.viewSize} fill="#ffffff" />
      <path d={encoded.pathData} fill="#111111" />
    </svg>
  )
}
