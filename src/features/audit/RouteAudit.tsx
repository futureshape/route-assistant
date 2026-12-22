import { Construction } from 'lucide-react'
import { Accordion, AccordionItem, AccordionTrigger, AccordionContent } from '@/components/ui/accordion'
import { Checkbox } from '@/components/ui/checkbox'
import { Button } from '@/components/ui/button'
import { useSidebar } from '@/components/ui/sidebar'
import type { Roadwork, useRoadworks } from './use-roadworks'

const formatDate = (date?: string) => date && Number.isFinite(Date.parse(date))
  ? new Date(date).toLocaleDateString('en-GB', { timeZone: 'Europe/London', dateStyle: 'medium' })
  : 'Unknown'

export function RoadworkDetails({ work }: { work: Roadwork }) {
  return <div className="max-w-64 space-y-1 text-xs break-words">
    <strong className="text-sm">{work.road}</strong>
    <div>{(work.along / 1000).toFixed(2)} km along · {Math.round(work.offset)} m away</div>
    <div className="font-medium">{[work.traffic, work.delay].filter(Boolean).join(' · ')}</div>
    <div>{formatDate(work.start)} – {formatDate(work.end)}</div>
    {work.description && <p>{work.description}</p>}
    {work.reference && <p>Ref {work.reference}</p>}
  </div>
}

export function RouteAudit({ audit, onFocus }: {
  audit: ReturnType<typeof useRoadworks>
  onFocus: (work: Roadwork) => void
}) {
  const { isMobile, setOpenMobile } = useSidebar()
  const { date, results, error, busy, run, clear, selected, lowImpactCount, showLowImpact, toggleLowImpact } = audit
  return <Accordion type="single" collapsible>
    <AccordionItem value="roadworks">
      <AccordionTrigger className="py-2 text-sm">
        <span className="flex items-center gap-2"><Construction size={16} />Roadworks {results && `(${results.length})`}</span>
      </AccordionTrigger>
      <AccordionContent>
        <div className="space-y-2 text-xs">
          <p className="font-medium">{formatDate(date)} · UK only</p>
          <p className="text-muted-foreground">Checks one.network within 50 m of the route. Nearby streets may appear and coverage may vary.</p>
          <div className="flex gap-1">
            <Button size="sm" className="flex-1" disabled={busy} onClick={run}>{busy ? 'Checking…' : 'Check roadworks'}</Button>
            {(busy || results) && <Button size="sm" variant="ghost" onClick={clear}>{busy ? 'Cancel' : 'Clear'}</Button>}
          </div>
          {error && <p role="alert" className="text-destructive">{error}</p>}
          {lowImpactCount > 0 && (
            <label className="flex cursor-pointer items-center gap-2 py-1">
              <Checkbox checked={showLowImpact} onCheckedChange={toggleLowImpact} />
              Show low-impact works ({lowImpactCount})
            </label>
          )}
          {results && <p role="status">{results.length
            ? `${results.length} shown in route order`
            : lowImpactCount ? 'Only low-impact works reported.' : 'No matching roadworks reported.'}</p>}
          {results?.map(work => <button key={work.id} type="button"
            className="w-full rounded-md border p-2 text-left hover:bg-accent aria-pressed:border-primary"
            aria-pressed={selected?.id === work.id}
            onClick={() => {
              onFocus(work)
              if (isMobile) setOpenMobile(false)
            }}>
            <span className="block font-medium">{(work.along / 1000).toFixed(2)} km · {work.road}</span>
            <span className="block">{work.traffic || work.delay || 'Roadworks'}</span>
            <span className="text-muted-foreground">{Math.round(work.offset)} m from route</span>
          </button>)}
        </div>
      </AccordionContent>
    </AccordionItem>
  </Accordion>
}
