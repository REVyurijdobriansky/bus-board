// Netlify Function: fetches MTA bus times for the wall board.
// Save in your repository as netlify/functions/bus.mjs
// Your key is NOT written here. Add it in Netlify as an environment variable named MTA_KEY.

const STOPS = {
  q69:     { route: "Q69",  stop: "552956" },
  q100:    { route: "Q100", stop: "553229" },
  q69rev:  { route: "Q69",  stop: "553077" },   // opposite direction
  q100rev: { route: "Q100", stop: "553228" }
};

const first = v => Array.isArray(v) ? v[0] : v;

// One bus: arrival time, meters from your stop, and the name of the stop it reaches next.
// Everything except the time is optional: if the MTA leaves a field out, it is simply left blank.
function describe(j) {
  const mc = j.MonitoredCall, d = mc.Extensions?.Distances;
  const meters = [d?.DistanceFromCall, mc.DistanceFromStop, d?.DistanceFromStop].map(Number).find(v => !isNaN(v) && v !== null);
  const out = { t: Date.parse(mc.ExpectedArrivalTime), m: meters === undefined ? NaN : meters, next: null, stop: first(mc.StopPointName) || null };
  try {
    const here = Number(d.CallDistanceAlongRoute) - Number(d.DistanceFromCall);   // where the bus is on its route
    const ahead = [].concat(j.OnwardCalls?.OnwardCall || [])
      .map(c => ({ at: Number(c.Extensions?.Distances?.CallDistanceAlongRoute), name: first(c.StopPointName) }))
      .filter(c => c.name && c.at >= here - 1 && c.at < Number(d.CallDistanceAlongRoute))
      .sort((a, b) => a.at - b.at);
    if (ahead.length) out.next = ahead[0].name;
  } catch (e) {}
  if (!out.next) {
    try {   // other layout: each onward call says how far it is from the bus
      const calls = [].concat(j.OnwardCalls?.OnwardCall || [])
        .map(c => ({ d: Number(c.Extensions?.Distances?.DistanceFromCall ?? c.DistanceFromStop), name: first(c.StopPointName) }))
        .filter(c => c.name && !isNaN(c.d) && c.d >= 0 && c.d < (out.m || Infinity))
        .sort((a, b) => a.d - b.d);
      if (calls.length) out.next = calls[0].name;
    } catch (e) {}
  }
  return out;
}

async function arrivals({ route, stop }, key) {
  if (!stop) return [];
  const url = "https://bustime-classic.mta.info/api/siri/stop-monitoring.json?version=2&OperatorRef=MTA" +
    "&MonitoringRef=" + stop + "&MaximumStopVisits=8&MinimumStopVisitsPerLine=3&StopMonitoringDetailLevel=calls" +
    "&key=" + encodeURIComponent(key);
  const res = await fetch(url);
  if (!res.ok) throw new Error("MTA answered " + res.status);
  const delivery = first((await res.json()).Siri.ServiceDelivery.StopMonitoringDelivery);
  if (delivery.ErrorCondition) throw new Error("MTA returned an error for stop " + stop);
  return (delivery.MonitoredStopVisit || [])
    .map(v => v.MonitoredVehicleJourney)
    .filter(j => first(j.PublishedLineName) === route)
    .map(describe)                       // live predictions only
    .filter(x => !isNaN(x.t))
    .sort((a, b) => a.t - b.t);
}

// ---------- Subway: N and W trains leaving Astoria-Ditmars Blvd toward Manhattan ----------
// MTA publishes train times as a GTFS-realtime feed (a compact binary format), so this small reader decodes just what we need.
const TRAIN_FEED = "https://api-endpoint.mta.info/Dataservice/mtagtfs/nyct%2Fgtfs-nqrw";
const TRAIN_STOP = "R01S";            // Astoria-Ditmars Blvd, southbound (toward Manhattan)
const TRAIN_LINES = ["N", "W"];

function* fields(b, i = 0, end = b.length) {
  while (i < end) {
    let tag = 0, mul = 1, byte;
    do { byte = b[i++]; tag += (byte & 127) * mul; mul *= 128; } while (byte & 128);
    const f = Math.floor(tag / 8), wt = tag % 8;
    if (wt === 0) {
      let v = 0; mul = 1;
      do { byte = b[i++]; v += (byte & 127) * mul; mul *= 128; } while (byte & 128);
      yield { f, v };
    } else if (wt === 2) {
      let n = 0; mul = 1;
      do { byte = b[i++]; n += (byte & 127) * mul; mul *= 128; } while (byte & 128);
      yield { f, s: b.subarray(i, i + n) };
      i += n;
    } else if (wt === 1) i += 8;
    else if (wt === 5) i += 4;
    else return;                        // unknown format: stop reading
  }
}
const text = u => new TextDecoder().decode(u);
const eventTime = u => { for (const x of fields(u)) if (x.f === 2) return x.v; return 0; };

function readTrains(buf, nowSec) {
  const out = [];
  for (const ent of fields(buf)) {
    if (ent.f !== 2) continue;                                   // FeedMessage.entity
    for (const tu of fields(ent.s)) {
      if (tu.f !== 3) continue;                                  // FeedEntity.trip_update
      let line = "", at = 0;
      for (const part of fields(tu.s)) {
        if (part.f === 1) for (const t of fields(part.s)) { if (t.f === 5) line = text(t.s); }   // trip.route_id
        if (part.f === 2) {                                      // stop_time_update
          let stop = "", arr = 0, dep = 0;
          for (const u of fields(part.s)) {
            if (u.f === 4) stop = text(u.s);
            if (u.f === 2) arr = eventTime(u.s);
            if (u.f === 3) dep = eventTime(u.s);
          }
          if (stop === TRAIN_STOP) at = dep || arr;
        }
      }
      if (TRAIN_LINES.includes(line) && at >= nowSec - 30) out.push({ line, at: at * 1000 });
    }
  }
  return out.sort((a, b) => a.at - b.at).slice(0, 6);
}

async function trains() {
  try {
    const res = await fetch(TRAIN_FEED);
    if (!res.ok) return [];
    return readTrains(new Uint8Array(await res.arrayBuffer()), Date.now() / 1000);
  } catch (e) { return []; }              // trains are a bonus: never break the buses
}
export { readTrains };

export default async () => {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  try {
    const key = Netlify.env.get("MTA_KEY");
    if (!key) throw new Error("Add a secret named MTA_KEY");
    const names = Object.keys(STOPS);
    const [lists, trainList] = await Promise.all([Promise.all(names.map(n => arrivals(STOPS[n], key))), trains()]);
    const body = { trains: trainList, dist: {}, next: {}, stopName: {} };
    names.forEach((n, i) => {
      const l = lists[i];                       // every list below is in the same order as the times
      body[n] = l.map(x => x.t);
      body.dist[n] = l.map(x => (isNaN(x.m) ? null : Math.round(x.m)));
      body.next[n] = l.map(x => x.next);
      body.stopName[n] = (l.find(x => x.stop) || {}).stop || null;
    });
    return new Response(JSON.stringify(body), { headers });
  } catch (e) {
    // Never echo the request URL: it contains the key.
    const safe = /^(MTA |Add a secret)/.test(e.message) ? e.message : "Could not read MTA data";
    return new Response(JSON.stringify({ error: safe }), { status: 502, headers });
  }
};

export const config = { path: "/api/bus" };
