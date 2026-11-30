export default async function handler(req: Request): Promise<Response> {
  const athleteId = Deno.env.get("INTERVALS_ATHLETE_ID");
  const apiKey = Deno.env.get("INTERVALS_API_KEY");

  const auth = {
    "Authorization": "Basic " + btoa("API_KEY:" + apiKey),
    "Content-Type": "application/json",
  };

  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };

  if (req.method === "OPTIONS") {
    return new Response(null, { headers: cors });
  }

  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { ...cors, "Content-Type": "application/json" },
    });

  const url = new URL(req.url);
  const mode = url.searchParams.get("mode");
  const today = new Date().toISOString().split("T")[0];
  const ago14 = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];

  try {
    if (mode === "snapshot") {
      const [wRes, fRes, aRes] = await Promise.all([
        fetch(`https://intervals.icu/api/v1/athlete/${athleteId}/wellness/${today}`, { headers: auth }),
        fetch(`https://intervals.icu/api/v1/athlete/${athleteId}/wellness?oldest=${ago14}&newest=${today}`, { headers: auth }),
        fetch(`https://intervals.icu/api/v1/athlete/${athleteId}/activities?oldest=${ago14}&newest=${today}`, { headers: auth }),
      ]);

      const [w, fd, acts] = await Promise.all([
        wRes.json(),
        fRes.json(),
        aRes.json(),
      ]);

      const wellnessDays = Array.isArray(fd) ? fd : [];
      const latestFitness = wellnessDays.filter((d) => d.ctl !== null).slice(-1)[0] ?? null;
      const recentWeight = wellnessDays.slice().reverse().find((d) => d.weight != null)?.weight ?? null;

      return json({
        date: today,
        wellness: {
          weight: w.weight ?? recentWeight,
          restingHR: w.restingHR,
          hrv: w.hrv4TrainingHRV ?? w.hrvSDNN,
          steps: w.steps,
          sleepSecs: w.sleepSecs,
        },
        fitness: {
          ctl: latestFitness?.ctl ?? null,
          atl: latestFitness?.atl ?? null,
          rampRate: latestFitness?.rampRate ?? null,
        },
        recentActivities: Array.isArray(acts) ? acts.map((a) => ({
          date: a.start_date_local?.split("T")[0],
          name: a.name,
          type: a.type,
          movingTimeSecs: a.moving_time,
          distanceMetres: a.icu_distance,
          avgHR: a.average_heartrate,
          hrLoad: a.hr_load,
          eftp: a.icu_rolling_ftp,
          calories: a.calories,
          elevationGain: a.total_elevation_gain,
          hrZoneTimes: a.icu_hr_zone_times,
        })) : [],
      });

    } else if (mode === "latest") {
      const res = await fetch(
        `https://intervals.icu/api/v1/athlete/${athleteId}/activities?oldest=${ago14}&newest=${today}`,
        { headers: auth },
      );
      const data = await res.json();
      return json(Array.isArray(data) ? data[0] : data);

    } else {
      return json({ error: "Use ?mode=snapshot or ?mode=latest" }, 400);
    }

  } catch (err) {
    return json({ error: err.message }, 500);
  }
}
