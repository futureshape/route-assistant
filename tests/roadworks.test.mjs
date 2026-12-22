import { test } from 'node:test'
import assert from 'node:assert/strict'
import { auditRoadworks, dayBounds } from '../roadworks.mjs'

const date = '2026-06-10'
const path = [{ lat: 51.5, lng: -0.02 }, { lat: 51.5, lng: 0.02 }]
const feature = (id, lng, lat = 51.5, props = {}) => ({
  geometry: { type: 'Point', coordinates: [lng, lat] },
  properties: { id, region: 'GB', ...props }
})

test('uses London calendar days through both clock changes', () => {
  assert.deepEqual(dayBounds('2026-03-29'), [Date.parse('2026-03-29T00:00Z'), Date.parse('2026-03-29T23:00Z')])
  assert.deepEqual(dayBounds('2026-10-25'), [Date.parse('2026-10-24T23:00Z'), Date.parse('2026-10-26T00:00Z')])
  assert.throws(() => dayBounds('2026-02-29'), /valid route date/)
})

test('projects onto sparse segments, deduplicates across tiles and sorts by route distance', async () => {
  const features = [feature(1, 0.01), feature(2, -0.01, 51.5004), feature(3, 0, 51.5005), feature(4, -0.022)]
  const works = await auditRoadworks({ path, date }, { load: async () => features })
  assert.deepEqual(works.map(w => w.id), ['2', '1'])
  assert.equal(Math.round(works[0].offset), 44)
  assert.equal(Math.round(works[0].along), 692)
})

test('checks across a tile boundary even when both endpoints are on the same side', async () => {
  const route = [{ lat: 51.5, lng: -0.0001 }, { lat: 51.501, lng: -0.0001 }]
  const works = await auditRoadworks({ path: route, date }, {
    load: async ({ x }) => x === 4096 ? [feature(1, 0.0001)] : []
  })
  assert.equal(works.length, 1)
})

test('omits cancelled, completed and out-of-day works', async () => {
  const rows = [{works_state: 7}, {works_state: 8}, {start_date: '2026-06-10T23:00Z'},
    {end_date: '2026-06-09T22:59Z'}, {start_date: '2026-06-09T23:01Z'}]
  const works = await auditRoadworks({ path, date }, { load: async () => rows.map((p,i) => feature(i, 0, 51.5, p)) })
  assert.deepEqual(works.map(w => w.id), ['4'])
})

test('rejects routes outside the UK before fetching and accepts Northern Ireland', async () => {
  const belfast = {lat: 54.6, lng: -5.93}
  const dublin = {lat: 53.35, lng: -6.26}
  const options = { load: async () => [] }
  await assert.rejects(auditRoadworks({path: [belfast, dublin], date}, options), /UK routes/)
  assert.deepEqual(await auditRoadworks({path: [belfast, {...belfast, lat: 54.601}], date}, options), [])
})

test('fails the audit when one tile fails', async () => {
  await assert.rejects(auditRoadworks({ path, date }, { load: async ({ x }) => {
    if (x === 4096) throw new Error('offline')
    return []
  }}), /offline/)
})

test('mixed tiles retain crossing lines, areas and points and use the closest geometry per ID', async () => {
  const shape = (id, type, coordinates) => ({ properties: {id}, geometry: {type, coordinates} })
  const crossing = [[0,51.49],[0,51.51]]
  const box = width => [[-width,51.49],[width,51.49],[width,51.51],[-width,51.51],[-width,51.49]]
  const features = [
    feature(1, 0, 51.5003),
    shape(1, 'LineString', crossing),
    shape(2, 'Polygon', [box(0.03)]),
    shape(3, 'MultiPolygon', [[box(0.04), box(0.03)]]),
    shape(4, 'MultiLineString', [[[0.0203,51.49],[0.0203,51.51]]]),
    shape(5, 'MultiPoint', crossing),
    feature(6, -0.01),
    shape(7, 'Polygon', [box(0.005)]),
    feature(undefined, 0),
    { ...feature(undefined, 0.012), id: 8 }
  ]
  const works = await auditRoadworks({ path, date }, { load: async () => features })
  assert.deepEqual(works.map(w => w.id), ['2','6','7','1','8','4'])
  assert.equal(works[0].along, 0)
  assert.equal(works[2].offset, 0)
  assert.equal(works[3].offset, 0)
  assert.equal(works[3].lat, 51.5)
  assert.equal(Math.round(works[5].offset), 21)
})

test('only marks works low impact with both signals and no conflicting warnings', async () => {
  const quiet = { traffman: 'No carriageway incursion', delay: 'delays unlikely' }
  const rows = [
    quiet, { ...quiet, delay: undefined, impact: 1 },
    { ...quiet, traffman: 'Road closure' }, { ...quiet, traffman: 'Some carriageway incursion' },
    { ...quiet, delay: 'delays possible' }, { ...quiet, max_impact: 3 },
    { ...quiet, works_desc: 'Cycle lane affected' }, { ...quiet, works_desc: 'Proposed closure' },
    { ...quiet, delay: undefined }, { delay: 'delays unlikely' }
  ]
  const works = await auditRoadworks({ path, date }, {
    load: async () => rows.map((p, id) => feature(id, 0, 51.5, p))
  })
  assert.equal(works.length, rows.length)
  assert.deepEqual(works.filter(w => w.lowImpact).map(w => w.id), ['0', '1'])
})
