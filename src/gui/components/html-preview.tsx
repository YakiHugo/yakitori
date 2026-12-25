import { useMemo } from "react"
import { useTranslation } from "../i18n/use-translation.ts"
import "./html-preview.css"

// Keep the document on an opaque origin. Chromium also gives credentialless
// frames a separate cookie jar for subresources and redirects.
const isolation = { sandbox: "allow-scripts", credentialless: "" }
const previewCsp = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https: http: blob: data:",
  "style-src 'unsafe-inline' https: http: data:",
  "img-src https: http: blob: data:",
  "font-src https: http: data:",
  "media-src https: http: blob: data:",
  "connect-src https: http: blob: data:",
  "worker-src blob:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri about: https: http:",
  "form-action 'none'",
].join("; ")

function previewDocument(content: string): string {
  // A template fragment discards attributes on <html> and <body>, including
  // classes used by the page's stylesheet. Keep the parsed document detached.
  const doc = new DOMParser().parseFromString(content, "text/html")
  // A sandboxed frame can still navigate itself via meta refresh.
  for (const meta of doc.querySelectorAll("meta[http-equiv]")) {
    if (meta.getAttribute("http-equiv")?.trim().toLowerCase() === "refresh")
      meta.remove()
  }
  // srcDoc inherits the app URL. Never resolve relative file references
  // against the GUI server or send its URL to a CDN.
  const base = doc.createElement("base")
  const href = doc.querySelector("base[href]")?.getAttribute("href")
  base.href = href && /^https?:\/\//i.test(href) ? href : "about:blank"
  const referrer = doc.createElement("meta")
  referrer.name = "referrer"
  referrer.content = "no-referrer"
  const policy = doc.createElement("meta")
  policy.httpEquiv = "Content-Security-Policy"
  policy.content = previewCsp
  doc.head.prepend(policy, referrer, base)
  return `<!doctype html>${doc.documentElement.outerHTML}`
}

export function HtmlPreview({ content }: Readonly<{ content: string }>) {
  const { t } = useTranslation()
  const srcDoc = useMemo(() => previewDocument(content), [content])

  return (
    <div className="html-preview">
      <iframe
        className="html-preview-frame"
        title={t("HTML file preview")}
        {...isolation}
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
      />
    </div>
  )
}
