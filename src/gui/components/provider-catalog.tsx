import { useTranslation } from "../i18n/use-translation.ts"
import { Plus, Search } from "lucide-react"
import { useState } from "react"
import type {
  ApiConfiguredProvider,
  ProviderPreset,
  SubscriptionConnection,
} from "../../protocol/providers.ts"
import { ProviderLogo } from "./provider-logo.tsx"
import { Button } from "./ui/button.tsx"
import { Input } from "./ui/field.tsx"

export function ProviderCatalog({
  presets,
  providers,
  subscriptions,
  chatGPTAvailable,
  chatGPTPending,
  onChatGPT,
  onPick,
  onSubscription,
  onClose,
  onImport,
}: Readonly<{
  presets: readonly ProviderPreset[]
  providers: readonly ApiConfiguredProvider[]
  subscriptions: readonly SubscriptionConnection[]
  chatGPTAvailable: boolean
  chatGPTPending: boolean
  onChatGPT(): void
  onPick(preset?: ProviderPreset): void
  onSubscription(subscription: SubscriptionConnection): void
  onClose?(): void
  onImport(): void
}>) {
  const { t } = useTranslation()
  const [query, setQuery] = useState("")
  const match = (name: string) =>
    name.toLowerCase().includes(query.trim().toLowerCase())
  const groups = [
    ["subscription", t("Subscriptions")],
    ["vendor", t("Vendors")],
    ["relay", t("Relays")],
    ["local", t("On this machine")],
  ] as const
  let count = 0
  return (
    <section className="provider-catalog" aria-label={t("Add account")}>
      <div className="provider-catalog-toolbar">
        <h2 className="settings-title">{t("Add account")}</h2>
        <div className="provider-search">
          <Search size={16} aria-hidden="true" />
          <Input
            type="search"
            aria-label={t("Find a provider")}
            placeholder={t("Find a provider…")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || event.nativeEvent.isComposing)
                return
              event.preventDefault()
              event.stopPropagation()
              if (query) setQuery("")
              else onClose?.()
            }}
          />
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={onImport}>
          {t("Import…")}
        </Button>
        {onClose ? (
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            {t("Back to accounts")}
          </Button>
        ) : null}
      </div>
      {groups.map(([kind, name]) => {
        const entries = presets.filter(
          (preset) =>
            (preset.kind ?? "vendor") === kind &&
            match(`${preset.name} ${preset.id} ${preset.baseURL}`),
        )
        const logins =
          kind === "subscription"
            ? subscriptions.filter((entry) => match(entry.name))
            : []
        const showChatGPT = kind === "subscription" && match("ChatGPT OpenAI")
        count += entries.length + logins.length + Number(showChatGPT)
        if (!entries.length && !logins.length && !showChatGPT) return null
        return (
          <section
            key={kind}
            className="provider-catalog-group"
            aria-label={name}
          >
            <div className="provider-catalog-label">
              <h3>{name}</h3>
            </div>
            <div className="provider-presets">
              {showChatGPT ? (
                <button
                  type="button"
                  onClick={onChatGPT}
                  disabled={chatGPTPending}
                >
                  <ProviderLogo preset="openai" />
                  <span>ChatGPT</span>
                  {chatGPTAvailable ? (
                    <span
                      className="provider-added"
                      title={t("Account connected")}
                    >
                      <span className="provider-status-dot" />
                    </span>
                  ) : null}
                </button>
              ) : null}
              {logins.map((entry) => (
                <button
                  type="button"
                  key={entry.id}
                  onClick={() => onSubscription(entry)}
                >
                  <ProviderLogo
                    preset={entry.id === "codex" ? "openai" : "xai"}
                  />
                  <span>{entry.name}</span>
                  {entry.available ? (
                    <span
                      className="provider-added"
                      title={t("Account connected")}
                    >
                      <span className="provider-status-dot" />
                    </span>
                  ) : null}
                </button>
              ))}
              {entries.map((preset) => {
                const added = providers.filter(
                  (entry) => entry.configuration.preset === preset.id,
                ).length
                return (
                  <button
                    type="button"
                    key={preset.id}
                    onClick={() => onPick(preset)}
                  >
                    <ProviderLogo preset={preset.id} />
                    <span>{preset.name}</span>
                    {added ? (
                      <span
                        className="provider-added"
                        title={t("Already configured")}
                      >
                        <span className="provider-status-dot" />
                        {added > 1 ? added : null}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          </section>
        )
      })}
      {!count ? (
        <p className="provider-catalog-empty">
          {t("No matches for “{0}”. Add a custom provider.", query)}
        </p>
      ) : null}
      <button
        type="button"
        className="provider-custom-row"
        aria-labelledby="provider-custom-name"
        aria-describedby="provider-custom-description"
        onClick={() => onPick()}
      >
        <span className="provider-custom-icon">
          <Plus size={18} />
        </span>
        <span className="provider-custom-info">
          <strong id="provider-custom-name">{t("Custom provider")}</strong>
          <span id="provider-custom-description">
            {t("Connect any OpenAI or Anthropic compatible API.")}
          </span>
        </span>
      </button>
    </section>
  )
}
