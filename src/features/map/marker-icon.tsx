import type { LucideIcon } from 'lucide-react'
import { renderToStaticMarkup } from 'react-dom/server'

const lucideIconSvgCache = new Map<LucideIcon, string>()
const GLYPH_SIZE = 12
const GLYPH_STROKE_COLOR = '#ffffff'
const GLYPH_STROKE_WIDTH = 2.25
// 24x24 marker canvas; these offsets center a 12x12 glyph near the pin head.
const GLYPH_X_OFFSET = 6
const GLYPH_Y_OFFSET = 4

function getIconGlyphSvg(icon: LucideIcon) {
  const cached = lucideIconSvgCache.get(icon)
  if (cached) return cached

  const IconComponent = icon
  const glyph = renderToStaticMarkup(
    <IconComponent
      width={GLYPH_SIZE}
      height={GLYPH_SIZE}
      stroke={GLYPH_STROKE_COLOR}
      strokeWidth={GLYPH_STROKE_WIDTH}
      fill="none"
    />
  ).replace('<svg', `<svg x="${GLYPH_X_OFFSET}" y="${GLYPH_Y_OFFSET}"`)

  lucideIconSvgCache.set(icon, glyph)
  return glyph
}

export function createMarkerIcon(markerIcon: LucideIcon, markerFill: string, markerSize = 32) {
  return {
    url: 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(`
      <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">
        <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z" fill="${markerFill}" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
        ${getIconGlyphSvg(markerIcon)}
      </svg>
    `),
    scaledSize: new window.google.maps.Size(markerSize, markerSize),
    anchor: new window.google.maps.Point(markerSize / 2, markerSize)
  }
}
