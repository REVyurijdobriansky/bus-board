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

export default async (req) => {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  try {
    const key = Netlify.env.get("MTA_KEY");
    if (!key) throw new Error("Add a secret named MTA_KEY");
    if (req?.url && new URL(req.url).searchParams.get("debug")) {
      const res = await fetch("https://bustime-classic.mta.info/api/siri/stop-monitoring.json?version=2&OperatorRef=MTA" +
        "&MonitoringRef=" + STOPS.q69.stop + "&MaximumStopVisits=2&StopMonitoringDetailLevel=calls&key=" + encodeURIComponent(key));
      const v = first((await res.json()).Siri.ServiceDelivery.StopMonitoringDelivery).MonitoredStopVisit?.[0];
      if (v?.MonitoredVehicleJourney?.OnwardCalls?.OnwardCall) v.MonitoredVehicleJourney.OnwardCalls.OnwardCall = v.MonitoredVehicleJourney.OnwardCalls.OnwardCall.slice(0, 2);
      return new Response(JSON.stringify({ sample: v || null }, null, 1), { headers });
    }
    const names = Object.keys(STOPS);
    const lists = await Promise.all(names.map(n => arrivals(STOPS[n], key)));
    const body = { trains: [], dist: {}, next: {}, stopName: {} };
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
