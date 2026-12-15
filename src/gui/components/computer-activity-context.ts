import { createContext, useContext } from "react"
import {
  type ComputerAppContext,
  EMPTY_COMPUTER_APP_CONTEXT,
} from "../computer-activity.ts"

export const ComputerActivityContext = createContext<ComputerAppContext>(
  EMPTY_COMPUTER_APP_CONTEXT,
)

export function useComputerActivityContext(): ComputerAppContext {
  return useContext(ComputerActivityContext)
}
