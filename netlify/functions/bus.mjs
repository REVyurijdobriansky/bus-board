// Netlify Function: fetches MTA bus times for the wall board.
// Save in your repository as netlify/functions/bus.mjs
// Your key is NOT written here. Add it in Netlify as an environment variable named MTA_KEY.

const STOPS = {
  q69:     { route: "Q69",  stop: "552956" },
  q100:    { route: "Q100", stop: "553229" },
  q69rev:  { route: "Q69",  stop: "" },   // opposite direction: add stop number
  q100rev: { route: "Q100", stop: "" }
};

const first = v => Array.isArray(v) ? v[0] : v;

async function arrivals({ route, stop }, key) {
  if (!stop) return [];
  const url = "https://bustime-classic.mta.info/api/siri/stop-monitoring.json?version=2&OperatorRef=MTA" +
    "&MonitoringRef=" + stop + "&MaximumStopVisits=8&MinimumStopVisitsPerLine=3&key=" + encodeURIComponent(key);
  const res = await fetch(url);
  if (!res.ok) throw new Error("MTA answered " + res.status);
  const delivery = first((await res.json()).Siri.ServiceDelivery.StopMonitoringDelivery);
  if (delivery.ErrorCondition) throw new Error("MTA returned an error for stop " + stop);
  return (delivery.MonitoredStopVisit || [])
    .map(v => v.MonitoredVehicleJourney)
    .filter(j => first(j.PublishedLineName) === route)
    .map(j => Date.parse(j.MonitoredCall.ExpectedArrivalTime))  // live predictions only
    .filter(t => !isNaN(t))
    .sort((a, b) => a - b);
}

export default async () => {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  try {
    const key = Netlify.env.get("MTA_KEY");
    if (!key) throw new Error("Add a secret named MTA_KEY");
    const names = Object.keys(STOPS);
    const lists = await Promise.all(names.map(n => arrivals(STOPS[n], key)));
    const body = { trains: [] };
    names.forEach((n, i) => body[n] = lists[i]);
    return new Response(JSON.stringify(body), { headers });
  } catch (e) {
    // Never echo the request URL: it contains the key.
    const safe = /^(MTA |Add a secret)/.test(e.message) ? e.message : "Could not read MTA data";
    return new Response(JSON.stringify({ error: safe }), { status: 502, headers });
  }
};

export const config = { path: "/api/bus" };
