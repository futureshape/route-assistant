import { Accordion, AccordionItem, AccordionTrigger, AccordionContent } from '@/components/ui/accordion'
import { Checkbox } from '@/components/ui/checkbox'
import { Button } from '@/components/ui/button'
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

export function RouteAudit({ audit }: { audit: ReturnType<typeof useRoadworks> }) {
  const { results, error, busy, run, clear, lowImpactCount, showLowImpact, toggleLowImpact } = audit
  return <Accordion type="single" collapsible className="px-2">
    <AccordionItem value="roadworks">
      <AccordionTrigger className="text-sm">Roadworks (one.network)</AccordionTrigger>
      <AccordionContent>
        <div className="space-y-2 text-xs">
          <div className="flex gap-1">
            <Button size="sm" className="flex-1" disabled={!audit.enabled || busy} onClick={run}>{busy ? 'Checking…' : 'Check roadworks'}</Button>
            {(busy || results) && <Button size="sm" variant="ghost" onClick={clear}>{busy ? 'Cancel' : 'Clear'}</Button>}
          </div>
          {error && <p role="alert" className="text-destructive">{error}</p>}
          {lowImpactCount > 0 && (
            <label className="flex cursor-pointer items-center gap-2 py-1">
              <Checkbox checked={showLowImpact} onCheckedChange={toggleLowImpact} />
              Show low-impact works ({lowImpactCount})
            </label>
          )}
          {results?.length === 0 && (
            <p role="status">{lowImpactCount ? 'Only low-impact works reported.' : 'No matching roadworks reported.'}</p>
          )}
        </div>
      </AccordionContent>
    </AccordionItem>
  </Accordion>
}
