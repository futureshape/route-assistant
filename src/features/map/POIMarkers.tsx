import { Marker } from '@vis.gl/react-google-maps'
import {
  Bed,
  Beer,
  Bike,
  Binoculars,
  Bus,
  CircleParking,
  CirclePause,
  Coffee,
  CreditCard,
  Cross,
  Droplets,
  Flag,
  FlagTriangleRight,
  Fuel,
  Grape,
  Hospital,
  Landmark,
  Library,
  MapPin,
  Mountain,
  MoveLeft,
  MoveRight,
  MapPinned,
  SquareParking,
  ShoppingBag,
  ShoppingCart,
  ShowerHead,
  Signpost,
  Square,
  Tent,
  Toilet,
  Trees,
  TriangleAlert,
  UtensilsCrossed,
  Users,
  Waves,
  ShieldCheck,
  Ship
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { createMarkerIcon } from './marker-icon'
import type { POI, MarkerState, MarkerStates } from '@/types/poi'
import type { RideWithGPSPOIType } from '@/lib/poi-providers'

interface POIMarkersProps {
  markers: POI[]
  markerStates: MarkerStates
  routeColor: string
  onMarkerClick: (poi: POI) => void
  getMarkerKey: (poi: POI) => string
}

const POI_TYPE_ICONS: Record<RideWithGPSPOIType, LucideIcon> = {
  camping: Tent,
  lodging: Bed,
  parking: SquareParking,
  food: UtensilsCrossed,
  viewpoint: Binoculars,
  restroom: Toilet,
  generic: MapPin,
  aid_station: Flag,
  bar: Beer,
  bike_shop: Bike,
  bike_parking: CircleParking,
  convenience_store: ShoppingBag,
  first_aid: Cross,
  hospital: Hospital,
  rest_stop: CirclePause,
  trailhead: Signpost,
  geocache: MapPinned,
  water: Droplets,
  control: ShieldCheck,
  winery: Grape,
  start: FlagTriangleRight,
  stop: Square,
  finish: Flag,
  atm: CreditCard,
  caution: TriangleAlert,
  coffee: Coffee,
  ferry: Ship,
  gas: Fuel,
  library: Library,
  monument: Landmark,
  park: Trees,
  segment_start: MoveRight,
  segment_end: MoveLeft,
  shopping: ShoppingCart,
  shower: ShowerHead,
  summit: Mountain,
  swimming: Waves,
  transit: Bus,
  bikeshare: Users
}

function getMarkerFillColor(state: MarkerState, routeColor: string) {
  if (state === 'existing') return '#6b7280'
  if (state === 'selected') return '#22c55e'
  return routeColor
}

function getPOITypeIcon(poiTypeName?: string): LucideIcon {
  if (!poiTypeName) return POI_TYPE_ICONS.generic
  return POI_TYPE_ICONS[poiTypeName as RideWithGPSPOIType] || POI_TYPE_ICONS.generic
}

// Helper: get marker icon based on state and POI type
function getMarkerIcon(state: MarkerState, routeColor: string, poiTypeName?: string) {
  const markerSize = state === 'existing' ? 28 : 32
  const markerFill = getMarkerFillColor(state, routeColor)
  const markerIcon = getPOITypeIcon(poiTypeName)

  return createMarkerIcon(markerIcon, markerFill, markerSize)
}

export function POIMarkers({
  markers,
  markerStates,
  routeColor,
  onMarkerClick,
  getMarkerKey
}: POIMarkersProps) {
  return (
    <>
      {markers.map((poi) => {
        const markerKey = getMarkerKey(poi)
        const markerState = markerStates[markerKey] || 'suggested'

        return (
          <Marker
            key={markerKey}
            position={{ lat: poi.lat, lng: poi.lng }}
            title={poi.name}
            icon={getMarkerIcon(markerState, routeColor, poi.poi_type_name)}
            onClick={() => onMarkerClick(poi)}
          />
        )
      })}
    </>
  )
}
