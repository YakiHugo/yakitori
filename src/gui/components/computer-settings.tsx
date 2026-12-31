import { useComputerConnection } from "../hooks/use-computer-connection.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import {
  ComputerConnectionControls,
  ComputerConnectionNotice,
  ComputerPermissions,
} from "./computer-connection.tsx"
import {
  SettingRow,
  SwitchRow,
  usePreferenceSettings,
} from "./settings-panel.tsx"
import { Select } from "./ui/select.tsx"

export function ComputerSettings() {
  const { t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const connection = useComputerConnection(apiBase)
  const { status, connected } = connection
  const { preferences, update, saveFailed } = usePreferenceSettings()
  return (
    <>
      <div className="settings-group mb-3">
        <SettingRow
          title={
            connected
              ? t("Connected")
              : status
                ? t("Not connected")
                : t("Checking connection…")
          }
          description={
            connected
              ? t("Disconnecting stops computer use across all conversations.")
              : t(
                  "Connect this Mac to check permissions and let Mate work with apps.",
                )
          }
        >
          <ComputerConnectionControls connection={connection} />
        </SettingRow>
      </div>
      <ComputerConnectionNotice connection={connection} />
      {status?.available && (
        <>
          <h3 className="settings-section-heading">{t("macOS permissions")}</h3>
          <ComputerPermissions settings permissions={status.permissions} />
        </>
      )}
      <h3 className="settings-section-heading">{t("Preview and recording")}</h3>
      <div className="settings-group">
        <SettingRow
          title={t("Picture-in-picture size")}
          description={t("Applies the next time you open the floating window.")}
        >
          <Select
            aria-label={t("Picture-in-picture size")}
            value={preferences.computerPictureSize}
            onValueChange={(computerPictureSize) =>
              update({ computerPictureSize })
            }
            options={[
              { value: "small", label: t("Small · 240 × 150") },
              { value: "large", label: t("Large · 420 × 300") },
            ]}
          />
        </SettingRow>
        <SwitchRow
          title={t("Include pointer in recordings")}
          description={t(
            "Show the pointer in new preview recordings. Audio is never recorded.",
          )}
          checked={preferences.computerRecordingPointer}
          onChange={(computerRecordingPointer) =>
            update({ computerRecordingPointer })
          }
        />
      </div>
      {saveFailed && (
        <p role="alert" className="text-sm text-destructive">
          {t("Your preferences could not be saved. Check available storage.")}
        </p>
      )}
    </>
  )
}
