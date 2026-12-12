import {
  ChartColumn,
  ChartNoAxesColumn,
  Check,
  ChevronRight,
  Copy,
  Gauge,
  Pause,
  Play,
  Radio,
  SquareTerminal,
} from "lucide-react"
import { useEffect, useState } from "react"
import type { ApiRpcDiagnostics } from "../../protocol/application.ts"
import { rpcReport } from "../../shared/rpc-report.ts"
import { useRpcDiagnostics } from "../hooks/use-rpc-diagnostics.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { writeClipboardText } from "../lib/clipboard.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { CopyIconButton } from "./response-actions.tsx"
import { Button } from "./ui/button.tsx"
import "./rpc-traffic.css"

function bytes(n: number) {
  const units = ["B", "KB", "MB", "GB", "TB"]
  const k = Math.min(
    units.length - 1,
    Math.floor(Math.log10(Math.max(1, n)) / 3),
  )
  return `${Number((n / 1000 ** k).toPrecision(k ? 3 : 4))} ${units[k]}`
}

function ms(n: number) {
  return `${Number(n.toPrecision(3))} ms`
}

function clock(time: number) {
  return new Date(time).toTimeString().slice(0, 8)
}

function CopyReport({ report }: { report: ReturnType<typeof rpcReport> }) {
  const { t } = useTranslation()
  const [status, setStatus] = useState<"copied" | "failed">()
  useEffect(() => {
    if (!status) return
    const timer = setTimeout(() => setStatus(undefined), 2000)
    return () => clearTimeout(timer)
  }, [status])
  return (
    <Button
      variant="outline"
      size="sm"
      className="text-caption"
      onClick={async () => {
        try {
          await writeClipboardText(JSON.stringify(report))
          setStatus("copied")
        } catch {
          setStatus("failed")
        }
      }}
    >
      {status === "copied" ? <Check /> : <Copy />}
      <span aria-live="polite">
        {t(
          status === "copied"
            ? "Copied"
            : status === "failed"
              ? "Copy failed"
              : "Copy for AI",
        )}
      </span>
    </Button>
  )
}

function TrafficHistory({ rpc }: { rpc: ApiRpcDiagnostics }) {
  const { t } = useTranslation()
  const [minutes, setMinutes] = useState(5)
  const [selected, setSelected] = useState<number>()
  const samples = rpc.history.slice(
    -Math.ceil((minutes * 60000) / rpc.bucketMs),
  )
  const size = (s: (typeof samples)[number]) => s.receivedBytes + s.sentBytes
  const peak = Math.max(0, ...samples.map(size))
  const start = Math.max(samples[0]?.startedAt ?? rpc.startedAt, rpc.startedAt)
  const inspected = samples.find((s) => s.startedAt === selected)
  const active = inspected ?? samples.findLast((s) => size(s) === peak)
  function interval(from: number) {
    const first = clock(Math.max(from, start))
    const last = clock(Math.min(from + rpc.bucketMs, rpc.sampledAt))
    return first === last ? first : `${first} – ${last}`
  }
  const label = active
    ? [
        interval(active.startedAt),
        t("{0} requests", active.requests),
        t("{0} received", bytes(active.receivedBytes)),
        t("{0} sent", bytes(active.sentBytes)),
        ...(active.errors ? [t("{0} errors", active.errors)] : []),
      ].join(" · ")
    : ""
  return (
    <section>
      <header className="rpc-heading">
        <h3>
          <ChartColumn />
          {t("Recent traffic")}
        </h3>
        <span className="rpc-sub">
          {t("{0}s intervals", rpc.bucketMs / 1000)}
        </span>
        <fieldset aria-label={t("Traffic window")}>
          {[1, 5].map((n) => (
            <button
              type="button"
              key={n}
              aria-pressed={minutes === n}
              onClick={() => {
                setMinutes(n)
                setSelected(undefined)
              }}
            >
              {t("{0} min", n)}
            </button>
          ))}
        </fieldset>
      </header>
      <div className="rpc-card">
        <div className="rpc-legend">
          <span>
            <i className="rpc-in" />
            {t("Received")}
          </span>
          <span>
            <i className="rpc-out" />
            {t("Sent")}
          </span>
          <span>{t("Peak {0}", bytes(peak))}</span>
        </div>
        <div className="rpc-plot">
          {samples.map((s) => (
            <div key={s.startedAt} data-active={s.startedAt === selected}>
              {size(s) > 0 && (
                <div style={{ height: `${(100 * size(s)) / peak}%` }}>
                  <div className="rpc-in" style={{ flex: s.receivedBytes }} />
                  <div className="rpc-out" style={{ flex: s.sentBytes }} />
                </div>
              )}
            </div>
          ))}
          {active && samples.length > 1 && (
            <input
              type="range"
              aria-label={t("Inspect traffic interval")}
              aria-valuetext={label}
              min={0}
              max={samples.length - 1}
              value={samples.indexOf(active)}
              onChange={(e) =>
                setSelected(samples[e.target.valueAsNumber]?.startedAt)
              }
              onPointerMove={(e) => {
                const { left, width } = e.currentTarget.getBoundingClientRect()
                setSelected(
                  samples[
                    Math.floor(((e.clientX - left) * samples.length) / width)
                  ]?.startedAt,
                )
              }}
              onPointerLeave={() => setSelected(undefined)}
              onBlur={() => setSelected(undefined)}
            />
          )}
        </div>
        <div className="rpc-axis">
          <span>{clock(start)}</span>
          {clock(start) !== clock(rpc.sampledAt) && (
            <span>{clock(rpc.sampledAt)}</span>
          )}
        </div>
      </div>
      <p className="rpc-caption">
        <ChartNoAxesColumn size={14} />
        {peak === 0
          ? t("No traffic in this window.")
          : inspected || samples.length === 1
            ? label
            : t("Busiest interval · {0}", label)}
      </p>
    </section>
  )
}

type Method = ApiRpcDiagnostics["methods"][string]

function MethodStats({ row }: { row: Method }) {
  const { t, locale } = useTranslation()
  const time = (n: number) => (row.responses ? ms(n) : "—")
  return (
    <dl className="rpc-details">
      {[
        [t("Requests"), row.requests],
        [t("Responses"), row.responses],
        [t("Received"), bytes(row.requestBytes)],
        [t("Sent"), bytes(row.responseBytes)],
        [t("Mean latency"), time(row.meanMs)],
        [t("P95 latency"), time(row.p95Ms)],
        [t("Max latency"), time(row.maxMs)],
        [t("Mean wait"), ms(row.meanWaitMs)],
        [t("Max wait"), ms(row.maxWaitMs)],
        [t("Errors"), row.errors],
        [t("Overload rejections"), row.overloaded],
        [t("Discarded"), row.discarded],
      ].map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value?.toLocaleString(locale)}</dd>
        </div>
      ))}
    </dl>
  )
}

function Rankings({
  rpc,
  pushes = false,
}: {
  rpc: ApiRpcDiagnostics
  pushes?: boolean
}) {
  const { t, locale } = useTranslation()
  const choices = pushes
    ? (["Traffic", "Count"] as const)
    : (["Traffic", "Count", "P95", "Max wait", "Errors"] as const)
  const [metric, setMetric] = useState<(typeof choices)[number]>("Traffic")
  const [all, setAll] = useState(false)
  const value = (m: Method) => {
    switch (metric) {
      case "Count":
        return m.requests
      case "P95":
        return m.p95Ms
      case "Errors":
        return m.errors
      case "Max wait":
        return m.maxWaitMs
      default:
        return m.requestBytes + m.responseBytes
    }
  }
  const rows = pushes
    ? Object.entries(rpc.pushes).map(([name, push]) => ({
        name,
        score: metric === "Count" ? push.messages : push.bytes,
        push,
      }))
    : Object.entries(rpc.methods).map(([name, row]) => ({
        name,
        score: value(row),
        row,
      }))
  rows.sort((a, b) => b.score - a.score)
  const max = rows[0]?.score ?? 0
  const title = pushes ? t("Server pushes") : t("RPC methods")
  const visible = all ? rows : rows.slice(0, 6)
  function scoreLabel(item: (typeof rows)[number]) {
    if (metric === "Traffic") return bytes(item.score)
    if (metric === "Count" || metric === "Errors")
      return item.score.toLocaleString(locale)
    if (metric === "P95" && "row" in item && !item.row.responses) return "—"
    return ms(item.score)
  }
  return (
    <section aria-label={title}>
      <header className="rpc-heading">
        <h3>
          {pushes ? <Radio /> : <ChartNoAxesColumn />}
          {title}
        </h3>
        <span className="rpc-sub">{rows.length}</span>
        <fieldset aria-label={title}>
          {choices.map((option) => (
            <button
              type="button"
              key={option}
              aria-pressed={metric === option}
              onClick={() => setMetric(option)}
            >
              {t(option)}
            </button>
          ))}
        </fieldset>
      </header>
      <div className="rpc-card rpc-ranking">
        {rows.length === 0 && (
          <p className="rpc-sub">
            {t(pushes ? "No server pushes yet." : "No requests yet.")}
          </p>
        )}
        {visible.map((item) => (
          <details key={item.name}>
            <summary>
              <ChevronRight size={13} />
              <code>{item.name}</code>
              <span className="rpc-track">
                <span
                  style={{ width: `${max ? (item.score / max) * 100 : 0}%` }}
                />
              </span>
              <span>{scoreLabel(item)}</span>
            </summary>
            {"row" in item ? (
              <MethodStats row={item.row} />
            ) : (
              <p className="rpc-sub">
                {t("{0} messages", item.push.messages.toLocaleString(locale))} ·{" "}
                {t("{0} sent", bytes(item.push.bytes))}
              </p>
            )}
          </details>
        ))}
        {rows.length > 6 && (
          <button
            className="rpc-more"
            type="button"
            aria-expanded={all}
            onClick={() => setAll(!all)}
          >
            {t(all ? "Show less" : "Show all")}
          </button>
        )}
      </div>
    </section>
  )
}

function inspectionCommand(apiBase: string) {
  if (!URL.canParse(apiBase)) return
  const url = new URL(apiBase)
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
  )
    return
  return `pnpm --silent rpc:stats '${url.origin}' --summary`
}

export function RpcTrafficSection() {
  const apiBase = useSessionStore((state) => state.apiBase)
  return <Dashboard key={apiBase} apiBase={apiBase} />
}

function Dashboard({ apiBase }: { apiBase: string }) {
  const { t, locale } = useTranslation()
  const { snapshot, paused, setPaused, failed, retry } =
    useRpcDiagnostics(apiBase)
  const report = snapshot && rpcReport(snapshot)
  const { totals, pressure } = report ?? {}
  const command = inspectionCommand(apiBase)
  return (
    <div className="rpc-dashboard">
      <header>
        <div className="rpc-title">
          <h2 className="settings-title">{t("RPC traffic")}</h2>
          {report && (
            <div className="flex items-center gap-1">
              <Button
                size="sm"
                className="text-caption"
                variant="ghost"
                onClick={() => setPaused(!paused)}
              >
                {paused ? <Play /> : <Pause />}
                {t(paused ? "Resume updates" : "Pause updates")}
              </Button>
              <CopyReport report={report} />
            </div>
          )}
        </div>
        {snapshot && (
          <p className="rpc-sub">
            {t(
              "Since {0}",
              new Date(snapshot.rpc.startedAt).toLocaleString(locale),
            )}
            {" · "}
            {t("Updated {0}", clock(snapshot.rpc.sampledAt))}
            {paused && ` · ${t("Paused")}`}
          </p>
        )}
        {failed ? (
          <p role="alert" className="text-destructive">
            {t("Could not refresh RPC traffic.")}{" "}
            {snapshot && t("Showing the previous result.")}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => (paused ? setPaused(false) : retry())}
            >
              {t("Retry")}
            </Button>
          </p>
        ) : (
          !snapshot && <p role="status">{t("Loading RPC traffic…")}</p>
        )}
      </header>
      {snapshot && totals && pressure && (
        <>
          <dl className="rpc-kpis">
            {[
              [
                t("Requests"),
                totals.requests.toLocaleString(locale),
                "rpc-count",
              ],
              [t("Server received"), bytes(totals.receivedBytes), "rpc-in"],
              [t("Server sent"), bytes(totals.sentBytes), "rpc-out"],
              [
                t("P95 latency"),
                totals.responses ? ms(totals.p95Ms) : "—",
                "rpc-latency",
              ],
            ].map(([label, n, color]) => (
              <div key={label} className="rpc-card">
                <dt>
                  <i className={color} />
                  {label}
                </dt>
                <dd>{n}</dd>
              </div>
            ))}
          </dl>
          <TrafficHistory rpc={snapshot.rpc} />
          <Rankings rpc={snapshot.rpc} />
          <Rankings rpc={snapshot.rpc} pushes />
          <section>
            <header className="rpc-heading">
              <h3>
                <Gauge />
                {t("Server load")}
              </h3>
            </header>
            <dl className="rpc-card rpc-details">
              {[
                [t("Connections"), pressure.connections],
                [
                  t("In flight / limit"),
                  [pressure.inFlight, pressure.inFlightLimit].join(" / "),
                ],
                [t("Peak in flight"), pressure.peakInFlight],
                [t("Queued requests"), pressure.queued],
                [t("Errors"), totals.errors],
                [t("Overload rejections"), totals.overloaded],
                [t("Discarded"), totals.discarded],
                [t("Pending server requests"), pressure.pendingServerRequests],
                [t("Peak queued frames"), pressure.peakQueuedFrames],
                [t("Overflow disconnects"), pressure.overflowDisconnects],
              ].map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value?.toLocaleString(locale) ?? "—"}</dd>
                </div>
              ))}
            </dl>
          </section>
          <footer className="rpc-sub">
            <p>
              {t(
                "Totals reset on restart. Sizes count uncompressed JSON and exclude diagnostic reads.",
              )}
            </p>
            <p>
              {t(
                "95% of responses finish within the P95 time, including queue wait. Pushes count each recipient.",
              )}
            </p>
            <p>
              {t(
                "Copy for AI includes totals and leading methods without message content or session IDs.",
              )}
            </p>
            {command && (
              <div className="rpc-command">
                <SquareTerminal size={14} />
                <code>{command}</code>
                <CopyIconButton label="diagnostics command" text={command} />
              </div>
            )}
          </footer>
        </>
      )}
    </div>
  )
}
