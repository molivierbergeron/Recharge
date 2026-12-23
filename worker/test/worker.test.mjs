// Tests du relais : node --test worker/test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePolyline, encodePolyline, cutAfter, toStation, dedupe, orderAlongRoute, parsePoint, midpoint, category, summarizeNearby } from '../worker.js';

test('polyligne : exemple officiel de Google', () => {
  const pts = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  assert.deepEqual(pts, [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]]);
  assert.equal(encodePolyline(pts), '_p~iF~ps|U_ulLnnqC_mqNvxq`@');
});

test('cutAfter coupe un peu après la borne prévue', () => {
  const pts = Array.from({ length: 200 }, (_, i) => [45 + i * 0.01, -73.5]); // ~1,1 km entre points
  const cut = cutAfter(pts, [45.5, -73.5], 20);
  assert.ok(cut.length > 50 && cut.length < 75, String(cut.length));
  assert.equal(cutAfter(pts, [10, 10]).length, 200, 'borne loin du trajet : rien coupé');
});

const place = (aggs, extra = {}) => ({
  id: 'p1', displayName: { text: 'Circuit électrique' }, shortFormattedAddress: 'Joliette',
  location: { latitude: 46.02, longitude: -73.44 }, evChargeOptions: { connectorAggregation: aggs }, ...extra,
});

test('toStation : places libres sur le total, CCS rapide seulement', () => {
  const s = toStation(place([
    { type: 'EV_CONNECTOR_TYPE_CCS_COMBO_1', maxChargeRateKw: 180, count: 4, availableCount: 1, outOfServiceCount: 1,
      availabilityLastUpdateTime: '2026-12-21T15:00:00Z' },
    { type: 'EV_CONNECTOR_TYPE_J1772', maxChargeRateKw: 7, count: 2, availableCount: 2 },
    { type: 'EV_CONNECTOR_TYPE_CHADEMO', maxChargeRateKw: 50, count: 1, availableCount: 1 },
  ]), { legs: [{ duration: '1830s', distanceMeters: 41234 }] });
  assert.equal(s.total, 4); assert.equal(s.free, 1); assert.equal(s.out, 1);
  assert.equal(s.kw, 180); assert.equal(s.minutes, 31); assert.equal(s.km, 41.2);
  assert.equal(s.nacs, false);
});

test('toStation : sans données en direct, free = null (jamais 0)', () => {
  const s = toStation(place([{ type: 'EV_CONNECTOR_TYPE_CCS_COMBO_1', maxChargeRateKw: 150, count: 5 }]));
  assert.equal(s.free, null); assert.equal(s.total, 5);
});

test('toStation : borne lente ou sans CCS écartée; Tesla marquée NACS', () => {
  assert.equal(toStation(place([{ type: 'EV_CONNECTOR_TYPE_CCS_COMBO_1', maxChargeRateKw: 24, count: 2 }])), null);
  const t = toStation(place([{ type: 'EV_CONNECTOR_TYPE_TESLA', maxChargeRateKw: 250, count: 8, availableCount: 8 }]));
  assert.equal(t.nacs, true);
});

test('toStation : bornes Tesla décrites deux fois (TESLA et NACS) comptées une fois', () => {
  const s = toStation(place([
    { type: 'EV_CONNECTOR_TYPE_TESLA', maxChargeRateKw: 250, count: 8 },
    { type: 'EV_CONNECTOR_TYPE_NACS', maxChargeRateKw: 250, count: 8, availableCount: 5 },
  ]));
  assert.equal(s.total, 8); assert.equal(s.free, 5); assert.equal(s.nacs, true);
});

test('dedupe garde deux réseaux voisins (Tesla et ChargePoint au même endroit)', () => {
  const t = { id: 't', lat: 46.08, lng: -73.18, free: null, total: 8, kw: 250, nacs: true };
  const c = { id: 'c', lat: 46.0801, lng: -73.1801, free: 1, total: 2, kw: 125, nacs: false };
  assert.equal(dedupe([t, c]).length, 2);
});

test('midpoint tombe au milieu du tracé', () => {
  const pts = Array.from({ length: 101 }, (_, i) => [45 + i * 0.01, -73]);
  assert.ok(Math.abs(midpoint(pts)[0] - 45.5) < 0.02);
});

test('dedupe garde la fiche en direct et ordre selon la route', () => {
  const a = { id: 'a', lat: 46.0, lng: -73.0, free: null, total: 4, minutes: 30, kw: 180, nacs: false };
  const b = { id: 'b', lat: 46.0003, lng: -73.0003, free: 2, total: 4, minutes: 31, kw: 180, nacs: false };
  const c = { id: 'c', lat: 46.2, lng: -73.2, free: 0, total: 2, minutes: 10 };
  const out = orderAlongRoute(dedupe([a, b, c]));
  assert.deepEqual(out.map((s) => s.id), ['c', 'b']);
});

test('orderAlongRoute : ordre du tracé, détours écartés', () => {
  const pts = Array.from({ length: 100 }, (_, i) => [46 + i * 0.01, -73.0]);
  const far = { id: 'far', lat: 46.3, lng: -72.8, minutes: 5 };      // ~15 km à côté
  const late = { id: 'late', lat: 46.8, lng: -73.0, minutes: 40 };
  const early = { id: 'early', lat: 46.2, lng: -73.01, minutes: 50 };  // minutes bizarres, mais plus tôt sur le tracé
  const out = orderAlongRoute([late, far, early], pts);
  assert.deepEqual(out.map((s) => s.id), ['early', 'late']);
});

test('cutAfter avec plusieurs bornes : coupe après la plus loin', () => {
  const pts = Array.from({ length: 200 }, (_, i) => [45 + i * 0.01, -73.5]);
  const one = cutAfter(pts, [[45.5, -73.5]], 10).length;
  const two = cutAfter(pts, [[45.5, -73.5], [46.2, -73.5]], 10).length;
  assert.ok(two > one + 50, `${one} ${two}`);
});

test('parsePoint refuse le n’importe quoi', () => {
  assert.deepEqual(parsePoint({ placeId: 'ChIJmwAajYu9yEwRrnNso5_zB2A' }), { placeId: 'ChIJmwAajYu9yEwRrnNso5_zB2A' });
  assert.equal(parsePoint({ placeId: 'x y' }), null);
  assert.deepEqual(parsePoint({ lat: 45.5, lng: -73.6 }), { lat: 45.5, lng: -73.6 });
  assert.deepEqual(parsePoint({ address: ' Québec ' }), { address: 'Québec' });
  assert.equal(parsePoint({ lat: 200, lng: 0 }), null);
  assert.equal(parsePoint('x'), null);
});

test('category : type principal d’abord', () => {
  assert.equal(category({ primaryType: 'fast_food_restaurant', types: ['restaurant'] }), 'food');
  assert.equal(category({ primaryType: 'coffee_shop', types: ['cafe', 'restaurant'] }), 'cafe');
  assert.equal(category({ primaryType: 'convenience_store', types: ['gas_station'] }), 'store');
  assert.equal(category({ primaryType: 'gas_station' }), 'gas');
  assert.equal(category({ primaryType: 'italian_restaurant' }), 'food');
  assert.equal(category({ primaryType: 'car_wash' }), null);
});

test('summarizeNearby : le plus proche par catégorie, toilettes probables', () => {
  const at = (dLat) => ({ latitude: 46 + dLat, longitude: -73 });
  const places = [
    { displayName: { text: 'Resto loin' }, primaryType: 'restaurant', location: at(0.0025) },
    { displayName: { text: "McDonald's" }, primaryType: 'fast_food_restaurant', location: at(0.0008) },
    { displayName: { text: 'Couche-Tard' }, primaryType: 'convenience_store', location: at(0.0015) },
    { displayName: { text: 'Trop loin' }, primaryType: 'cafe', location: at(0.01) },
  ];
  const s = summarizeNearby(places, [46, -73]);
  assert.equal(s.food.name, "McDonald's");
  assert.ok(s.food.m > 80 && s.food.m < 100, String(s.food.m));
  assert.equal(s.store.name, 'Couche-Tard');
  assert.equal(s.cafe, undefined);
  assert.equal(s.wc, true);
  assert.deepEqual(summarizeNearby([], [46, -73]), { wc: false });
});
