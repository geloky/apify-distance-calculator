// node --test test/*.test.mjs : the Actor's work against a fake Geloky API, without the Apify SDK or the network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { FAILURES_IN_A_ROW, FREE_PLAN_LIMIT, GelokyError, MAX_STOPS, PARALLEL, pool, readSettings, readTrip, run, toRows } from '../src/geloky.js';

/**
 * A fake route API: measures each trip (a mile and two minutes a leg), counts lookups like ApifyController (1 a leg,
 * plus 1 per different address), and records the calls.
 */
function fakeApi({ status = [], notFound = [], busy = [], busyTimes = Infinity, delay = () => 0 } = {}) {
    const calls = [];
    const busyCount = new Map();
    const fetchImpl = async (url, options) => {
        const query = new URL(url).searchParams;
        const points = JSON.parse(query.get('points'));
        calls.push({ url, method: options.method, points, query: Object.fromEntries(query), secret: options.headers['X-Geloky-Apify-Secret'] });
        await new Promise((resolve) => setTimeout(resolve, delay(points)));
        const code = status.length ? status.shift() : 200;
        if (code !== 200) {
            return { ok: false, status: code, headers: new Headers(), json: async () => ({}) };
        }
        const key = points.join('|');
        if (busy.includes(key) && (busyCount.get(key) ?? 0) < busyTimes) {
            busyCount.set(key, (busyCount.get(key) ?? 0) + 1);
            return { ok: true, status: 200, headers: new Headers(), json: async () => ({ code: 'ERROR', message: 'Routing is temporarily unavailable, please retry later. Nothing was charged.' }) };
        }
        const missing = points.findIndex((p) => notFound.includes(p));
        if (missing >= 0) {
            return { ok: true, status: 200, headers: new Headers(), json: async () => ({ code: 'ERROR', message: `Stop #${missing + 1} was not found: "${points[missing]}". Nothing was charged.` }) };
        }
        const isPoint = (p) => /^-?\d/.test(p);
        const where = (p, i) => (isPoint(p) ? p : `${40 + i}.5,-87.${i}`);
        const direct = query.get('vehicle') === 'direct';
        const legs = points.slice(1).map((p, i) => ({
            origin: where(points[i], i),
            destination: where(p, i + 1),
            length: 1,
            time: direct ? '-' : 2,
            ...(isPoint(points[i]) ? {} : { origin_address: `Found: ${points[i]}` }),
            ...(isPoint(p) ? {} : { destination_address: `Found: ${p}` }),
        }));
        const lookups = legs.length + new Set(points.filter((p) => !isPoint(p))).size;
        return {
            ok: true,
            status: 200,
            headers: new Headers({ 'X-Geloky-Lookups': String(lookups) }),
            json: async () => ({ legs, total: { length: legs.length, time: direct ? '-' : 2 * legs.length }, geometry: null, source: direct ? 'direct' : 'routing' }),
        };
    };
    return { calls, fetchImpl };
}

function harness({ input, freePlan = false, limit = Infinity, api = fakeApi(), secret = 's3cret' }) {
    const pushed = [];
    const charges = [];
    let left = limit;
    const promise = run({
        input,
        secret,
        freePlan,
        charge: async (count) => {
            charges.push(count);
            left -= count;
            return { eventChargeLimitReached: left <= 0 };
        },
        chargeableLookups: () => left,
        pushData: async (rows) => { pushed.push(...rows); },
        log: { info: () => {}, warning: () => {} },
        fetchImpl: api.fetchImpl,
        base: 'https://example.test/api/apify',
        sleep: async () => {},
    });
    return { promise, pushed, charges, api };
}

const settings = readSettings({});

test('readTrip: stops apart by | or a tab, points and addresses, the most a trip can count', () => {
    assert.deepEqual(readTrip('233 S Wacker Dr, Chicago, IL | 41.8827, -87.6233'),
        { stops: ['233 S Wacker Dr, Chicago, IL', '41.8827,-87.6233'], cost: 2, error: null });
    assert.deepEqual(readTrip('41.8789,-87.6359\t41.8827 -87.6233'), { stops: ['41.8789,-87.6359', '41.8827,-87.6233'], cost: 1, error: null });
    assert.equal(readTrip('Depot | A street | Depot').cost, 2 + 2, 'two legs, and the depot looked up once');
    assert.equal(readTrip('A | B | ').stops.length, 2, 'an empty end is dropped');
    assert.match(readTrip('Only one place').error, /where from and where to/);
    assert.match(readTrip(Array.from({ length: MAX_STOPS + 1 }, (_, i) => `${i},${i}`).join('|')).error, /at most 25 stops/);
    assert.match(readTrip('95,200 | 41.8827,-87.6233').error, /Stop 1 is not a point/);
});

test('readSettings: car, fastest and miles by default; the API\'s names; wrong values refused', () => {
    assert.deepEqual(settings, { mode: 'car', vehicle: 'auto', route: 'fastest', priority: 'fast', units: 'mi', apiUnits: 'ml' });
    assert.deepEqual(readSettings({ travelMode: 'truck', route: 'shortest', units: 'km' }),
        { mode: 'truck', vehicle: 'truck', route: 'shortest', priority: 'short', units: 'km', apiUnits: 'km' });
    assert.equal(readSettings({ travelMode: 'straight' }).vehicle, 'direct');
    assert.equal(readSettings({ travelMode: 'walk' }).vehicle, 'walk');
    assert.throws(() => readSettings({ travelMode: 'boat' }), GelokyError);
    assert.throws(() => readSettings({ route: 'scenic' }), GelokyError);
});

test('pool: at most n at a time, the results in order', async () => {
    let running = 0;
    let most = 0;
    const out = await pool([5, 1, 4, 2, 3, 0], 2, async (ms) => {
        running++;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, ms));
        running--;
        return ms * 10;
    });
    assert.deepEqual(out, [50, 10, 40, 20, 30, 0]);
    assert.equal(most, 2);
});

test('toRows: a trip, a route through stops, one row per leg, a straight line, not measured', () => {
    const answer = {
        legs: [
            { origin: '41.8789,-87.6359', destination: '41.8827,-87.6233', length: 1.2, time: 5.5, origin_address: 'Found A' },
            { origin: '41.8827,-87.6233', destination: '41.8986,-87.6233', length: 1.1, time: 4, destination_address: 'Found C' },
        ],
        total: { length: 2.3, time: 9.5 },
    };
    const trip = readTrip('A | 41.8827,-87.6233 | C');
    const [row] = toRows('trip', 'A | 41.8827,-87.6233 | C', trip, answer, settings);
    assert.equal(row.from, 'Found A');
    assert.equal(row.to, 'Found C');
    assert.equal(row.stops, 3);
    assert.equal(row.distance, 2.3);
    assert.equal(row.minutes, 9.5);
    assert.equal(row.from_latitude, 41.8789);
    assert.equal(row.to_latitude, 41.8986);
    assert.equal(row.legs.length, 2);
    assert.equal(row.legs[1].from, '41.8827,-87.6233', 'a point is named by itself');

    const legs = toRows('leg', 'x', trip, answer, settings);
    assert.deepEqual(legs.map((l) => [l.leg, l.distance]), [[1, 1.2], [2, 1.1]]);
    assert.equal(legs[0].mode, 'car');

    const straight = readSettings({ travelMode: 'straight' });
    const [line] = toRows('trip', 'x', readTrip('1,1 | 2,2'), { legs: [{ origin: '1,1', destination: '2,2', length: 97.6, time: '-' }], total: { length: 97.6, time: '-' } }, straight);
    assert.equal(line.minutes, null);
    assert.equal(line.route, null);
    assert.equal('legs' in line, false, 'one leg: no legs list');

    assert.match(toRows('trip', 'x', trip, { code: 'ERROR', message: 'Routing is temporarily unavailable, please retry later.' }, settings)[0].error, /No route could be measured/);
    assert.match(toRows('trip', 'x', trip, { code: 'ERROR', message: 'Stop #1 was not found: "A".' }, settings)[0].error, /Stop #1 was not found/);
    assert.deepEqual(toRows('trip', 'Only', readTrip('Only'), null, settings)[0].found, false);
});

test('run: one GET a trip with the secret and the settings; charges what the API counted; rows in order', async () => {
    const api = fakeApi({ delay: (points) => (points[0] === 'A slow street' ? 30 : 0) });
    const h = harness({ input: { trips: ['A slow street | 41.8827,-87.6233', '', '41.8789,-87.6359 | 41.8827,-87.6233 | Depot', 'Only one place'], travelMode: 'truck', route: 'shortest', units: 'km' }, api });
    const result = await h.promise;
    assert.equal(api.calls.length, 2, 'the line with one place is never sent');
    assert.equal(api.calls[0].secret, 's3cret');
    assert.equal(api.calls[0].method, 'GET');
    assert.match(api.calls[0].url, /^https:\/\/example\.test\/api\/apify\/route\?/);
    assert.deepEqual([api.calls[0].query.vehicle, api.calls[0].query.priority, api.calls[0].query.units], ['truck', 'short', 'km']);
    assert.deepEqual(h.charges, [2 + 3]);
    assert.deepEqual(h.pushed.map((r) => r.input), ['A slow street | 41.8827,-87.6233', '41.8789,-87.6359 | 41.8827,-87.6233 | Depot', 'Only one place']);
    assert.deepEqual([result.trips, result.measured, result.lookups, result.rows], [3, 2, 5, 3]);
    assert.equal(h.pushed[0].from, 'Found: A slow street');
    assert.equal(h.pushed[1].legs.length, 2);
});

test('run: a stop not found costs nothing; routing that was only busy is asked again', async () => {
    const api = fakeApi({ notFound: ['Nowhere 0'], busy: ['1,1|2,2'], busyTimes: 1 });
    const h = harness({ input: { trips: ['Nowhere 0 | 1,1', '1,1 | 2,2'] }, api });
    const result = await h.promise;
    assert.deepEqual(h.charges, [1]);
    assert.equal(h.pushed[0].found, false);
    assert.match(h.pushed[0].error, /Stop #1 was not found/);
    assert.equal(h.pushed[1].found, true, 'measured on the second ask');
    assert.equal(api.calls.length, 3);
    assert.equal(result.lookups, 1);
});

test('run: a trip routing can\'t measure gets an error at no cost; many in a row stop the run', async () => {
    let h = harness({ input: { trips: ['1,1 | 2,2'] }, api: fakeApi({ busy: ['1,1|2,2'] }) });
    await h.promise;
    assert.deepEqual(h.charges, []);
    assert.match(h.pushed[0].error, /No route could be measured/);

    const trips = Array.from({ length: 30 }, (_, i) => `1,${i} | 2,${i}`);
    h = harness({ input: { trips }, api: fakeApi({ busy: trips.map((t) => t.replace(' | ', '|')) }) });
    const result = await h.promise;
    assert.ok(FAILURES_IN_A_ROW <= 20);
    assert.equal(result.trips, 20, 'the first round only');
    assert.match(result.stopped, /could not measure 20 trips in a row/);
});

test('run: 45 trips go in rounds of 20, at most PARALLEL calls at a time', async () => {
    let running = 0;
    let most = 0;
    const base = fakeApi();
    const api = {
        calls: base.calls,
        fetchImpl: async (url, options) => {
            running++;
            most = Math.max(most, running);
            await new Promise((resolve) => setTimeout(resolve, 2));
            const out = await base.fetchImpl(url, options);
            running--;
            return out;
        },
    };
    const trips = Array.from({ length: 45 }, (_, i) => `1,${i} | 2,${i}`);
    const h = harness({ input: { trips }, api });
    const result = await h.promise;
    assert.deepEqual(h.charges, [20, 20, 5]);
    assert.equal(result.lookups, 45);
    assert.ok(most <= PARALLEL && most > 1, `at most ${PARALLEL} at a time, ${most} seen`);
});

test('run: Apify\'s free plan measures the first 100 trips and says so', async () => {
    const trips = Array.from({ length: 130 }, (_, i) => `1,${i % 90} | 2,${i % 90}`);
    const h = harness({ input: { trips }, freePlan: true });
    const result = await h.promise;
    assert.equal(h.api.calls.length, FREE_PLAN_LIMIT);
    assert.match(result.stopped, /free plan/);
});

test('run: the maximum cost per run stops it before a trip it can\'t pay, at the most each trip can count', async () => {
    const h = harness({ input: { trips: ['1,1 | 2,2', 'A street | B street', '3,3 | 4,4'] }, limit: 2 });
    const result = await h.promise;
    assert.equal(h.api.calls.length, 1, 'two addresses and a leg could count 3, and only 1 was left');
    assert.match(result.stopped, /maximum cost/);
    assert.deepEqual(h.charges, [1]);
});

test('run: input problems fail before any call', async () => {
    await assert.rejects(harness({ input: { trips: [] } }).promise, /at least one trip/);
    await assert.rejects(harness({ input: { trips: ['1,1 | 2,2'], travelMode: 'boat' } }).promise, /travel mode/);
    await assert.rejects(harness({ input: { trips: ['1,1 | 2,2'] }, secret: '' }).promise, /GELOKY_APIFY_SECRET/);
});

test('run: a refused secret and a server that keeps failing stop the run, charging nothing', async () => {
    let h = harness({ input: { trips: ['1,1 | 2,2'] }, api: fakeApi({ status: [403] }) });
    await assert.rejects(h.promise, /secret is missing or wrong/);
    h = harness({ input: { trips: ['1,1 | 2,2'] }, api: fakeApi({ status: [502, 502, 502, 502] }) });
    await assert.rejects(h.promise, /Tried 4 times/);
    assert.deepEqual(h.charges, []);
    h = harness({ input: { trips: ['1,1 | 2,2'] }, api: fakeApi({ status: [502, 200] }) });
    const result = await h.promise;
    assert.equal(result.lookups, 1, 'a second try that works is charged once');
});
