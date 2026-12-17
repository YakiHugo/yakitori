import { ChevronDown } from "lucide-react"
import { useTranslation } from "../i18n/use-translation.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import "./telemetry-rail.css"

const compact = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
})
const oneDecimal = new Intl.NumberFormat("en", {
  maximumFractionDigits: 1,
})
const exact = new Intl.NumberFormat("en")

function formatCompact(value: number): string {
  return compact.format(value).toLowerCase()
}

function formatPercent(ratio: number): string {
  return `${oneDecimal.format(ratio * 100)}%`
}

function formatRate(tokensPerSecond: number): string {
  if (tokensPerSecond >= 1_000) return `${formatCompact(tokensPerSecond)}/s`
  if (tokensPerSecond >= 100) return `${Math.round(tokensPerSecond)}/s`
  return `${oneDecimal.format(tokensPerSecond)}/s`
}

export function TelemetryRail() {
  const { t } = useTranslation()
  const historyBefore = useSessionStore((state) => state.historyBefore)
  const telemetry = useSessionStore((state) => state.execution.telemetry)
  const usage = useSessionStore((state) => state.execution.lastTurnUsage)
  const metrics = useSessionStore((state) => state.execution.lastTurnMetrics)
  const cacheHit =
    telemetry.inputTokens > 0
      ? formatPercent(telemetry.cacheReadInputTokens / telemetry.inputTokens)
      : "—"
  const tps =
    usage && metrics && metrics.modelDurationMs > 0
      ? formatRate(usage.outputTokens / (metrics.modelDurationMs / 1_000))
      : "—"
  const total = telemetry.inputTokens + telemetry.outputTokens
  return (
    <details className="telemetry-rail">
      <summary aria-label={t("Session telemetry")}>
        <span className="telemetry-caption">{t("Session")}</span>
        <span
          className="telemetry-metric"
          title={t("Average time to first token across measured model calls")}
        >
          <span>{t("Avg TTFT")}</span>{" "}
          <strong>{duration(telemetry.averageTimeToFirstTokenMs)}</strong>
        </span>
        {historyBefore === undefined ? (
          <span
            className="telemetry-metric"
            title={t("{0} total input and output tokens", exact.format(total))}
          >
            <span>{t("Tokens")}</span> <strong>{formatCompact(total)}</strong>
          </span>
        ) : null}
        <span
          className="telemetry-metric"
          title={t("Provider-reported cached input tokens / all input tokens")}
        >
          <span>{t("Cache hit")}</span> <strong>{cacheHit}</strong>
        </span>
        <span
          className="telemetry-metric"
          title={t(
            "Last completed turn: output tokens / model time, including first-token wait",
          )}
        >
          <span>TPS</span> <strong>{tps}</strong>
        </span>
        <ChevronDown
          size={12}
          className="telemetry-chevron"
          aria-hidden="true"
        />
      </summary>
      <section
        className="telemetry-dashboard"
        aria-label={t("Session metrics")}
      >
        <div className="telemetry-dashboard-heading">
          <span>{t("Token usage")}</span>
          <span>
            {telemetry.turns} {t("completed turns ·")} {telemetry.steps} steps
          </span>
        </div>
        <dl>
          <div>
            <dt>{t("Input")}</dt>
            <dd>{exact.format(telemetry.inputTokens)}</dd>
          </div>
          <div>
            <dt>{t("Output")}</dt>
            <dd>{exact.format(telemetry.outputTokens)}</dd>
          </div>
          <div>
            <dt>{t("Cache read")}</dt>
            <dd>{exact.format(telemetry.cacheReadInputTokens)}</dd>
          </div>
          <div>
            <dt>{t("Cache write")}</dt>
            <dd>{exact.format(telemetry.cacheWriteInputTokens)}</dd>
          </div>
          <div>
            <dt>{t("Model time")}</dt>
            <dd>{duration(telemetry.modelDurationMs)}</dd>
          </div>
          <div>
            <dt>{t("Tool time")}</dt>
            <dd>{duration(telemetry.toolDurationMs)}</dd>
          </div>
        </dl>
        <p>
          {t(
            "Tokens include cached input. Timing updates when a turn finishes. TPS is output tokens per second of model time in the last completed turn, including the first-token wait; tool time is excluded.",
          )}
        </p>
      </section>
    </details>
  )
}

function duration(milliseconds: number | undefined): string {
  if (milliseconds === undefined) return "—"
  if (milliseconds === 0) return "0s"
  if (milliseconds < 1_000) return `${Math.round(milliseconds)}ms`
  if (milliseconds < 60_000) return `${oneDecimal.format(milliseconds / 1_000)}s`
  const totalSeconds = Math.round(milliseconds / 1_000)
  if (totalSeconds < 3_600) {
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`
  }
  const hours = Math.floor(totalSeconds / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`
}
