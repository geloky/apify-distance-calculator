# Distance Calculator

Get the driving distance and travel time of every trip on your list. Each end of a trip can be an address or a point
(latitude,longitude), anywhere in the world, and a trip can pass through more stops on the way. Run the Actor and
download the results as a spreadsheet, CSV or JSON.

Use it to price deliveries and service calls, to plan field visits and check mileage, or to see how far your
customers are from your stores and offices.

Made by [Geloky](https://geloky.com), the batch geocoder for spreadsheets.

## What you get

For each trip:

- `from` and `to`: the address found for each end, or the point as you gave it
- `distance` in miles or km, by road or in a straight line
- `minutes`: the travel time by car, by truck or on foot
- `stops`: how many places the trip goes through; a route through more than two also lists its `legs`, each with
  its own distance and time
- the points of both ends: `from_latitude`, `from_longitude`, `to_latitude` and `to_longitude`

Choose **One row per leg** to get each leg of a route on a row of its own.

## Input

```json
{
    "trips": [
        "233 S Wacker Dr, Chicago, IL 60606 | 875 N Michigan Ave, Chicago, IL 60611",
        "40.7484,-73.9857 | 40.7580,-73.9855 | 40.7061,-73.9969"
    ],
    "travelMode": "car",
    "route": "fastest",
    "units": "mi",
    "rows": "trip"
}
```

- `trips`: one trip per line, its places apart by `|`, or by a tab when you paste two columns from a spreadsheet. Up
  to 25 places a trip, measured in the order given.
- `travelMode`: `car`, `truck`, `walk`, or `straight` for a straight line, with no travel time.
- `route`: `fastest` or `shortest`.
- `units`: `mi` or `km`.
- `rows`: `trip` (one row per trip) or `leg` (one row per leg).

## Output

One row per trip, in the order given:

```json
{
    "input": "233 S Wacker Dr, Chicago, IL 60606 | 875 N Michigan Ave, Chicago, IL 60611",
    "found": true,
    "from": "233 S Wacker Dr, Chicago, Illinois, 60606",
    "to": "875 N Michigan Ave, Chicago, Illinois, 60611",
    "stops": 2,
    "distance": 2.115,
    "minutes": 13.66,
    "units": "mi",
    "mode": "car",
    "route": "fastest",
    "from_latitude": 41.878665905389,
    "from_longitude": -87.635874109173,
    "to_latitude": 41.898802044754,
    "to_longitude": -87.622975868929
}
```

A route through stops, like the second example trip from the Empire State Building to Times Square and on to the
Brooklyn Bridge, gets its totals (7.553 miles, 36.86 minutes) and a `legs` list with each leg's `from`, `to`,
`distance` and `minutes`.

A trip that can't be measured gets one row with `found: false` and an `error` saying why: a place that wasn't found,
or no road between its places.

## Price

**$1.25 per 1,000 lookups**, and $0.00005 each time a run starts. Each leg of a trip is one lookup, and each
different address one more, for finding it:

- between two points: 1 lookup, $0.00125
- between two addresses: 3 lookups, $0.00375
- a route through 5 points: 4 lookups, $0.005

A trip that can't be measured costs nothing, nor does one with a place that isn't found.

Set a maximum cost per run in Apify, and the run stops before it. On Apify's free plan, a run measures the first 100
trips.

## Tips

- Write each address on one line, with its city and its state or country: `233 S Wacker Dr, Chicago, IL` finds more
  than `233 S Wacker Dr`.
- Points are latitude first: `41.8789,-87.6359`.
- An address counts on every trip it is on. For a place on many trips, like a depot, give its point instead and save
  a lookup each time.
- A straight line needs no road: use it for places across water, or for distances as the crow flies.
- AI agents can run this Actor as a tool through Apify's MCP server.

## More from Geloky

- Distances and travel times for a whole Excel or CSV file: [geloky.com/distance](https://geloky.com/distance/).
- The nearest store or office for every customer: [geloky.com/distance/nearest-location](https://geloky.com/distance/nearest-location).
- The Geloky API and MCP server for your own code and AI assistants: [geloky.com/help-api](https://geloky.com/help-api).
- Geloky's other Actors: [Batch Geocoder](https://apify.com/geloky/batch-geocoder),
  [Distance Matrix](https://apify.com/geloky/distance-matrix),
  [Nearest Location Finder](https://apify.com/geloky/nearest-location-finder),
  [US ZIP Code, County & City Lookup](https://apify.com/geloky/us-zip-code-county-city-lookup) and
  [ZIP Codes Within Radius](https://apify.com/geloky/zip-codes-within-radius).
- Questions or a problem: [hello@geloky.com](mailto:hello@geloky.com).
