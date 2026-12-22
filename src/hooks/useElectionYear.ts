import { createContext, useContext } from 'react'

/** Year of the active election; the current year when there is none; null while that is not known. */
export const ElectionYearContext = createContext<number | null>(null)

/** The name with its year, and without one rather than with a wrong one until the year is known. */
export const usePemiraName = (prefix = 'PEMIRA UNIWA'): string => {
  const year = useContext(ElectionYearContext)
  return year === null ? prefix : `${prefix} ${year}`
}
export const useElectionYear = (): number | null => useContext(ElectionYearContext)
