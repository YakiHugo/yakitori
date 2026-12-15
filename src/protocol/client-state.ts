export const CLIENT_STATE_MAX_KEY_LENGTH = 256
export const CLIENT_STATE_MAX_VALUE_LENGTH = 256_000
export const CLIENT_STATE_MAX_BATCH_SIZE = 256

export type ClientStateReadParams = Readonly<Record<string, never>>

export type ClientStateReadResponse = Readonly<{
  entries: Readonly<Record<string, string>>
}>

export type ClientStateWriteParams = Readonly<{
  entries?: Readonly<Record<string, string | null>>
  monotonicMax?: Readonly<Record<string, number>>
}>

export type ClientStateWriteResponse = Readonly<{
  entries: Readonly<Record<string, string>>
}>

export type ClientStateChangedNotification = Readonly<{
  changed: Readonly<Record<string, string | null>>
}>

export type ActiveSessionRecord =
  | Readonly<{ kind: "native"; sessionId: string }>
  | Readonly<{ kind: "engine"; sessionId: string }>
