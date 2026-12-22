require('dotenv').config();
const express = require('express');
const rateLimit = require('express-rate-limit');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const lusca = require('lusca');
const axios = require('axios');
const polyline = require('@mapbox/polyline');
const qs = require('qs');
const path = require('path');
const crypto = require('crypto');
const { getRideWithGPSTypeId, mapGoogleTypeToRideWithGPS, mapOSMAmenityToRideWithGPS } = require('./poi-type-mapping');
const { getDatabase } = require('./db');
const userService = require('./user-service');
const emailService = require('./email-service');

const app = express();

// Optional trust proxy configuration (needed when running behind load balancers or CDNs)
const trustProxyEnv = process.env.TRUST_PROXY;
if (typeof trustProxyEnv !== 'undefined') {
  let trustProxyValue;
  if (trustProxyEnv === 'true' || trustProxyEnv === '1') {
    trustProxyValue = true;
  } else if (trustProxyEnv === 'false' || trustProxyEnv === '0') {
    trustProxyValue = false;
  } else if (!Number.isNaN(Number(trustProxyEnv))) {
    trustProxyValue = Number(trustProxyEnv);
  } else {
    // Express accepts strings like 'loopback', '127.0.0.1', etc.
    trustProxyValue = trustProxyEnv;
  }
  app.set('trust proxy', trustProxyValue);
  console.log(`[Server] trust proxy set to ${trustProxyValue}`);
}

// Environment detection
const isProd = process.env.NODE_ENV === 'production';
// Rate limiting to mitigate DoS attacks (CodeQL recommendation)
// Configurable via env vars: RATE_LIMIT_WINDOW_MINUTES and RATE_LIMIT_MAX
const rateLimitWindowMinutes = parseInt(process.env.RATE_LIMIT_WINDOW_MINUTES, 10) || 15;
// Use a higher default in development to avoid blocking local workflows
const defaultRateLimitMax = isProd ? 100 : 1000;
const rateLimitMax = parseInt(process.env.RATE_LIMIT_MAX, 10) || defaultRateLimitMax;
// Create a shared key generator for rate limiting (used in options and handler)
function getRateLimitKey(req) {
  // Prefer Express's ip (respects trust proxy settings when configured)
  if (req.ip) {
    return req.ip;
  }

  // Fallback to forwarded headers manually
  const xff = req.headers['x-forwarded-for'];
  if (xff && typeof xff === 'string') {
    const first = xff.split(',')[0]?.trim();
    if (first) {
      return first;
    }
  }

  // Final fallback to socket information
  return req.connection?.remoteAddress || req.socket?.remoteAddress || 'unknown';
}

const rateLimitOptions = {
  windowMs: rateLimitWindowMinutes * 60 * 1000,
  max: rateLimitMax,
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
  keyGenerator: getRateLimitKey,
};

// Optional verbose logging controlled by env var
if (process.env.RATE_LIMIT_DEBUG === '1') {
  rateLimitOptions.handler = (req, res) => {
    const ip = req.ip || req.headers['x-forwarded-for'] || req.connection?.remoteAddress || 'unknown';
    console.warn('[RateLimit] limit exceeded', {
      ip,
      key: getRateLimitKey(req),
      method: req.method,
      url: req.originalUrl || req.url,
      x_forwarded_for: req.headers['x-forwarded-for'] || null,
    });
    res.status(429).json({ error: 'Too many requests, please try again later' });
  };

  rateLimitOptions.onLimitReached = (req) => {
    const ip = req.ip || req.headers['x-forwarded-for'] || req.connection?.remoteAddress || 'unknown';
    console.warn('[RateLimit] onLimitReached', {
      ip,
      key: getRateLimitKey(req),
      url: req.originalUrl || req.url,
    });
  };
}

// Create limiter with optional debugging hooks
const limiter = rateLimit(rateLimitOptions);

// Apply rate limiter to all requests
app.use(limiter);
const PORT = process.env.PORT || 3001;
const fs = require('fs');
const clientRoot = __dirname;
const clientDist = path.join(__dirname, 'dist');
let viteServer = null; // in dev, populated with Vite middleware

// Places API FieldMask to request specific fields (do not use env var per user request)
// API reference: https://developers.google.com/maps/documentation/places/web-service/nearby-search
// Include coordinates so the frontend can render markers
// Include editorialSummary for description field
// Per planning-oriented UX, we only use "regular" hours and do not request/consider "current" hours
const GOOGLE_PLACES_FIELDMASK = 'places.displayName,places.googleMapsUri,places.location,places.primaryType,places.editorialSummary,places.regularOpeningHours.weekdayDescriptions';

// Strict helper: convert route.track_points -> [[lat,lng],...]
// Per user instruction, do NOT use heuristics. Only consider `route.track_points` if present.
function coordsFromTrackPoints(route){
  const out = [];
  if (!route || !Array.isArray(route.track_points)) return out;
  for (const p of route.track_points){
    // RWGPS track_points use x = longitude, y = latitude
    const lat = p.y;
    const lon = p.x;
    if (lat == null || lon == null) continue;
    const nlat = parseFloat(lat);
    const nlon = parseFloat(lon);
    if (Number.isFinite(nlat) && Number.isFinite(nlon)) out.push([nlat, nlon]);
  }
  return out;
}

function downsampleEncodedPolyline(encodedPolyline, maxPoints = 500) {
  if (!encodedPolyline || typeof encodedPolyline !== 'string') {
    return encodedPolyline;
  }

  try {
    const coords = polyline.decode(encodedPolyline);
    if (coords.length <= maxPoints) {
      return encodedPolyline;
    }

    const step = Math.max(1, Math.ceil(coords.length / maxPoints));
    const reduced = [];

    for (let i = 0; i < coords.length; i += step) {
      reduced.push(coords[i]);
    }

    const last = coords[coords.length - 1];
    const finalPoint = reduced[reduced.length - 1];
    if (!finalPoint || finalPoint[0] !== last[0] || finalPoint[1] !== last[1]) {
      reduced.push(last);
    }

    return polyline.encode(reduced);
  } catch {
    return encodedPolyline;
  }
}

function parsePositiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const GOOGLE_ROUTE_MAX_POINTS = parsePositiveIntEnv('GOOGLE_ROUTE_MAX_POINTS', 500);
const OSM_ROUTE_MAX_POINTS = parsePositiveIntEnv('OSM_ROUTE_MAX_POINTS', 800);

function logAxiosError(label, err){
  const resp = err?.response;
  if (resp){
    const status = resp.status;
    const type = resp.headers && resp.headers['content-type'];
    let snippet = '';
    try{
      if (type && type.includes('application/json')) snippet = JSON.stringify(resp.data).slice(0,1000);
      else if (typeof resp.data === 'string') snippet = resp.data.replace(/\s+/g,' ').slice(0,500);
      else snippet = String(resp.data).slice(0,500);
    }catch(e){ snippet = String(resp.data).slice(0,200); }
    console.error(`${label} - status=${status} content-type=${type} snippet=${snippet}`);
  } else {
    console.error(label, err && err.message ? err.message : err);
  }
}

function getOpeningHoursSummaryFromPlace(place = {}) {
  // Use ONLY regular opening hours for planning purposes; ignore currentOpeningHours entirely
  const regularOpeningHours = place.regularOpeningHours || {};
  const descriptions = regularOpeningHours.weekdayDescriptions;

  if (Array.isArray(descriptions) && descriptions.length > 0) {
    return `Regular hours:\n${descriptions.join('\n')}`;
  }

  return '';
}

if (!process.env.RWGPS_CLIENT_ID || !process.env.RWGPS_CLIENT_SECRET || !process.env.GOOGLE_API_KEY) {
  console.warn('Missing env vars. See .env.example');
}

// POI Provider Configuration
const ENABLED_POI_PROVIDERS = (process.env.ENABLED_POI_PROVIDERS || 'google,osm').split(',').map(p => p.trim());
console.log('Enabled POI providers:', ENABLED_POI_PROVIDERS);

// In production serve built client; in dev Vite middleware will be attached later
app.use(express.static(clientDist, { index: false }));
// Note: public static files will be served after Vite middleware in dev mode
const requestBodyLimit = process.env.REQUEST_BODY_LIMIT || '2mb';
app.use(express.json({ limit: requestBodyLimit }));
app.use(express.urlencoded({ limit: requestBodyLimit, extended: true }));
app.use(cookieParser());
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-secret',
  resave: false,
  saveUninitialized: true, // Enable session creation for CSRF tokens
}));

// Test Mode Authentication Endpoint
// This allows E2E tests to simulate OAuth callback using a test token
if (process.env.TEST_MODE === 'true') {
  console.log('[Server] TEST_MODE enabled - test authentication endpoint available at /auth/test');
  
  app.get('/auth/test', async (req, res) => {
    const testToken = process.env.TEST_OAUTH_TOKEN;
    
    if (!testToken) {
      return res.status(500).send('TEST_OAUTH_TOKEN not configured');
    }
    
    try {
      console.log('[TestMode] Simulating OAuth callback with test token');
      
      // Fetch user info from RideWithGPS using the test token
      const userResponse = await axios.get('https://ridewithgps.com/api/v1/users/current.json', {
        headers: { Authorization: `Bearer ${testToken}`, Accept: 'application/json' }
      });
      
      const rwgpsUser = userResponse.data.user;
      console.log(`[TestMode] Fetched user from RideWithGPS: ${rwgpsUser.name}`);
      
      // Create session with real user data (same as OAuth callback)
      req.session.rwgps = {
        access_token: testToken,
        token_type: 'Bearer',
        scope: 'read',
        created_at: Date.now(),
      };
      
      // Find or create user in database using userService
      let dbUser = userService.findUserByRwgpsId(rwgpsUser.id);
      
      if (!dbUser) {
        console.log(`[TestMode] Creating new test user: ${rwgpsUser.name}`);
        // Create user with active status for testing
        dbUser = userService.createUser(rwgpsUser.id, rwgpsUser.email, 'active', 'user');
        
        // Always verify email for test users (bypass email verification requirement)
        const db = getDatabase();
        const updateResult = db.prepare('UPDATE users SET email_verified = 1 WHERE rwgps_user_id = ?').run(rwgpsUser.id);
        console.log(`[TestMode] Email auto-verified for test user, updated ${updateResult.changes} rows`);
        dbUser = userService.findUserByRwgpsId(rwgpsUser.id);
      } else {
        console.log(`[TestMode] User already exists: ${rwgpsUser.name}`);
        // Also verify email for existing test users if not already verified
        if (!dbUser.email_verified) {
          const db = getDatabase();
          const updateResult = db.prepare('UPDATE users SET email_verified = 1 WHERE rwgps_user_id = ?').run(rwgpsUser.id);
          console.log(`[TestMode] Email auto-verified for existing test user, updated ${updateResult.changes} rows`);
          dbUser = userService.findUserByRwgpsId(rwgpsUser.id);
        }
      }
      
      req.session.user = {
        dbId: dbUser.id,
        rwgpsUserId: dbUser.rwgps_user_id,
        name: rwgpsUser.name, // Name comes from RideWithGPS API, not stored in DB
        email: dbUser.email,
        emailVerified: dbUser.email_verified === 1,
        status: dbUser.status,
        role: dbUser.role,
      };
      
      console.log(`[TestMode] Authenticated as ${rwgpsUser.name} (RWGPS ID: ${rwgpsUser.id}, status: ${dbUser.status}, emailVerified: ${dbUser.email_verified})`);
      
      // Redirect to home page (same as real OAuth)
      res.redirect('/');
    } catch (error) {
      console.error('[TestMode] Failed to authenticate with test token:', error.message);
      if (error.response?.status) {
        console.error(`[TestMode] RideWithGPS API returned status ${error.response.status}`);
      }
      res.status(500).send('Test authentication failed');
    }
  });
}

// CSRF Protection Setup - Using lusca.csrf() as recommended by security audit
app.use(lusca.csrf());

// Provide CSRF token endpoint
app.get('/api/csrf-token', (req, res) => {
  res.json({ 
    csrfToken: res.locals._csrf
  });
});

// CSRF protection is now applied globally via lusca middleware
const csrfProtection = (req, res, next) => next(); // No-op since lusca handles it globally

// RideWithGPS OAuth endpoints
app.get('/auth/ridewithgps', (req, res) => {
  const redirectUri = process.env.RWGPS_REDIRECT_URI || `${req.protocol}://${req.get('host')}/auth/ridewithgps/callback`;
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: process.env.RWGPS_CLIENT_ID,
    redirect_uri: redirectUri,
  }).toString();
  res.redirect(`https://ridewithgps.com/oauth/authorize?${params}`);
});

app.get('/auth/ridewithgps/callback', async (req, res) => {
  const code = req.query.code;
  if (!code) return res.status(400).send('Missing code');
  try {
    const redirectUri = process.env.RWGPS_REDIRECT_URI || `${req.protocol}://${req.get('host')}/auth/ridewithgps/callback`;
    // First attempt: client credentials in POST body
    let tokenRes;
    try{
      tokenRes = await axios.post('https://ridewithgps.com/oauth/token', qs.stringify({
        grant_type: 'authorization_code',
        code,
        client_id: process.env.RWGPS_CLIENT_ID,
        client_secret: process.env.RWGPS_CLIENT_SECRET,
        redirect_uri: redirectUri,
      }), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
      });
    } catch(e){
      // swallow and try fallback below
      logAxiosError('Token exchange initial attempt failed', e);
    }

    // If no access_token returned, try with HTTP Basic auth (some providers require this)
    if (!tokenRes || !tokenRes.data || !tokenRes.data.access_token){
      try{
        const basic = Buffer.from(`${process.env.RWGPS_CLIENT_ID}:${process.env.RWGPS_CLIENT_SECRET}`).toString('base64');
        tokenRes = await axios.post('https://ridewithgps.com/oauth/token', qs.stringify({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
        }), {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Authorization': `Basic ${basic}` }
        });
      } catch(e){
        logAxiosError('Token exchange fallback (Basic auth) failed', e);
      }
    }

    if (!tokenRes || !tokenRes.data || !tokenRes.data.access_token){
      console.error('Token exchange did not return access_token; check client_id/secret and redirect URI');
      return res.status(500).send('OAuth token exchange failed: missing access token');
    }

    // Log successful token exchange (with FULL token for debugging)
    const token = tokenRes.data.access_token;
    console.log(`[OAuth] Token exchange successful. FULL Access token: ${token}`);
    console.log(`[OAuth] Token data keys:`, Object.keys(tokenRes.data));
    if (tokenRes.data.expires_in) {
      console.log(`[OAuth] Token expires in: ${tokenRes.data.expires_in} seconds`);
    }

    // Fetch user info from RideWithGPS
    const userInfoRes = await axios.get('https://ridewithgps.com/api/v1/users/current.json', {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
    });
    
    const rwgpsUser = userInfoRes.data.user;
    const rwgpsUserId = parseInt(rwgpsUser.id, 10);
    
    if (!Number.isInteger(rwgpsUserId) || rwgpsUserId <= 0) {
      console.error(`[OAuth] Invalid RideWithGPS user ID: ${rwgpsUser.id}`);
      return res.status(400).send('Invalid user ID from RideWithGPS');
    }
    
    console.log(`[OAuth] RideWithGPS user ID: ${rwgpsUserId}, name: ${rwgpsUser.name}`);
    
    // Check if user exists in our database
    let dbUser = userService.findUserByRwgpsId(rwgpsUserId);
    
    if (!dbUser) {
      // Create new user in waitlist status
      console.log(`[OAuth] Creating new user record for RWGPS ID: ${rwgpsUserId}`);
      dbUser = userService.createUser(rwgpsUserId, null, 'waitlist', 'user');
    }
    
    console.log(`[OAuth] User status: ${dbUser.status}, role: ${dbUser.role}, has email: ${!!dbUser.email}`);

    // Store tokens and user info in session
    req.session.rwgps = tokenRes.data;
    req.session.user = {
      dbId: dbUser.id,
      rwgpsUserId: dbUser.rwgps_user_id,
      name: rwgpsUser.name,
      email: dbUser.email,
      emailVerified: dbUser.email_verified ? true : false,
      status: dbUser.status,
      role: dbUser.role,
      needsEmail: !dbUser.email
    };
    
    res.redirect('/');
  } catch (err) {
    // Better error logging: show status and a small sanitized snippet
    const resp = err?.response;
    if (resp) {
      const status = resp.status;
      const type = resp.headers && resp.headers['content-type'];
      let snippet = '';
      try {
        if (type && type.includes('application/json')) snippet = JSON.stringify(resp.data).slice(0, 1000);
        else if (typeof resp.data === 'string') snippet = resp.data.replace(/\s+/g,' ').slice(0, 500);
        else snippet = String(resp.data).slice(0, 500);
      } catch (e) { snippet = String(resp.data).slice(0, 200); }
      console.error(`OAuth token exchange failed: status=${status} content-type=${type} snippet=${snippet}`);
    } else {
      console.error('OAuth token exchange error', err.message);
    }
    res.status(500).send('OAuth token exchange failed; check server logs for details');
  }
});

// Proxy to list routes
app.get('/api/routes', requireAuth, requireAccess, async (req, res) => {
  try {
    // Fetch all pages of routes using pagination
    let allRoutes = [];
    let page = 1;
    let hasMorePages = true;
    const perPage = 20; // I think RideWithGPS max is 20
    const maxPages = 100; // Safety limit to prevent infinite loops
    
    while (hasMorePages && page <= maxPages) {
      const r = await axios.get('https://ridewithgps.com/api/v1/routes.json', {
        headers: { Authorization: `Bearer ${req.session.rwgps.access_token}`, Accept: 'application/json' },
        params: { per_page: perPage, page: page }
      });
      
      const routes = r.data.routes || [];
      allRoutes = allRoutes.concat(routes);
      
      // Check if there are more pages
      // RideWithGPS API returns results_count and we can determine if there are more pages
      // by checking if we got a full page of results
      if (routes.length < perPage) {
        hasMorePages = false;
      } else {
        page++;
      }
      
      console.log(`Fetched page ${page - 1}, got ${routes.length} routes, total so far: ${allRoutes.length}`);
    }
    
    console.log(`Finished fetching all routes, total: ${allRoutes.length}`);
    res.json({ routes: allRoutes });
  } catch (err) {
  logAxiosError('Failed to fetch routes', err);
  res.status(500).send({ error: 'Failed to fetch routes' });
  }
});

// Proxy to fetch route details (including polyline or track points)
app.get('/api/route/:id', requireAuth, requireAccess, async (req, res) => {
  try {
    const id = req.params.id;
    
    // Fetch route with API version 3 to get POIs in extras format
    const r = await axios.get(`https://ridewithgps.com/routes/${id}.json`, {
      headers: { 
        Authorization: `Bearer ${req.session.rwgps.access_token}`, 
        Accept: 'application/json',
        'x-rwgps-api-version': '3'
      }
    });
    const data = r.data;

    // Extract existing POIs from the "extras" array format
    const existingPOIs = [];
    if (data.extras && Array.isArray(data.extras)) {
      for (const extra of data.extras) {
        if (extra.type === 'point_of_interest' && extra.point_of_interest) {
          // Add POI with "existing" type for frontend display
          const poi = {
            ...extra.point_of_interest,
            poiSource: 'existing' // Mark as existing POI
          };
          existingPOIs.push(poi);
        }
      }
    }

    // If the route lacks an encoded polyline, build one strictly from route.track_points
    try {
      if (data && data.route && !data.route.encoded_polyline) {
        const coords = coordsFromTrackPoints(data.route);
        if (coords.length > 0) {
          data.route.encoded_polyline = polyline.encode(coords);
        }
      }
    } catch (e) {
      console.warn('Failed to build polyline from route.track_points', e && e.message);
    }

    // Add enhanced elevation data with coordinates for chart-map synchronization
    let elevationData = [];
    if (data && data.route && Array.isArray(data.route.track_points)) {
      elevationData = data.route.track_points.map((point, index) => ({
        distance: point.d || 0, // Distance in meters
        elevation: point.e || 0, // Elevation in meters
        lat: point.y || 0, // Latitude (RWGPS uses y for latitude)
        lng: point.x || 0, // Longitude (RWGPS uses x for longitude)
        index
      })).filter(point => 
        point.distance !== undefined && 
        point.elevation !== undefined &&
        point.lat !== 0 &&
        point.lng !== 0
      );
    }

    // Add elevation data and existing POIs to the response
    const response = {
      ...data,
      elevationData,
      existingPOIs // Include existing POIs for frontend display
    };

    return res.json(response);
  } catch (err) {
  logAxiosError('Failed to fetch route', err);
  return res.status(500).send({ error: 'Failed to fetch route' });
  }
});

// PATCH route with POIs to RideWithGPS
app.patch('/api/route/:id/pois', csrfProtection, requireAuth, requireAccess, async (req, res) => {
  const routeId = req.params.id;
  const { pois } = req.body;
  
  console.log(`[PATCH POIs] Starting PATCH for route ${routeId} with ${pois?.length || 0} POIs`);
  
  if (!pois || !Array.isArray(pois)) {
    console.log('[PATCH POIs] Error: Invalid POIs data');
    return res.status(400).send({ error: 'POIs must be an array' });
  }
  
  try {
    // First, get the current route data to fetch existing POIs
    // need 'x-rwgps-api-version': '3' so that we get POIs in the same format that we send them back
    console.log(`[PATCH POIs] Fetching current route data for route ${routeId}`);
    const routeResponse = await axios.get(`https://ridewithgps.com/routes/${routeId}.json`, {
      headers: { Authorization: `Bearer ${req.session.rwgps.access_token}`, Accept: 'application/json', 'x-rwgps-api-version': '3' }
    });
    
    const routeData = routeResponse.data;
    console.log(`[PATCH POIs] Retrieved route data: ${routeData.route?.name || 'unnamed'}`);
    // console.log(`[PATCH POIs] Retrieved route data: ${JSON.stringify(routeData, null, 2)}`);
    
    // Get current user ID (we only need this for the POI format)
    console.log('[PATCH POIs] Fetching current user data');
    const userResponse = await axios.get('https://ridewithgps.com/api/v1/users/current.json', {
      headers: { Authorization: `Bearer ${req.session.rwgps.access_token}`, Accept: 'application/json' }
    });
    
    const currentUserId = userResponse.data.user?.id;
    console.log(`[PATCH POIs] Current user ID: ${currentUserId}`);
    
    if (!currentUserId) {
      console.log('[PATCH POIs] Error: Could not get current user ID');
      return res.status(500).send({ error: 'Could not get current user ID' });
    }
    
    // Extract existing POIs from the "extras" array format (top level, not under route)
    const existingPOIs = [];
    if (routeData.extras && Array.isArray(routeData.extras)) {
      for (const extra of routeData.extras) {
        if (extra.type === 'point_of_interest' && extra.point_of_interest) {
          // Keep the POI object as-is, don't change any keys
          existingPOIs.push(extra.point_of_interest);
        }
      }
    }
    
    console.log(`[PATCH POIs] Existing POIs count: ${existingPOIs.length}`);
    console.log(`[PATCH POIs] Existing POIs JSON:`, JSON.stringify(existingPOIs, null, 2));
    
    // Prepare new POIs for RideWithGPS format
    // Type mapping now happens in the POI provider on the frontend
    const formattedNewPOIs = pois.map(poi => {
      const poiTypeName = poi.poi_type_name || 'generic';
      const poiTypeId = getRideWithGPSTypeId(poiTypeName);
      
      console.log(`[PATCH POIs] Formatting POI "${poi.name}": type "${poiTypeName}" (ID: ${poiTypeId})`);
      
      return {
        lat: poi.lat,
        lng: poi.lng,
        name: poi.name,
        description: poi.description || '',
        url: poi.url || '',
        poi_type: poiTypeId,
        poi_type_name: poiTypeName,
        user_id: currentUserId
      };
    });
    
    console.log(`[PATCH POIs] Formatted new POIs:`, JSON.stringify(formattedNewPOIs, null, 2));
    
    // Merge existing POIs with new ones
    const allPOIs = [...existingPOIs, ...formattedNewPOIs];
    
    // Create PATCH payload with complete POI array
    const patchPayload = {
      route: {
        points_of_interest: allPOIs
      }
    };
    
    console.log(`[PATCH POIs] Sending PATCH request to RideWithGPS for route ${routeId}`);
    console.log(`[PATCH POIs] Total POIs: ${allPOIs.length} (${existingPOIs.length} existing + ${formattedNewPOIs.length} new)`);
    
    // Log the complete PATCH payload for debugging
    console.log(`[PATCH POIs] PATCH PAYLOAD:`, JSON.stringify(patchPayload, null, 2));
    
    // Send PATCH request to RideWithGPS - use the web URL format, not API URL
    const patchUrl = `https://ridewithgps.com/routes/${routeId}.json`;
    console.log(`[PATCH POIs] PATCH URL: ${patchUrl}`);
    
    const patchResponse = await axios.patch(patchUrl, patchPayload, {
      headers: { 
        Authorization: `Bearer ${req.session.rwgps.access_token}`, 
        Accept: 'application/json',
        'Content-Type': 'application/json'
      }
    });
    
    console.log(`[PATCH POIs] PATCH request successful: status ${patchResponse.status}`);
    console.log(`[PATCH POIs] Response data:`, JSON.stringify(patchResponse.data).slice(0, 200) + '...');
    
    res.json({ success: true, addedPOIs: formattedNewPOIs.length, totalPOIs: allPOIs.length });
    
  } catch (err) {
    console.error('[PATCH POIs] Error occurred:', err.message);
    logAxiosError('Failed to patch route with POIs', err);
    res.status(500).send({ error: 'Failed to update route with POIs' });
  }
});

// Authorization middleware
function requireAuth(req, res, next) {
  if (!req.session.rwgps || !req.session.rwgps.access_token) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  next();
}

function requireAccess(req, res, next) {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  
  const dbUser = userService.findUserByRwgpsId(req.session.user.rwgpsUserId);
  if (!dbUser || !userService.hasAccess(dbUser)) {
    let message = 'Access to this application is restricted.';
    
    if (dbUser?.status === 'waitlist') {
      message = 'Your account is on the waitlist. You will be notified when access is granted.';
    } else if (dbUser?.email && !dbUser?.email_verified && ['beta', 'active'].includes(dbUser.status)) {
      message = 'Please verify your email address to access the application. Check your inbox for the verification link.';
    }
    
    return res.status(403).json({ 
      error: 'Access denied', 
      status: dbUser?.status || 'unknown',
      emailVerified: dbUser?.email_verified || false,
      message
    });
  }
  
  // Update session with latest user data
  req.session.user.status = dbUser.status;
  req.session.user.role = dbUser.role;
  req.session.user.email = dbUser.email;
  req.session.user.emailVerified = dbUser.email_verified ? true : false;
  
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  
  const dbUser = userService.findUserByRwgpsId(req.session.user.rwgpsUserId);
  if (!dbUser || !userService.isAdmin(dbUser)) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  
  next();
}

// Expose session info for debugging
app.get('/api/session', (req, res) => {
  const authenticated = !!(req.session.rwgps && req.session.rwgps.access_token);
  
  if (!authenticated) {
    return res.json({ authenticated: false });
  }
  
  // Refresh user data from database to ensure latest status/role
  if (req.session.user && req.session.user.rwgpsUserId) {
    const dbUser = userService.findUserByRwgpsId(req.session.user.rwgpsUserId);
    if (dbUser) {
      // Update session with latest user data
      req.session.user.status = dbUser.status;
      req.session.user.role = dbUser.role;
      req.session.user.email = dbUser.email;
      req.session.user.emailVerified = dbUser.email_verified ? true : false;
    }
  }
  
  // Return user info including status
  res.json({ 
    authenticated: true,
    user: req.session.user || null
  });
});

// Provide Google Maps API key to client
app.get('/api/google-maps-key', (req, res) => {
  res.json({ apiKey: process.env.GOOGLE_API_KEY || '' });
});

// Get enabled POI providers
app.get('/api/poi-providers', (req, res) => {
  res.json({ enabledProviders: ENABLED_POI_PROVIDERS });
});

// Get current user details
app.get('/api/user', requireAuth, async (req, res) => {
  try {
    const r = await axios.get('https://ridewithgps.com/api/v1/users/current.json', {
      headers: { Authorization: `Bearer ${req.session.rwgps.access_token}`, Accept: 'application/json' }
    });
    
    // Merge RideWithGPS user data with our database user data
    const userData = {
      ...r.data,
      dbUser: req.session.user
    };
    
    res.json(userData);
  } catch (err) {
    logAxiosError('Failed to fetch user details', err);
    res.status(500).send({ error: 'Failed to fetch user details' });
  }
});

// Update user email
app.post('/api/user/email', csrfProtection, requireAuth, async (req, res) => {
  try {
    const { email } = req.body;
    
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ error: 'Valid email is required' });
    }
    
    // Email validation using URL constructor (more robust than regex)
    try {
      // Create a mailto URL - if email is invalid, this will throw
      new URL(`mailto:${email}`);
      
      // Additional basic checks
      if (!email.includes('@') || email.startsWith('@') || email.endsWith('@')) {
        throw new Error('Invalid email format');
      }
      
      const [localPart, domain] = email.split('@');
      if (!localPart || !domain || domain.split('.').length < 2) {
        throw new Error('Invalid email format');
      }
    } catch (error) {
      return res.status(400).json({ error: 'Invalid email format' });
    }
    
    const rwgpsUserId = req.session.user.rwgpsUserId;
    
    // Generate verification token
    const verificationToken = crypto.randomBytes(32).toString('hex');
    
    // Update user email with verification token
    const updatedUser = userService.updateUserEmail(rwgpsUserId, email, verificationToken);
    
    // Build verification URL
    const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
    const verificationUrl = `${baseUrl}/verify-email?token=${verificationToken}`;
    
    // Send email verification
    try {
      const emailSent = await emailService.sendEmailVerification(email, verificationUrl);
      if (!emailSent) {
        console.warn('Failed to send verification email - email service returned false');
      }
    } catch (err) {
      console.error('Failed to send verification email:', err);
      // Continue anyway - don't fail the request
    }
    
    // Update session
    req.session.user.email = updatedUser.email;
    req.session.user.emailVerified = updatedUser.email_verified;
    req.session.user.needsEmail = false;
    
    res.json({ 
      success: true, 
      user: {
        email: updatedUser.email,
        emailVerified: updatedUser.email_verified ? true : false,
        status: updatedUser.status,
        role: updatedUser.role
      }
    });
  } catch (err) {
    console.error('Failed to update email:', err);
    res.status(500).json({ error: 'Failed to update email' });
  }
});

// Verify email endpoint
app.get('/api/verify-email', async (req, res) => {
  try {
    const { token } = req.query;
    
    if (!token) {
      return res.status(400).json({ error: 'Verification token is required' });
    }
    
    // Find user with this token
    const user = userService.findUserByVerificationToken(token);
    
    if (!user) {
      // Token not found - could be invalid or already used
      // Since we can't distinguish, provide a helpful message
      return res.status(400).json({ 
        error: 'Invalid or expired verification token',
        message: 'This verification link may have already been used or has expired. If your email was recently verified, you can safely ignore this message.'
      });
    }
    
    if (user.email_verified) {
      return res.json({ 
        success: true, 
        message: 'Email already verified',
        alreadyVerified: true
      });
    }
    
    // Verify the email
    const verifiedUser = userService.verifyEmail(token);
    
    if (!verifiedUser) {
      return res.status(400).json({ error: 'Failed to verify email' });
    }
    
    // Update session if user is logged in
    if (req.session.user && req.session.user.rwgpsUserId === verifiedUser.rwgps_user_id) {
      req.session.user.emailVerified = true;
    }
    
    res.json({ 
      success: true, 
      message: 'Email verified successfully',
      user: {
        email: verifiedUser.email,
        emailVerified: verifiedUser.email_verified
      }
    });
  } catch (err) {
    console.error('Failed to verify email:', err);
    res.status(500).json({ error: 'Failed to verify email' });
  }
});

// Resend verification email endpoint
app.post('/api/resend-verification', csrfProtection, async (req, res) => {
  try {
    if (!req.session.user) {
      return res.status(401).json({ error: 'Not authenticated' });
    }
    
    const dbUser = userService.findUserByRwgpsId(req.session.user.rwgpsUserId);
    
    if (!dbUser) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    if (dbUser.email_verified) {
      return res.json({ 
        success: true, 
        message: 'Email already verified' 
      });
    }
    
    if (!dbUser.email) {
      return res.status(400).json({ error: 'No email address on file' });
    }
    
    // Build verification URL
    const baseUrl = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
    const verificationUrl = `${baseUrl}/verify-email?token=${dbUser.email_verification_token}`;
    
    // Send verification email
    try {
      await emailService.sendEmailVerification(dbUser.email, verificationUrl);
      res.json({ 
        success: true, 
        message: 'Verification email sent' 
      });
    } catch (emailErr) {
      console.error('Failed to send verification email:', emailErr);
      res.status(500).json({ error: 'Failed to send verification email' });
    }
  } catch (err) {
    console.error('Failed to resend verification:', err);
    res.status(500).json({ error: 'Failed to resend verification email' });
  }
});

// Admin: Get all users
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const users = userService.getAllUsers();
    res.json({ users });
  } catch (err) {
    console.error('Failed to fetch users:', err);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// Admin: Update user
app.patch('/api/admin/users/:rwgpsUserId', csrfProtection, requireAdmin, async (req, res) => {
  try {
    const rwgpsUserId = parseInt(req.params.rwgpsUserId);
    const updates = req.body;
    
    const updatedUser = userService.updateUser(rwgpsUserId, updates);
    res.json({ success: true, user: updatedUser });
  } catch (err) {
    console.error('Failed to update user:', err);
    res.status(500).json({ error: 'Failed to update user' });
  }
});

// Logout endpoint
app.post('/api/logout', csrfProtection, (req, res) => {
  req.session.destroy((err) => {
    if (err) {
      console.error('Session destruction error:', err);
      return res.status(500).send({ error: 'Logout failed' });
    }
    res.json({ success: true });
  });
});

app.post('/api/audit/roadworks', csrfProtection, requireAuth, requireAccess, async (req, res) => {
  try {
    const { auditRoadworks } = await import('./roadworks.mjs');
    const results = await auditRoadworks(req.body || {}, { cancelled: () => res.destroyed });
    if (!res.destroyed) res.json(results);
  } catch (error) {
    if (res.destroyed) return;
    if (error.name === 'AuditInputError') return res.status(400).json({ error: error.message });
    console.error('Roadworks audit failed', error);
    res.status(502).json({ error: 'Could not check the whole route. Please try again.' });
  }
});

// Google Maps POI Search endpoint (moved to subpath)
app.post('/api/poi-search/google-maps', csrfProtection, requireAuth, requireAccess, async (req, res) => {
  const { textQuery, encodedPolyline, routingOrigin } = req.body || {};
  if (!textQuery || !encodedPolyline) return res.status(400).send({ error: 'textQuery and encodedPolyline required' });
  try {
    const queryPolyline = downsampleEncodedPolyline(encodedPolyline, GOOGLE_ROUTE_MAX_POINTS);

    // Debug: log incoming request payload
    console.info('[Google Maps POI] Incoming search request:', {
      textQuery,
      encodedPolylineLength: encodedPolyline.length,
      queryPolylineLength: queryPolyline.length,
      encodedPolylineSnippet: (encodedPolyline || '').slice(0,50) + '...',
      routingOrigin
    });
    const url = 'https://places.googleapis.com/v1/places:searchText';
    const body = {
      textQuery,
      searchAlongRouteParameters: {
        polyline: { encodedPolyline: queryPolyline }
      }
    };
    if (routingOrigin) body.routingParameters = { origin: routingOrigin };
    // Prepare headers, mask API key for logging
    const headers = {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': process.env.GOOGLE_API_KEY || '',
      'X-Goog-FieldMask': GOOGLE_PLACES_FIELDMASK
    };
    const maskedHeaders = { ...headers, 'X-Goog-Api-Key': headers['X-Goog-Api-Key'] ? '***REDACTED***' : '' };
    console.debug('[Google Maps POI] Sending request to Google:', { url, headers: maskedHeaders, body: { ...body, searchAlongRouteParameters: { polyline: { encodedPolyline: (queryPolyline||'').slice(0,50) + '...' } } } });

    const r = await axios.post(url, body, { headers });

    // Log response status and small snippet for debugging
    const respSnippet = r && r.data ? JSON.stringify(r.data).slice(0,2000) : `(no body)`;
    console.info('[Google Maps POI] Google response status=', r.status, 'snippet=', respSnippet.substring(0,1000));
    
    // Transform Google Places response to our POI format
    const places = r.data.places || [];
    const transformedPlaces = places.map(place => {
      const location = place.location || {};
      const primaryType = place.primaryType || 'establishment';
      
      // Build description using the shared helper
      const openingHoursSummary = getOpeningHoursSummaryFromPlace(place);
      const descriptionParts = [];
      if (openingHoursSummary) descriptionParts.push(openingHoursSummary);
      if (place.editorialSummary?.text) descriptionParts.push(place.editorialSummary.text);
      
      return {
        displayName: place.displayName,
        name: place.displayName?.text || '',
        location: location,
        lat: location.latitude,
        lng: location.longitude,
        primaryType: primaryType,
        poi_type_name: mapGoogleTypeToRideWithGPS(primaryType),
        description: descriptionParts.join('\n\n'),
        googleMapsUri: place.googleMapsUri || '',
        url: place.googleMapsUri || '',
        provider: 'google'
      };
    });
    
    res.json({ places: transformedPlaces });
  } catch (err) {
  logAxiosError('Google Maps POI search error', err);
  // Return error details to client for debugging (sanitized)
  const resp = err?.response;
  if (resp) {
    const status = resp.status;
    const type = resp.headers && resp.headers['content-type'];
    let snippet = '';
    try { snippet = (type && type.includes('application/json')) ? JSON.stringify(resp.data).slice(0,1000) : String(resp.data).slice(0,500); } catch(e){ snippet = String(resp.data).slice(0,200); }
    return res.status(500).send({ error: 'Search failed', details: { status, type, snippet } });
  }
  return res.status(500).send({ error: 'Search failed', details: { message: err && err.message ? err.message : String(err) } });
  }
});

// OSM POI Provider endpoint - queries Postpass (PostGIS-based OSM query service)
app.post('/api/poi-search/osm', csrfProtection, requireAuth, requireAccess, async (req, res) => {
  // Accept `tags` as a comma-separated list of key=value tokens only
  const { tags, encodedPolyline, mapBounds } = req.body || {};
  const tokenStr = (typeof tags === 'string' && tags.trim().length > 0) ? tags : '';
  if (!tokenStr) return res.status(400).send({ error: 'OSM tags required (must be key=value format)' });

  // Prefer route-based search, fall back to bounding box
  if (!encodedPolyline && !mapBounds) {
    return res.status(400).send({ error: 'Either encodedPolyline or mapBounds required' });
  }

  try {
    console.info('[OSM POI] Incoming search request:', {
      tags,
      hasPolyline: !!encodedPolyline,
      hasBounds: !!mapBounds
    });

    // Parse tags (comma-separated string), only key=value supported
    const rawList = String(tokenStr).split(',').map(a => a.trim()).filter(Boolean);
    if (rawList.length === 0) {
      return res.status(400).send({ error: 'At least one key=value tag required' });
    }
    // Group selections by key
    const groups = new Map(); // key -> Set(values)
    for (const token of rawList) {
      if (token.includes('=')) {
        const [key, value] = token.split('=');
        const k = (key || '').trim();
        const v = (value || '').trim();
        if (!k || !v) continue;
        if (!groups.has(k)) groups.set(k, new Set());
        groups.get(k).add(v);
      }
    }

    if (groups.size === 0) {
      return res.status(400).send({ error: 'At least one valid key=value tag required' });
    }

    // Helper for SQL string literal escaping
    const escSql = (s) => String(s).replace(/'/g, "''");

    // Build SQL tag filter: (tags->>'key' IN ('val1','val2') OR tags->>'key2' IN ('val3'))
    const tagFilter = Array.from(groups.entries()).map(([key, values]) => {
      const k = escSql(key);
      const vals = Array.from(values).map(v => `'${escSql(v)}'`).join(', ');
      return `tags->>'${k}' IN (${vals})`;
    }).join(' OR ');

    let postpassQuery;

    if (encodedPolyline) {
      // Route-based search: decode polyline and use ST_DWithin along route corridor
      const coords = polyline.decode(encodedPolyline);

      // Sample the route to keep the query manageable.
      // Very long routes can contain tens of thousands of points and create
      // oversized SQL payloads/timeouts without a hard upper bound.
      let sampledCoords;
      const samplePercent = 0.25;
      const minPoints = 20;
      const maxPoints = OSM_ROUTE_MAX_POINTS;

      if (coords.length <= maxPoints) {
        sampledCoords = coords;
      } else {
        const targetPoints = Math.min(maxPoints, Math.max(minPoints, Math.floor(coords.length * samplePercent)));
        const step = Math.max(1, Math.floor(coords.length / targetPoints));
        sampledCoords = coords.filter((_, i) => i % step === 0);
        const last = coords[coords.length - 1];
        const finalPoint = sampledCoords[sampledCoords.length - 1];
        if (!finalPoint || finalPoint[0] !== last[0] || finalPoint[1] !== last[1]) {
          sampledCoords.push(last);
        }
      }

      // ~500m corridor: 0.005 degrees ≈ 555m latitude / ~360m longitude at mid-latitudes
      // Using geometry type (degrees) for performance; geography cast is too slow for long routes
      const searchRadiusDeg = 0.005;

      // Build LINESTRING WKT — PostGIS uses (longitude latitude) order; polyline gives [lat, lng]
      // Validate coordinates are finite numbers to prevent SQL injection from malformed polylines
      const lineStringCoords = sampledCoords.map(([lat, lng]) => {
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          throw new Error('Invalid coordinate in route polyline');
        }
        return `${lng} ${lat}`;
      });
      const lineString = `LINESTRING(${lineStringCoords.join(', ')})`;

      postpassQuery = `SELECT osm_type, osm_id, tags, ST_Centroid(geom) as geom
FROM postpass_pointpolygon
WHERE (${tagFilter})
AND ST_DWithin(geom, ST_SetSRID(ST_GeomFromText('${lineString}'), 4326), ${searchRadiusDeg})`;

      console.info('[OSM POI] Using Postpass route-based search:', {
        totalRoutePoints: coords.length,
        sampledPoints: sampledCoords.length,
        searchRadiusDeg
      });
    } else {
      // Bounding box search (fallback)
      const { south, west, north, east } = mapBounds;
      const [s, w, n, e] = [south, west, north, east].map(parseFloat);
      if ([s, w, n, e].some(v => !Number.isFinite(v))) {
        return res.status(400).send({ error: 'Invalid bounding box coordinates' });
      }

      postpassQuery = `SELECT osm_type, osm_id, tags, ST_Centroid(geom) as geom
FROM postpass_pointpolygon
WHERE (${tagFilter})
AND geom && ST_MakeEnvelope(${w}, ${s}, ${e}, ${n}, 4326)`;

      console.info('[OSM POI] Using Postpass bounding box search:', { south, west, north, east });
    }

    console.debug('[OSM POI] Postpass query:', postpassQuery.substring(0, 500) + '...');

    // Query Postpass API
    const postpassUrl = 'https://postpass.geofabrik.de/api/0.2/interpreter';
    let postpassResponse;
    try {
      postpassResponse = await axios.post(postpassUrl, new URLSearchParams({ data: postpassQuery }).toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 30000
      });
      console.info('[OSM POI] Postpass response:', {
        status: postpassResponse.status,
        featureCount: postpassResponse.data?.features?.length || 0
      });
    } catch (err) {
      const status = err?.response?.status;
      console.warn(`[OSM POI] Postpass server failed (status: ${status ?? 'no response'})`);
      if (status === 504 || !err?.response) {
        return res.status(504).json({ error: 'The OSM search server timed out. It may be busy — please try again shortly.' });
      }
      throw err;
    }

    // Process and format OSM data into standard POI format
    // Postpass returns GeoJSON FeatureCollection; geometry is a Point (from ST_Centroid)
    const features = postpassResponse.data?.features || [];
    const osmTypeMap = { 'N': 'node', 'W': 'way', 'R': 'relation' };

    const formattedPOIs = features.map(feature => {
      // Coordinates from GeoJSON Point: [longitude, latitude]
      const coords = feature.geometry?.coordinates || [0, 0];
      const lon = coords[0];
      const lat = coords[1];

      const featureTags = feature.properties?.tags || {};
      const osmType = (feature.properties?.osm_type || '').trim();
      const osmId = feature.properties?.osm_id;

      // Helper to convert underscore/hyphen strings to title case
      const toTitleCase = (s) => {
        return (s || '').toString()
          .replace(/[_-]/g, ' ')
          .split(' ')
          .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
          .join(' ');
      };

      // Prefer OSM name tag; otherwise generate a descriptive name from the type
      let name = featureTags.name;
      if (!name) {
        if (featureTags.amenity) {
          name = toTitleCase(featureTags.amenity);
        } else if (featureTags.railway) {
          name = toTitleCase(featureTags.railway);
        } else if (featureTags.public_transport) {
          name = toTitleCase(featureTags.public_transport);
        } else if (featureTags.shop) {
          name = toTitleCase(featureTags.shop);
        } else if (featureTags.tourism) {
          name = toTitleCase(featureTags.tourism);
        } else if (featureTags.leisure) {
          name = toTitleCase(featureTags.leisure);
        } else {
          name = 'POI';
        }
      }

      // Build key=value for POI type detection (prefer amenity, railway, public_transport)
      let poiTypeKeyValue = null;
      if (featureTags.amenity) poiTypeKeyValue = `amenity=${featureTags.amenity}`;
      else if (featureTags.railway) poiTypeKeyValue = `railway=${featureTags.railway}`;
      else if (featureTags.public_transport) poiTypeKeyValue = `public_transport=${featureTags.public_transport}`;

      const osmTypeName = osmTypeMap[osmType] || 'node';
      return {
        name,
        lat: parseFloat(String(lat)),
        lng: parseFloat(String(lon)),
        poi_type_name: poiTypeKeyValue ? mapOSMAmenityToRideWithGPS(poiTypeKeyValue) : 'generic',
        description: featureTags.description || '',
        url: featureTags.website || `https://www.openstreetmap.org/${osmTypeName}/${osmId}`
      };
    }).filter(poi => Number.isFinite(poi.lat) && Number.isFinite(poi.lng));

    console.info('[OSM POI] Formatted POIs:', {
      count: formattedPOIs.length,
      sample: formattedPOIs.slice(0, 3)
    });

    // Return formatted POI data in same structure as other providers
    res.json({ places: formattedPOIs });
  } catch (err) {
    logAxiosError('OSM POI search error', err);
    const resp = err?.response;
    if (resp) {
      const status = resp.status;
      const type = resp.headers && resp.headers['content-type'];
      let snippet = '';
      try {
        snippet = (type && type.includes('application/json'))
          ? JSON.stringify(resp.data).slice(0, 1000)
          : String(resp.data).slice(0, 500);
      } catch(e) {
        snippet = String(resp.data).slice(0, 200);
      }
      return res.status(500).send({ error: 'OSM search failed', details: { status, type, snippet } });
    }
    return res.status(500).send({ error: 'OSM search failed', details: { message: err && err.message ? err.message : String(err) } });
  }
});

// Mock POI Provider endpoint (moved to subpath)
app.post('/api/poi-search/mock', csrfProtection, requireAuth, requireAccess, async (req, res) => {
  const { textQuery, mapBounds } = req.body || {};
  if (!textQuery) return res.status(400).send({ error: 'textQuery required' });
  
  try {
    console.info('[Mock POI] Incoming search request:', { textQuery, mapBounds });
    
    // Calculate center of the provided map bounds, or use a default center
    let centerLat = 39.5;
    let centerLng = -98.35;
    
    if (mapBounds && mapBounds.north && mapBounds.south && mapBounds.east && mapBounds.west) {
      centerLat = (mapBounds.north + mapBounds.south) / 2;
      centerLng = (mapBounds.east + mapBounds.west) / 2;
    }
    
    // Create a mock POI at the center with the search query as the name
    const mockPOI = {
      displayName: { text: `Mock: ${textQuery}` },
      location: {
        latitude: centerLat,
        longitude: centerLng
      },
      primaryType: 'establishment',
      uri: null // Mock provider doesn't have URIs
    };
    
    // Return in the same format as Google Places API
    const response = {
      places: [mockPOI]
    };
    
    console.info('[Mock POI] Generated mock POI:', mockPOI);
    res.json(response);
  } catch (err) {
    console.error('Mock POI search error:', err);
    res.status(500).send({ error: 'Mock POI search failed', details: { message: err && err.message ? err.message : String(err) } });
  }
});

// New API endpoint to fetch place details from Google Places using place ID
app.post('/api/poi-from-place-id', csrfProtection, requireAuth, requireAccess, async (req, res) => {
  try {
    const { placeId } = req.body;
    
    if (!placeId) {
      return res.status(400).json({ error: 'Place ID is required' });
    }

    const googleApiKey = process.env.GOOGLE_API_KEY;
    if (!googleApiKey) {
      return res.status(500).json({ error: 'Google Maps API key not configured' });
    }

    console.log('[POI from Place ID] Fetching details for place ID:', placeId);

    // Use Google Places API to get place details
    // Note: Place Details API uses different field names than search endpoints
    const url = 'https://places.googleapis.com/v1/places/' + encodeURIComponent(placeId);
    const response = await axios.get(url, {
      headers: {
        'X-Goog-Api-Key': googleApiKey,
        // Use only regularOpeningHours; omit currentOpeningHours entirely
        'X-Goog-FieldMask': 'displayName,location,types,formattedAddress,websiteUri,editorialSummary,regularOpeningHours.weekdayDescriptions'
      }
    });

    const place = response.data;
    console.log('[POI from Place ID] Google API response:', place);

    if (!place || !place.location) {
      return res.status(404).json({ error: 'Place not found or invalid' });
    }

    // Convert to our POI format (same as google-maps search)
    const primaryType = place.types?.[0] || 'establishment';
    
    // Use the existing mapping function
    const openingHoursSummary = getOpeningHoursSummaryFromPlace(place);
    const descriptionParts = [];
    if (openingHoursSummary) descriptionParts.push(openingHoursSummary);
    if (place.editorialSummary?.text) descriptionParts.push(place.editorialSummary.text);
    else if (place.formattedAddress) descriptionParts.push(place.formattedAddress);

    const poi = {
      name: place.displayName?.text || 'Unknown Place',
      lat: place.location.latitude,
      lng: place.location.longitude,
      poi_type_name: mapGoogleTypeToRideWithGPS(primaryType),
      description: descriptionParts.join('\n\n'),
      url: place.websiteUri || '',
      provider: 'google'
    };

    console.log('[POI from Place ID] Converted POI:', poi);
    res.json(poi);
  } catch (error) {
    console.error('[POI from Place ID] Error:', error);
    logAxiosError('[POI from Place ID]', error);
    res.status(500).json({ error: 'Failed to fetch place details' });
  }
});



// Start server; in dev attach Vite middleware for a single unified server
async function start(){
  // Initialize database on startup
  console.log('[Server] Initializing database...');
  getDatabase();
  
  if (!isProd){
    try{
      const vitePath = require.resolve('vite', { paths: [__dirname] });
      const vite = require(vitePath);
      viteServer = await vite.createServer({
        root: __dirname,
        server: { middlewareMode: true },
        appType: 'custom'
      });
      app.use(viteServer.middlewares);
      console.log('Vite dev middleware attached');
    }catch(err){
      console.warn('Vite not available; falling back to static serving. To enable unified dev server, install vite in client and run with NODE_ENV!=production. Error:', err && err.message);
    }
  }
  
  // Serve public static files AFTER Vite middleware to ensure they take precedence
  app.use(express.static(path.join(__dirname, 'public'), { index: false }));
  
  // Catch-all handler for SPA routing (must be after Vite middleware in dev)
  app.get('*', async (req, res, next) => {
    // Skip API routes and let them 404 naturally if not found
    if (req.path.startsWith('/api/') || req.path.startsWith('/auth/')) {
      return next();
    }
    
    try {
      // In development: Vite middleware should have already handled this request
      // If we reach here in dev mode, fallback to serving index.html
      if (!isProd && viteServer) {
        const indexPath = path.join(__dirname, 'index.html');
        let html = fs.readFileSync(indexPath, 'utf8');
        html = await viteServer.transformIndexHtml(req.originalUrl || '/', html);
        return res.status(200).set({ 'Content-Type': 'text/html' }).end(html);
      }
      
      // In production: serve built index.html
      let indexPath = path.join(__dirname, 'dist', 'index.html');
      if (!fs.existsSync(indexPath)) {
        indexPath = path.join(__dirname, 'index.html'); // Fallback
      }
      
      const html = fs.readFileSync(indexPath, 'utf8');
      return res.send(html);
    } catch (e) { 
      console.error('Error serving React app:', e);
      next(e); 
    }
  });
  
  app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT} (${isProd ? 'prod' : 'dev'})`));
}

start();
