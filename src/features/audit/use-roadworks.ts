import { useEffect, useMemo, useRef, useState } from 'react'
import { fetchWithCSRFRetry } from '@/lib/csrf'
import type { RouteCoordinate } from '@/types/route'

export interface Roadwork extends RouteCoordinate {
  id: string
  along: number
  offset: number
  road: string
  lowImpact: boolean
  delay?: string
  traffic?: string
  description?: string
  start?: string
  end?: string
  reference?: string
}

const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/London' }).format(new Date())

export function useRoadworks(path: RouteCoordinate[], startDateTime: string, enabled: boolean) {
  const date = startDateTime?.slice(0, 10) || today()
  const [showLowImpact, setShowLowImpact] = useState(false)
  const [allResults, setResults] = useState<Roadwork[] | null>(null)
  const [selected, select] = useState<Roadwork | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const request = useRef<AbortController | null>(null)

  function clear() {
    request.current?.abort()
    setResults(null)
    select(null)
    setBusy(false)
    setError('')
  }

  useEffect(() => {
    clear()
    return () => request.current?.abort()
  }, [path, date, enabled])

  async function run() {
    if (!enabled || busy) return
    clear()
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    try {
      const response = await fetchWithCSRFRetry('/api/audit/roadworks', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, date: startDateTime?.slice(0, 10) || today() }),
        signal: controller.signal
      })
      const data = await response.json()
      if (controller.signal.aborted) return
      if (response.ok && Array.isArray(data)) setResults(data)
      else setError(data.error || 'Unable to check roadworks. Please try again.')
    } catch {
      if (!controller.signal.aborted) setError('Unable to check roadworks. Please try again.')
    } finally {
      if (!controller.signal.aborted) setBusy(false)
    }
  }

  const filtered = useMemo(() => allResults?.filter(work => !work.lowImpact) ?? null, [allResults])
  const results = showLowImpact ? allResults : filtered
  const lowImpactCount = (allResults?.length ?? 0) - (filtered?.length ?? 0)

  function toggleLowImpact() {
    if (selected?.lowImpact) select(null)
    setShowLowImpact(!showLowImpact)
  }

  return { enabled, date, results, selected, select, error, busy, run, clear, lowImpactCount, showLowImpact, toggleLowImpact }
}
