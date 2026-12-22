import { VectorTile } from '@mapbox/vector-tile'
import Pbf from 'pbf'
import { iso1A2Code } from '@rapideditor/country-coder'

const radius = 50
const zoom = 13
const scale = 2 ** zoom
const radians = Math.PI / 180
const metres = 6371000 * radians
const tileX = lng => Math.floor((lng + 180) / 360 * scale)
const tileY = lat => Math.floor((1 - Math.asinh(Math.tan(lat * radians)) / Math.PI) / 2 * scale)

class AuditInputError extends Error {
  name = 'AuditInputError'
}

// London midnight can have a different UTC offset on either side of a clock change.
export function dayBounds(date) {
  if (typeof date !== 'string' || !/^20\d\d-\d\d-\d\d$/.test(date) ||
      !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw new AuditInputError('Choose a valid route date.')
  }
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', hourCycle: 'h23' })
  const midnight = utc => utc - Number(hour.format(utc)) * 3600000
  return [midnight(Date.parse(date)), midnight(Date.parse(date) + 86400000)]
}

function tileIndex(path) {
  if (!Array.isArray(path) || path.length < 2 || path.length > 50000) {
    throw new AuditInputError('Choose a route with 2 to 50,000 points.')
  }
  const tiles = new Map()
  let distance = 0
  let previous
  for (const point of path) {
    const {lat, lng} = point ?? {}
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 ||
        iso1A2Code([lng, lat]) !== 'GB') {
      throw new AuditInputError('Roadworks audits are available for UK routes only.')
    }
    if (previous) {
      const xScale = metres * Math.cos((previous.lat + lat) / 2 * radians)
      const dx = (lng - previous.lng) * xScale
      const dy = (lat - previous.lat) * metres
      const length = Math.hypot(dx, dy)
      if (distance + length > 500000) throw new AuditInputError('Audit routes up to 500 km at a time.')
      const segment = { previous, xScale, dx, dy, length, distance }
      // Divide sparse segments for tile selection so diagonal routes avoid a huge bounding box.
      const count = Math.max(1, Math.ceil(length / 1000))
      let a = previous
      for (let i = 1; i <= count; i++) {
        const b = {lat: previous.lat + (lat - previous.lat) * i / count, lng: previous.lng + (lng - previous.lng) * i / count}
        const padX = radius / xScale
        const padY = radius / metres
        for (let x = tileX(Math.min(a.lng, b.lng) - padX); x <= tileX(Math.max(a.lng, b.lng) + padX); x++) {
          for (let y = tileY(Math.max(a.lat, b.lat) + padY); y <= tileY(Math.min(a.lat, b.lat) - padY); y++) {
            const key = x + '/' + y
            if (!tiles.has(key)) tiles.set(key, { x, y, segments: new Set() })
            tiles.get(key).segments.add(segment)
          }
        }
        a = b
      }
      distance += length
    }
    previous = point
  }
  return tiles
}

function timestamp(ms) {
  const [date, time] = new Date(ms).toISOString().split('T')
  return date.split('-').reverse().join('/') + ' ' + time.slice(0, 8)
}

async function readTile({x, y}, start, end) {
  const params = new URLSearchParams({
    startdate: timestamp(start), enddate: timestamp(end - 1000), tz: 'Europe/London',
    publicuser: '1', organisationid: '1', extendedfunctionid: '14',
    ownworksflag: '0', tmshowunpublished: '0', lang: 'en-GB'
  })
  const host = 'eu2-prd-pg-ts' + ((x + y) % 8 + 1) + '.one.network'
  const response = await fetch(`https://${host}/tileserv.maplayer_roadworks/${zoom}/${x}/${y}.pbf?${params}`, {
    signal: AbortSignal.timeout(10000)
  })
  if (!response.ok) throw new Error('Roadworks tile unavailable')
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (!bytes.length) return []
  const layer = new VectorTile(new Pbf(bytes)).layers.default
  if (!layer) throw new Error('Missing roadworks layer')
  return Array.from({length: layer.length}, (_, i) => layer.feature(i).toGeoJSON(x, y, zoom))
}

const clamp = value => Math.max(0, Math.min(1, value))

// Project into local metres with the route segment starting at the origin.
// For disjoint segments the shortest connection includes at least one endpoint.
function closestWork(geometry, {previous, dx, dy, xScale, length, distance}) {
  let best
  function consider(x, y, t) {
    const offset = Math.hypot(x - t * dx, y - t * dy)
    const along = distance + t * length
    if (offset <= radius && (!best || closer({offset, along}, best))) {
      best = {offset, along, lng: previous.lng + x / xScale, lat: previous.lat + y / metres}
    }
  }

  function trace(points, ring = false) {
    let inside = false
    let a, b
    for (const [lng, lat] of points) {
      const x = (lng - previous.lng) * xScale
      const y = (lat - previous.lat) * metres
      consider(x, y, length ? clamp((x * dx + y * dy) / (length * length)) : 0)
      if (a !== undefined) {
        const u = x - a
        const v = y - b
        const squared = u * u + v * v
        if (squared) {
          for (const t of [0, 1]) {
            const fraction = clamp(((t * dx - a) * u + (t * dy - b) * v) / squared)
            consider(a + fraction * u, b + fraction * v, t)
          }
        }
        const cross = dx * v - dy * u
        if (cross) {
          const t = (a * v - b * u) / cross
          const fraction = (a * dy - b * dx) / cross
          if (t >= 0 && t <= 1 && fraction >= 0 && fraction <= 1) consider(t * dx, t * dy, t)
        }
        // Ray casting also handles a route wholly inside the work area.
        if (ring && (b > 0) !== (y > 0) && a - b * u / v > 0) inside = !inside
      }
      a = x
      b = y
    }
    return inside
  }

  function polygon(rings) {
    let inside = false
    for (const ring of rings) {
      if (trace(ring, true)) inside = !inside
    }
    if (inside) consider(0, 0, 0)
  }

  const coords = geometry.coordinates
  switch (geometry.type) {
    case 'Point': trace([coords]); break
    case 'MultiPoint': for (const point of coords) trace([point]); break
    case 'LineString': trace(coords); break
    case 'MultiLineString': for (const line of coords) trace(line); break
    case 'Polygon': polygon(coords); break
    case 'MultiPolygon': for (const rings of coords) polygon(rings); break
  }
  return best
}

function closer(candidate, best) {
  return candidate.offset < best.offset || (candidate.offset === best.offset && candidate.along < best.along)
}

// Even full road closures can be labelled "delays unlikely" on quiet streets.
function isLowImpact(p) {
  if (!/^no carriageway incursion$/i.test(String(p.traffman).trim())) return false
  const delay = String(p.delay ?? '').trim()
  if (delay ? !/^(delays? unlikely|no delays? likely)$/i.test(delay) : Number(p.impact) !== 1) return false
  if (Number(p.impact) > 1 || Number(p.max_impact) > 1) return false
  const restriction = /cycl|bike|shared[- ]use|greenway|bridleway|clos(?:ed|ure|ing)|diver(?:sion|t)|restrict|obstruct|block|narrow|traffic (?:lights?|signals?)|stop\s*\/?\s*go|no (?:access|entry)/i
  return !restriction.test(p.works_desc ?? '')
}

export async function auditRoadworks({path, date}, { load = readTile, cancelled = () => false } = {}) {
  const [start, end] = dayBounds(date)
  const pending = tileIndex(path).values()
  const matches = new Map()
  let failed = false
  async function worker() {
    for (const tile of pending) {
      if (failed || cancelled()) return
      const features = await load(tile, start, end)
      for (const feature of features) {
        const {geometry, properties: p} = feature
        const key = p?.id ?? feature.id ?? p?.works_ref
        if (!p || key == null || !geometry?.coordinates) continue
        if ([7, 8].includes(Number(p.works_state)) || Date.parse(p.end_date) < start ||
            Date.parse(p.start_date) >= end || (p.region && p.region !== 'GB')) continue
        const id = String(key)
        // Keep a warning if any geometry for the same work reports a restriction.
        const lowImpact = isLowImpact(p) && matches.get(id)?.lowImpact !== false
        if (!lowImpact && matches.has(id)) matches.get(id).lowImpact = false
        for (const segment of tile.segments) {
          const match = closestWork(geometry, segment)
          const best = matches.get(id)
          if (!match || (best && !closer(match, best))) continue
          matches.set(id, {
            id, ...match, lowImpact, road: p.road_name || 'Unnamed road',
            traffic: p.traffman, delay: p.delay, description: p.works_desc,
            start: p.start_date, end: p.end_date, reference: p.works_ref
          })
        }
      }
    }
  }
  try {
    await Promise.all(Array.from({length: 5}, worker))
  } catch (error) {
    failed = true
    throw error
  }
  return [...matches.values()].sort((a, b) => a.along - b.along)
}
