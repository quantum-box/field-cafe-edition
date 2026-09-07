import { createContext, useContext } from 'react'

export const StoreSelectionContext = createContext<() => void>(() => {})

export function useChooseStore(): () => void {
  return useContext(StoreSelectionContext)
}
