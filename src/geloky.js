// The Actor's work, apart from the Apify SDK so it can be tested with plain Node (test/geloky.test.mjs).
// It calls the Geloky API behind this Actor (modules/api/controllers/ApifyController.php in Geloky's code), which
// measures each trip and counts what it looked up in the X-Geloky-Lookups header: 1 per leg, plus 1 per different
// address. The Actor charges that many "lookup" events. A trip that can't be measured counts nothing.

export const API_BASE = 'https://geloky.com/api/apify';
/** stops in one trip, as the API takes them */
export const MAX_STOPS = 25;
/** a longer stop is no address; the API reads 500 characters at most anyway */
export const MAX_STOP_CHARS = 500;
/** trips one run measures for a user on Apify's free plan, as Geloky's own free plan */
export const FREE_PLAN_LIMIT = 100;
/** trips measured at once */
export const PARALLEL = 4;
/** trips in a round: measured PARALLEL at a time, then saved in the input's order and charged */
export const ROUND = 20;
/** trips in a row that routing couldn't measure before the run stops: routing is down, not one trip */
export const FAILURES_IN_A_ROW = 10;
/** the pay-per-event event: one leg, one more for each different address */
export const EVENT = 'lookup';

/** the travel modes, as the API names them */
export const MODES = { car: 'auto', truck: 'truck', walk: 'walk', straight: 'direct' };

// two numbers, as the API reads a point: latitude first, then longitude, apart by a comma or a space
const POINT = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*(?:,\s*|\s+)(-?\d{1,3}(?:\.\d+)?)\s*$/;
// what the API answers when no routing service could measure a trip (busy, or no road between its stops)
const NOT_MEASURED = /temporarily unavailable/i;

/** The input's list without blank lines, each line trimmed. */
export function cleanList(list) {
    return (Array.isArray(list) ? list : [])
        .map((item) => String(item ?? '').trim())
        .filter((item) => item !== '');
}

/**
 * One line of the input as a trip: its stops, apart at | or at a tab (two columns pasted from a spreadsheet), each
 * a point (latitude,longitude) or an address.
 *
 * @returns {{stops: string[], cost: number, error: string|null}} cost: the most the trip can count, a leg each plus
 *     each different address; error: why it can't be measured, answered at once and free
 */
export function readTrip(line) {
    const parts = String(line).split(/[|\t]/).map((part) => part.trim()).filter((part) => part !== '');
    if (parts.length < 2) {
        return { stops: [], cost: 0, error: 'A trip needs where from and where to, apart by |, like: 233 S Wacker Dr, Chicago, IL | 41.8827,-87.6233' };
    }
    if (parts.length > MAX_STOPS) {
        return { stops: [], cost: 0, error: `A trip has at most ${MAX_STOPS} stops; this one has ${parts.length}.` };
    }
    const stops = [];
    const addresses = new Set();
    for (const [i, part] of parts.entries()) {
        const match = POINT.exec(part);
        if (match) {
            if (Math.abs(Number(match[1])) > 90 || Math.abs(Number(match[2])) > 180) {
                return { stops: [], cost: 0, error: `Stop ${i + 1} is not a point: write it as latitude,longitude, like 41.8789,-87.6359.` };
            }
            stops.push(`${match[1]},${match[2]}`);
        } else {
            const address = part.slice(0, MAX_STOP_CHARS);
            stops.push(address);
            addresses.add(address);
        }
    }
    return { stops, cost: stops.length - 1 + addresses.size, error: null };
}

/** A problem with the input or a call the API refused: the run stops, and nothing is charged for it. */
export class GelokyError extends Error {}

/**
 * How the trips are measured, as the API takes it.
 *
 * @returns {{mode: string, vehicle: string, route: 'fastest'|'shortest', priority: 'fast'|'short', units: 'mi'|'km', apiUnits: 'ml'|'km'}}
 */
export function readSettings(input) {
    const mode = input?.travelMode ?? 'car';
    if (!Object.hasOwn(MODES, mode)) {
        throw new GelokyError('The travel mode must be car, truck, walk or straight.');
    }
    const route = input?.route ?? 'fastest';
    if (route !== 'fastest' && route !== 'shortest') {
        throw new GelokyError('The route must be fastest or shortest.');
    }
    const units = String(input?.units ?? 'mi').toLowerCase() === 'km' ? 'km' : 'mi';
    return { mode, vehicle: MODES[mode], route, priority: route === 'shortest' ? 'short' : 'fast', units, apiUnits: units === 'km' ? 'km' : 'ml' };
}

/**
 * Measures one trip. An answer that no routing service could measure it is asked again twice, a few seconds
 * apart, in case routing was only busy.
 *
 * @returns {Promise<{answer: object, lookups: number}>} the API's answer (legs and total, or code ERROR and a
 *     message) and what it counted
 */
export async function measure({ stops, settings, secret, fetchImpl = fetch, base = API_BASE, sleep = wait, tries = 4, busyTries = 3 }) {
    const query = new URLSearchParams({
        points: JSON.stringify(stops), vehicle: settings.vehicle, priority: settings.priority, units: settings.apiUnits,
    });
    let problem = '';
    let busy = 0;
    for (let attempt = 1; attempt <= tries; attempt++) {
        let response;
        try {
            response = await fetchImpl(`${base}/route?${query}`, {
                method: 'GET',
                headers: { 'X-Geloky-Apify-Secret': secret, Accept: 'application/json' },
            });
        } catch (error) {
            problem = `Geloky could not be reached: ${error.message}`;
            response = null;
        }
        if (response && response.status === 403) {
            throw new GelokyError('Geloky refused the Actor\'s calls. Its secret is missing or wrong; please tell hello@geloky.com.');
        }
        if (response && response.ok) {
            const answer = await response.json();
            const lookups = Number.parseInt(response.headers.get('x-geloky-lookups') ?? '0', 10) || 0;
            if (answer && Array.isArray(answer.legs)) {
                return { answer, lookups };
            }
            if (answer && answer.code === 'ERROR' && typeof answer.message === 'string') {
                if (NOT_MEASURED.test(answer.message) && ++busy < busyTries) {
                    await sleep(2000 * 3 ** (busy - 1));
                    attempt--; // not a failed call: the trip is asked again
                    continue;
                }
                return { answer, lookups };
            }
            throw new GelokyError(`Geloky answered: ${JSON.stringify(answer).slice(0, 300)}`);
        }
        if (response) {
            problem = `Geloky answered HTTP ${response.status}.`;
        }
        if (attempt < tries) {
            await sleep(1000 * 3 ** (attempt - 1));
        }
    }
    throw new GelokyError(`${problem} Tried ${tries} times; nothing was charged for this trip.`);
}

/** Runs task on each item, at most size at a time; the results in the items' order. */
export async function pool(items, size, task) {
    const results = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await task(items[i], i);
        }
    });
    await Promise.all(workers);
    return results;
}

/** The trips in rounds of at most ROUND. */
export function rounds(items) {
    const out = [];
    for (let i = 0; i < items.length; i += ROUND) {
        out.push(items.slice(i, i + ROUND));
    }
    return out;
}

const numberOf = (value) => (value === '-' || value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));

/** A leg's end, "lat,lon", as two numbers. */
function pointOf(text) {
    const [latitude, longitude] = String(text ?? '').split(',').map(numberOf);
    return [latitude ?? null, longitude ?? null];
}

/** Why a trip wasn't measured, in the words a row shows. */
function errorText(message) {
    if (!message) {
        return 'This trip was not measured.';
    }
    if (NOT_MEASURED.test(message)) {
        return 'No route could be measured between these places: there may be no road between them, or routing was busy. Nothing was charged; run it again later, or choose a straight line.';
    }
    return message;
}

/**
 * The output rows for one trip.
 *
 * @param {'trip'|'leg'} layout one row per trip, or one row per leg
 * @param {string} input the line as given
 * @param {{stops: string[], error: string|null}} trip from readTrip()
 * @param {object|null} answer the API's answer, null for a trip that was never sent
 * @param {object} settings from readSettings()
 * @returns {object[]}
 */
export function toRows(layout, input, trip, answer, settings) {
    if (trip.error) {
        return [{ input, found: false, error: trip.error }];
    }
    if (!answer || !Array.isArray(answer.legs) || !answer.legs.length) {
        return [{ input, found: false, error: errorText(answer && answer.message) }];
    }
    const how = { units: settings.units, mode: settings.mode, route: settings.mode === 'straight' ? null : settings.route };
    const legs = answer.legs.map((leg, i) => {
        const [fromLatitude, fromLongitude] = pointOf(leg.origin);
        const [toLatitude, toLongitude] = pointOf(leg.destination);
        return {
            from: leg.origin_address || trip.stops[i],
            to: leg.destination_address || trip.stops[i + 1],
            distance: numberOf(leg.length),
            minutes: numberOf(leg.time),
            from_latitude: fromLatitude,
            from_longitude: fromLongitude,
            to_latitude: toLatitude,
            to_longitude: toLongitude,
        };
    });
    if (layout === 'leg') {
        return legs.map((leg, i) => ({ input, found: true, leg: i + 1, ...leg, ...how }));
    }
    const first = legs[0];
    const last = legs[legs.length - 1];
    const row = {
        input,
        found: true,
        from: first.from,
        to: last.to,
        stops: trip.stops.length,
        distance: numberOf(answer.total && answer.total.length),
        minutes: numberOf(answer.total && answer.total.time),
        ...how,
        from_latitude: first.from_latitude,
        from_longitude: first.from_longitude,
        to_latitude: last.to_latitude,
        to_longitude: last.to_longitude,
    };
    if (legs.length > 1) {
        row.legs = legs;
    }
    return [row];
}

/**
 * The whole run.
 *
 * @param {object} o
 * @param {object} o.input the Actor's input: trips, travelMode, route, units, rows
 * @param {string} o.secret GELOKY_APIFY_SECRET
 * @param {boolean} o.freePlan the user is on Apify's free plan
 * @param {(count: number) => Promise<{eventChargeLimitReached: boolean}>} o.charge charges `count` lookups
 * @param {() => number} o.chargeableLookups how many more lookups the user's spending limit allows
 * @param {(rows: object[]) => Promise<void>} o.pushData
 * @param {{info: Function, warning: Function}} o.log
 * @returns {Promise<{trips: number, measured: number, rows: number, lookups: number, stopped: string}>}
 */
export async function run({ input, secret, freePlan, charge, chargeableLookups, pushData, log, fetchImpl = fetch, base = API_BASE, sleep = wait }) {
    const lines = cleanList(input && input.trips);
    if (!lines.length) {
        throw new GelokyError('Add at least one trip to the input: where from and where to, apart by |.');
    }
    const settings = readSettings(input);
    const layout = input.rows === 'leg' ? 'leg' : 'trip';
    if (!secret) {
        throw new GelokyError('The Actor has no GELOKY_APIFY_SECRET; please tell hello@geloky.com.');
    }

    let work = lines.map((line) => ({ input: line, trip: readTrip(line) }));
    let stopped = '';
    if (freePlan && work.length > FREE_PLAN_LIMIT) {
        stopped = `Apify's free plan measures ${FREE_PLAN_LIMIT} trips a run; the first ${FREE_PLAN_LIMIT} were measured. A paid Apify plan measures the whole list.`;
        work = work.slice(0, FREE_PLAN_LIMIT);
    }

    const maxCost = 'The run reached the maximum cost you set for it; the rest was not measured.';
    let rows = 0;
    let lookups = 0;
    let done = 0;
    let measured = 0;
    let failing = 0;
    for (const round of rounds(work)) {
        // the trips this round can pay for, at the most each can count
        let left = chargeableLookups();
        const batch = [];
        for (const item of round) {
            if (item.trip.cost > left) {
                break;
            }
            batch.push(item);
            left -= item.trip.cost;
        }
        if (!batch.length) {
            stopped = maxCost;
            break;
        }
        const results = await pool(batch, PARALLEL, (item) => (item.trip.error ? null
            : measure({ stops: item.trip.stops, settings, secret, fetchImpl, base, sleep })));
        const out = [];
        let counted = 0;
        batch.forEach((item, i) => {
            const result = results[i];
            out.push(...toRows(layout, item.input, item.trip, result && result.answer, settings));
            if (!result) {
                return;
            }
            counted += result.lookups;
            if (Array.isArray(result.answer.legs)) {
                measured++;
                failing = 0;
            } else if (NOT_MEASURED.test(result.answer.message)) {
                failing++;
            }
        });
        await pushData(out);
        rows += out.length;
        done += batch.length;
        lookups += counted;
        if (counted > 0) {
            const charged = await charge(counted);
            if (charged && charged.eventChargeLimitReached && done < work.length) {
                stopped = maxCost;
                break;
            }
        }
        if (failing >= FAILURES_IN_A_ROW && done < work.length) {
            stopped = `Routing could not measure ${failing} trips in a row, so the run stopped; the rest was not measured. Nothing was charged for the trips not measured. Run it again later.`;
            break;
        }
        if (batch.length < round.length) {
            stopped = maxCost;
            break;
        }
        log.info(`Measured ${done} of ${work.length} trips.`);
    }
    if (stopped) {
        log.warning(stopped);
    }
    return { trips: done, measured, rows, lookups, stopped };
}

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
