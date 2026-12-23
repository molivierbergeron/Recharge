// =============================================================================
//  Relais « Recharge En route »  (Cloudflare Worker, un seul fichier)
//
//  Rôle : recevoir la position du téléphone et la destination, demander à
//  Google le trajet (Routes API) puis les bornes rapides le long du trajet
//  avec leurs places libres en direct (Places API New, champ evChargeOptions),
//  et répondre en JSON à la page en-route.html. La clé Google reste ici,
//  jamais dans la page ni dans le dépôt.
//
//  Réglages (Cloudflare → Worker recharge-en-route → Settings → Variables) :
//    GOOGLE_MAPS_KEY  (secret)  la clé Google, limitée à Places API (New) et Routes API
//    ALLOWED_ORIGIN   (option)  par défaut https://molivierbergeron.github.io
//
//  Aucune position n'est enregistrée : elle sert à l'appel Google, puis disparaît.
//  Une même question est gardée 20 secondes en cache pour ne pas repayer Google.
// =============================================================================

const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
const SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
const AUTOCOMPLETE_URL = 'https://places.googleapis.com/v1/places:autocomplete';
const NEARBY_URL = 'https://places.googleapis.com/v1/places:searchNearby';
const DEFAULT_ORIGIN = 'https://molivierbergeron.github.io';
const CACHE_SECONDS = 20;
const TIMEOUT_MS = 15000;
const MIN_KW = 50;
const MAX_PAGES = 3;            // au plus 3 pages de 20 bornes par consultation
const BEYOND_KM = 60;           // on cherche jusqu'à 60 km après la borne prévue
const PER_MINUTE = 60;          // garde-fou : appels Google par minute et par instance

// Prises qu'on garde : CCS (la Polestar) et Tesla / NACS (adaptateur dans l'auto).
export const CCS = ['EV_CONNECTOR_TYPE_CCS_COMBO_1'];
export const TESLA = ['EV_CONNECTOR_TYPE_TESLA', 'EV_CONNECTOR_TYPE_NACS'];
const KEEP = new Set([...CCS, ...TESLA]);

// ----------------------------------------------------------------------------
//  1. Polyligne (format Google) : décoder, couper, réencoder.
// ----------------------------------------------------------------------------
export function decodePolyline(str) {
  const pts = [];
  let i = 0, lat = 0, lng = 0;
  while (i < str.length) {
    for (const which of [0, 1]) {
      let result = 0, shift = 0, b;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = (result & 1) ? ~(result >> 1) : (result >> 1);
      if (which === 0) lat += d; else lng += d;
    }
    pts.push([lat / 1e5, lng / 1e5]);
  }
  return pts;
}

export function encodePolyline(pts) {
  let out = '', pLat = 0, pLng = 0;
  const enc = (v) => {
    v = v < 0 ? ~(v << 1) : (v << 1);
    let s = '';
    while (v >= 0x20) { s += String.fromCharCode((0x20 | (v & 0x1f)) + 63); v >>= 5; }
    return s + String.fromCharCode(v + 63);
  };
  for (const [la, ln] of pts) {
    const iLa = Math.round(la * 1e5), iLn = Math.round(ln * 1e5);
    out += enc(iLa - pLat) + enc(iLn - pLng);
    pLat = iLa; pLng = iLn;
  }
  return out;
}

export function distKm(a, b) {
  const R = 6371, rad = Math.PI / 180;
  const dLa = (b[0] - a[0]) * rad, dLn = (b[1] - a[1]) * rad;
  const h = Math.sin(dLa / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Coupe le trajet un peu après la borne prévue : moins de bornes à trier,
// donc une seule page de résultats la plupart du temps.
export function cutAfter(pts, focus, beyondKm = BEYOND_KM) {
  const foci = !focus ? [] : (Array.isArray(focus[0]) ? focus : [focus]);
  if (!foci.length || pts.length < 3) return pts;
  // Le point du tracé le plus loin parmi la borne prévue et les bornes épinglées.
  let best = -1;
  for (const f of foci) {
    let at = 0, d0 = Infinity;
    pts.forEach((p, i) => { const d = distKm(p, f); if (d < d0) { d0 = d; at = i; } });
    if (d0 > 25) return pts;                  // une borne n'est plus sur ce trajet : on garde tout
    best = Math.max(best, at);
  }
  let acc = 0, end = best;
  while (end < pts.length - 1 && acc < beyondKm) { acc += distKm(pts[end], pts[end + 1]); end++; }
  return pts.slice(0, end + 1);
}

// ----------------------------------------------------------------------------
//  2. Une borne Google → ce que la page affiche (fonction pure, testée).
// ----------------------------------------------------------------------------
const seconds = (s) => (typeof s === 'string' ? parseFloat(s) : Number(s)) || 0;

export function toStation(place, summary) {
  const ev = place.evChargeOptions || {};
  const aggs = (ev.connectorAggregation || []).filter(
    (a) => KEEP.has(a.type) && (a.maxChargeRateKw || 0) >= MIN_KW);
  if (!aggs.length) return null;
  // Google décrit souvent les mêmes bornes Tesla deux fois (prise TESLA et prise NACS) :
  // pour la famille Tesla, on garde un seul groupe par puissance (le plus grand).
  const groups = [];
  for (const a of aggs) {
    if (!TESLA.includes(a.type)) { groups.push(a); continue; }
    const kwKey = Math.round(a.maxChargeRateKw || 0);
    const twin = groups.find((g) => g.tesla && g.kwKey === kwKey);
    if (!twin) groups.push({ ...a, tesla: true, kwKey });
    else if ((a.count || 0) > (twin.count || 0) || (twin.availableCount == null && a.availableCount != null)) Object.assign(twin, a);
  }
  const total = groups.reduce((n, a) => n + (a.count || 0), 0);
  const live = groups.every((a) => typeof a.availableCount === 'number');
  const free = live ? groups.reduce((n, a) => n + a.availableCount, 0) : null;
  const out = groups.reduce((n, a) => n + (a.outOfServiceCount || 0), 0);
  const times = aggs.map((a) => a.availabilityLastUpdateTime).filter(Boolean).sort();
  const kw = Math.max(...aggs.map((a) => a.maxChargeRateKw || 0));
  const teslaOnly = aggs.every((a) => TESLA.includes(a.type));
  const leg = summary && summary.legs && summary.legs[0];
  return {
    id: place.id,
    name: (place.displayName && place.displayName.text) || 'Borne',
    address: place.shortFormattedAddress || place.formattedAddress || '',
    lat: place.location && place.location.latitude,
    lng: place.location && place.location.longitude,
    kw: Math.round(kw),
    total,
    free,
    out,
    updatedAt: times.length ? times[0] : null,   // la plus vieille des mises à jour
    nacs: teslaOnly,
    minutes: leg ? Math.round(seconds(leg.duration) / 60) : null,
    km: leg && leg.distanceMeters != null ? Math.round(leg.distanceMeters / 100) / 10 : null,
  };
}

// Une même station peut avoir deux fiches (une en direct, une sans données) :
// à moins de 100 m l'une de l'autre, on garde celle qui a des données en direct.
export function dedupe(list) {
  const kept = [];
  for (const s of list) {
    // Même endroit ET même puissance : deux fiches de la même station. Deux réseaux
    // voisins (ex. Tesla et ChargePoint au même stationnement) restent tous les deux.
    const twin = kept.findIndex((k) => k.lat != null && s.lat != null && k.kw === s.kw && k.nacs === s.nacs &&
      distKm([k.lat, k.lng], [s.lat, s.lng]) < 0.1);
    if (twin < 0) { kept.push(s); continue; }
    const k = kept[twin];
    const better = (k.free == null && s.free != null) ||
      (k.free != null) === (s.free != null) && s.total > k.total;
    if (better) kept[twin] = s;
  }
  return kept;
}

const OFF_ROUTE_KM = 4;          // plus loin que ça du tracé : pas « sur la route »

// Place chaque borne sur le tracé (point le plus proche), écarte celles qui
// demandent un détour, puis trie dans l'ordre de la route. Sans tracé : par minutes.
export function orderAlongRoute(list, pts) {
  if (!pts || pts.length < 2) return list.slice().sort((a, b) => (a.minutes ?? 1e9) - (b.minutes ?? 1e9));
  const placed = [];
  for (const s of list) {
    if (s.lat == null) continue;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const d = distKm(pts[i], [s.lat, s.lng]);
      if (d < bestD) { bestD = d; best = i; }
    }
    if (bestD <= OFF_ROUTE_KM) placed.push({ s, at: best, off: bestD });
  }
  placed.sort((a, b) => a.at - b.at || (a.s.minutes ?? 1e9) - (b.s.minutes ?? 1e9));
  return placed.map((x) => ({ ...x.s, offKm: Math.round(x.off * 10) / 10 }));
}

// ----------------------------------------------------------------------------
//  3. Appels Google
// ----------------------------------------------------------------------------
let windowStart = 0, windowCalls = 0;
function allowCall() {
  const now = Date.now();
  if (now - windowStart > 60000) { windowStart = now; windowCalls = 0; }
  windowCalls++;
  return windowCalls <= PER_MINUTE;
}

async function google(url, key, fieldMask, body) {
  if (!allowCall()) throw httpError(429, 'Trop de demandes en une minute. Réessaie dans un instant.');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': fieldMask },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (data.error && data.error.message) || ('Google a répondu ' + r.status);
      throw httpError(502, 'Google : ' + msg);
    }
    return data;
  } finally { clearTimeout(t); }
}

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

const asLatLng = (p) => ({ latitude: p.lat, longitude: p.lng });
const waypoint = (p) => p.lat != null ? { location: { latLng: asLatLng(p) } }
  : p.placeId ? { placeId: p.placeId } : { address: p.address };

// Point à mi-chemin du tracé : il sert à « garder » une route choisie (via) aux relectures.
export function midpoint(pts) {
  if (pts.length < 2) return pts[0] || null;
  let total = 0; const seg = [];
  for (let i = 0; i < pts.length - 1; i++) { const d = distKm(pts[i], pts[i + 1]); seg.push(d); total += d; }
  let acc = 0;
  for (let i = 0; i < seg.length; i++) { acc += seg[i]; if (acc >= total / 2) return pts[i + 1]; }
  return pts[pts.length - 1];
}

// via : un point de passage qui fixe la route choisie. Sans via, Google propose ses variantes.
async function computeRoute(key, origin, destination, via, alternatives) {
  const body = {
    origin: waypoint(origin),
    destination: waypoint(destination),
    travelMode: 'DRIVE',
    routingPreference: 'TRAFFIC_AWARE',
    languageCode: 'fr-CA',
    regionCode: 'CA',
  };
  if (via) body.intermediates = [{ via: true, location: { latLng: asLatLng(via) } }];
  else if (alternatives) body.computeAlternativeRoutes = true;
  const data = await google(ROUTES_URL, key,
    'routes.description,routes.duration,routes.distanceMeters,routes.polyline.encodedPolyline,routes.legs.startLocation', body);
  const routes = (data.routes || []).map((route) => {
    const leg0 = route.legs && route.legs[0];
    const start = leg0 && leg0.startLocation && leg0.startLocation.latLng;
    const pts = decodePolyline(route.polyline.encodedPolyline);
    const mid = midpoint(pts);
    return {
      polyline: route.polyline.encodedPolyline,
      label: route.description || '',
      minutes: Math.round(seconds(route.duration) / 60),
      km: Math.round((route.distanceMeters || 0) / 1000),
      start: start ? { lat: start.latitude, lng: start.longitude } : null,
      via: mid ? { lat: +mid[0].toFixed(5), lng: +mid[1].toFixed(5) } : null,
    };
  });
  if (!routes.length) throw httpError(404, 'Google ne trouve pas de trajet vers cette destination.');
  return routes;
}

const PLACE_FIELDS = [
  'places.id', 'places.displayName', 'places.shortFormattedAddress', 'places.location',
  'places.evChargeOptions',
];

async function searchAlong(key, polyline, origin, pts) {
  const fieldMask = [...PLACE_FIELDS, 'routingSummaries', 'nextPageToken'].join(',');
  const base = {
    textQuery: 'borne de recharge rapide',
    includedType: 'electric_vehicle_charging_station',
    strictTypeFiltering: true,
    evOptions: { minimumChargingRateKw: MIN_KW, connectorTypes: [...CCS, 'EV_CONNECTOR_TYPE_TESLA'] },
    searchAlongRouteParameters: { polyline: { encodedPolyline: polyline } },
    routingParameters: { origin: asLatLng(origin), travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE' },
    pageSize: 20,
    languageCode: 'fr',
    regionCode: 'CA',
  };
  let all = [], pageToken = null, calls = 0;
  do {
    const data = await google(SEARCH_URL, key, fieldMask, pageToken ? { ...base, pageToken } : base);
    calls++;
    const places = data.places || [];
    const sums = data.routingSummaries || [];
    places.forEach((p, i) => { const s = toStation(p, sums[i]); if (s) all.push(s); });
    pageToken = data.nextPageToken || null;
  } while (pageToken && calls < MAX_PAGES);
  return { stations: orderAlongRoute(dedupe(all), pts), calls };
}

// ----------------------------------------------------------------------------
//  Ce qu'il y a près d'une borne (restos, cafés, dépanneurs, station-service)
// ----------------------------------------------------------------------------
const NEAR_RADIUS_M = 300;             // à pied depuis la borne
const NEAR_CACHE_SECONDS = 7 * 86400;  // les commerces changent peu : on garde une semaine
const NEAR_MAX_STATIONS = 12;
export const NEAR_TYPES = ['restaurant', 'fast_food_restaurant', 'cafe', 'coffee_shop',
  'convenience_store', 'supermarket', 'grocery_store', 'gas_station'];
const CAFE = new Set(['cafe', 'coffee_shop', 'donut_shop', 'bakery', 'tea_house']);
const STORE = new Set(['convenience_store', 'supermarket', 'grocery_store']);
const GAS = new Set(['gas_station']);
const isFood = (t) => t === 'restaurant' || t === 'meal_takeaway' || t === 'food_court' || /_restaurant$/.test(t) || t === 'sandwich_shop' || t === 'pizza_delivery';

// Range un commerce dans une catégorie, d'après son type principal d'abord.
export function category(place) {
  const types = [place.primaryType, ...(place.types || [])].filter(Boolean);
  for (const t of types) {
    if (CAFE.has(t)) return 'cafe';
    if (isFood(t)) return 'food';
    if (STORE.has(t)) return 'store';
    if (GAS.has(t)) return 'gas';
  }
  return null;
}

// Résumé : le plus proche de chaque catégorie, et des toilettes probables
// (resto, café ou station-service à côté ; Google ne le dit pas de façon fiable).
export function summarizeNearby(places, center) {
  const out = {};
  for (const p of places || []) {
    const cat = category(p);
    const name = p.displayName && p.displayName.text;
    if (!cat || !name || !p.location) continue;
    const m = Math.round(distKm(center, [p.location.latitude, p.location.longitude]) * 1000);
    if (m > NEAR_RADIUS_M + 50) continue;
    if (!out[cat] || m < out[cat].m) out[cat] = { name: name.slice(0, 40), m };
  }
  out.wc = !!(out.food || out.cafe || out.gas);
  return out;
}

async function nearbyFor(key, st) {
  const data = await google(NEARBY_URL, key, 'places.displayName,places.primaryType,places.types,places.location', {
    includedTypes: NEAR_TYPES,
    maxResultCount: 15,
    rankPreference: 'DISTANCE',
    languageCode: 'fr',
    regionCode: 'CA',
    locationRestriction: { circle: { center: asLatLng(st), radius: NEAR_RADIUS_M } },
  });
  return summarizeNearby(data.places, [st.lat, st.lng]);
}

async function handleNearby(body, key, ctx) {
  const list = (Array.isArray(body.stations) ? body.stations : []).slice(0, NEAR_MAX_STATIONS)
    .filter((s) => s && typeof s.id === 'string' && PLACE_ID.test(s.id)
      && Number.isFinite(s.lat) && Number.isFinite(s.lng) && Math.abs(s.lat) <= 90 && Math.abs(s.lng) <= 180);
  const cache = caches.default;
  const near = {};
  let calls = 0;
  await Promise.all(list.map(async (s) => {
    const cacheKey = new Request('https://cache.recharge-en-route/near/' + s.id);
    const hit = await cache.match(cacheKey);
    if (hit) { near[s.id] = await hit.json(); return; }
    try {
      near[s.id] = await nearbyFor(key, s);
      calls++;
      ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(near[s.id]), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + NEAR_CACHE_SECONDS },
      })));
    } catch (e) { if (e.status === 429) throw e; }   // une borne qui échoue n'empêche pas les autres
  }));
  return { near, googleCalls: calls };
}

// Suggestions d'adresses pendant la saisie (Autocomplete, Places API New).
async function autocomplete(key, q, session, near) {
  const body = { input: q, languageCode: 'fr', regionCode: 'CA', includedRegionCodes: ['ca', 'us'] };
  if (session) body.sessionToken = session;
  if (near) body.locationBias = { circle: { center: asLatLng(near), radius: 50000 } };
  const data = await google(AUTOCOMPLETE_URL, key,
    'suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat', body);
  return (data.suggestions || []).map((x) => x.placePrediction).filter(Boolean).slice(0, 5).map((p) => ({
    placeId: p.placeId,
    main: p.structuredFormat && p.structuredFormat.mainText ? p.structuredFormat.mainText.text : '',
    secondary: p.structuredFormat && p.structuredFormat.secondaryText ? p.structuredFormat.secondaryText.text : '',
  }));
}

// Recherche simple, sans trajet (pour vérifier une borne précise).
async function searchText(key, q) {
  const data = await google(SEARCH_URL, key, PLACE_FIELDS.join(','), {
    textQuery: q, languageCode: 'fr', regionCode: 'CA', pageSize: 10,
  });
  return (data.places || []).map((p) => ({
    station: toStation(p, null),
    raw: { id: p.id, name: p.displayName && p.displayName.text, address: p.shortFormattedAddress,
      evChargeOptions: p.evChargeOptions || null },
  }));
}

// ----------------------------------------------------------------------------
//  4. Requête de la page
//    POST /api/route  { origin:{lat,lng}|{address}, destination:{lat,lng}|{address}, focus?:{lat,lng} }
//    GET  /api/check?q=borne joliette     (vérification à la main d'une borne)
//    GET  /api/health
// ----------------------------------------------------------------------------
const PLACE_ID = /^[A-Za-z0-9_-]{10,300}$/;

export function parsePoint(p) {
  if (!p || typeof p !== 'object') return null;
  if (typeof p.placeId === 'string' && PLACE_ID.test(p.placeId)) return { placeId: p.placeId };
  if (typeof p.lat === 'number' && typeof p.lng === 'number' &&
      Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180) return { lat: p.lat, lng: p.lng };
  if (typeof p.address === 'string' && p.address.trim() && p.address.length < 200) return { address: p.address.trim() };
  return null;
}

async function handleRoute(body, key) {
  const origin = parsePoint(body.origin);
  const destination = parsePoint(body.destination);
  if (!origin || !destination) throw httpError(400, 'Il manque la position ou la destination.');
  // focus : la borne prévue, ou une liste (prévue + épinglées) pour couper le tracé après la plus loin.
  const foci = (Array.isArray(body.focus) ? body.focus : [body.focus]).slice(0, 12)
    .map(parsePoint).filter((p) => p && p.lat != null);
  const via = parsePoint(body.via);
  const routes = await computeRoute(key, origin, destination, via && via.lat != null ? via : null, body.alternatives === true);
  const route = routes[0];
  const from = origin.lat != null ? origin : route.start;
  if (!from) throw httpError(400, 'Position de départ introuvable.');
  let pts = decodePolyline(route.polyline);
  if (foci.length) pts = cutAfter(pts, foci.map((f) => [f.lat, f.lng]));
  const { stations, calls } = await searchAlong(key, encodePolyline(pts), from, pts);
  return {
    readAt: new Date().toISOString(),
    trip: { minutes: route.minutes, km: route.km, label: route.label },
    routes: routes.map((r) => ({ label: r.label, minutes: r.minutes, km: r.km, via: r.via })),
    stations,
    googleCalls: calls + 1,
  };
}

function cors(origin, allowed) {
  const ok = origin && origin === allowed;
  return {
    'Access-Control-Allow-Origin': ok ? origin : allowed,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

async function sha(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const allowed = (env.ALLOWED_ORIGIN || DEFAULT_ORIGIN).replace(/\/$/, '');
    const origin = request.headers.get('Origin');
    const h = cors(origin, allowed);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    if (url.pathname === '/api/health') {
      return json({ ok: true, key: !!env.GOOGLE_MAPS_KEY }, 200, h);
    }
    if (origin !== allowed) return json({ error: 'Origine non autorisée.' }, 403, h);
    if (!env.GOOGLE_MAPS_KEY) return json({ error: 'La clé Google manque dans le relais (secret GOOGLE_MAPS_KEY).' }, 500, h);

    try {
      if (url.pathname === '/api/check' && request.method === 'GET') {
        const q = (url.searchParams.get('q') || '').slice(0, 120);
        if (!q) throw httpError(400, 'Paramètre q manquant.');
        return json({ readAt: new Date().toISOString(), results: await searchText(env.GOOGLE_MAPS_KEY, q) }, 200, h);
      }
      if (url.pathname === '/api/autocomplete' && request.method === 'POST') {
        const text = await request.text();
        if (text.length > 600) throw httpError(413, 'Demande trop longue.');
        let body;
        try { body = JSON.parse(text); } catch { throw httpError(400, 'Demande illisible.'); }
        const q = typeof body.q === 'string' ? body.q.trim().slice(0, 100) : '';
        if (q.length < 3) return json({ suggestions: [] }, 200, h);
        const session = typeof body.session === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.session) ? body.session : null;
        const near = parsePoint(body.near);
        return json({ suggestions: await autocomplete(env.GOOGLE_MAPS_KEY, q, session, near && near.lat != null ? near : null) }, 200, h);
      }
      if (url.pathname === '/api/nearby' && request.method === 'POST') {
        const text = await request.text();
        if (text.length > 3000) throw httpError(413, 'Demande trop longue.');
        let body;
        try { body = JSON.parse(text); } catch { throw httpError(400, 'Demande illisible.'); }
        return json(await handleNearby(body, env.GOOGLE_MAPS_KEY, ctx), 200, h);
      }
      if (url.pathname === '/api/route' && request.method === 'POST') {
        const text = await request.text();
        if (text.length > 2000) throw httpError(413, 'Demande trop longue.');
        let body;
        try { body = JSON.parse(text); } catch { throw httpError(400, 'Demande illisible.'); }
        // Cache de 20 s : position arrondie à ~100 m, même destination, même borne prévue.
        const round = (p) => p && p.lat != null ? { lat: +p.lat.toFixed(3), lng: +p.lng.toFixed(3) } : p;
        const keyText = JSON.stringify({ o: round(body.origin), d: body.destination, f: body.focus, v: body.via, a: body.alternatives === true });
        const cacheKey = new Request('https://cache.recharge-en-route/' + (await sha(keyText)));
        const cache = caches.default;
        const hit = await cache.match(cacheKey);
        if (hit) {
          const data = await hit.json();
          return json({ ...data, cached: true }, 200, h);
        }
        const data = await handleRoute(body, env.GOOGLE_MAPS_KEY);
        ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(data), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=' + CACHE_SECONDS },
        })));
        return json(data, 200, h);
      }
      return json({ error: 'Adresse inconnue.' }, 404, h);
    } catch (e) {
      const status = e.status || (e.name === 'AbortError' ? 504 : 500);
      const msg = e.name === 'AbortError' ? 'Google n\'a pas répondu à temps.' : e.message;
      return json({ error: msg }, status, h);
    }
  },
};
