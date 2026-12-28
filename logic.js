(function (root) {
  "use strict";

  function number(value) {
    if (typeof value === "string" && value.trim() === "") return null;
    if (typeof value !== "number" && typeof value !== "string") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function id(value) {
    if (typeof value !== "string" && typeof value !== "number") return "";
    return String(value).trim();
  }

  function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
  }

  function speeds(walk, sprint) {
    return {
      walk: clamp(number(walk) ?? 1.4, 0.5, 3),
      sprint: clamp(number(sprint) ?? 4.5, 2, 9)
    };
  }

  function point(p) {
    if (!p) return null;
    const lat = number(p.lat);
    const lng = number(p.lng);
    if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return null;
    }
    return { lat, lng };
  }

  function distance(a, b) {
    a = point(a);
    b = point(b);
    if (!a || !b) return null;
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 +
      Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 1.3 * 12742000 * Math.asin(Math.sqrt(clamp(h, 0, 1)));
  }

  function walkingDistance(position, stop, minutes, walk) {
    const d = distance(position, stop);
    if (d !== null) return d;
    const m = number(minutes);
    return m !== null && m >= 0 ? m * 60 * walk : null;
  }

  function mergeStops(rows) {
    const stops = new Map();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row) continue;
      const key = id(row.id);
      if (!key) continue;
      if (!stops.has(key)) {
        stops.set(key, { id: key, name: "", routes: [], lat: null, lng: null });
      }
      const stop = stops.get(key);
      if (!stop.name && typeof row.name === "string") stop.name = row.name.trim();
      if (!point(stop) && point(row)) Object.assign(stop, point(row));
      const route = id(row.rid);
      if (route && !stop.routes.includes(route)) stop.routes.push(route);
    }
    return Array.from(stops.values(), stop => {
      if (!stop.name) stop.name = "Stop " + stop.id;
      return stop;
    });
  }

  function nearest(stops, position, query) {
    const q = String(query || "").trim().toLowerCase();
    return stops.filter(s => (s.name + " " + s.id).toLowerCase().includes(q))
      .map(s => ({ ...s, distance: distance(position, s) }))
      .sort((a, b) => {
        const diff = (a.distance ?? Infinity) - (b.distance ?? Infinity);
        return diff || a.name.localeCompare(b.name);
      });
  }

  function reportAge(receiveTime, fetchedAt) {
    const t = number(receiveTime);
    if (t === null || t < 1000000000000 || t > fetchedAt) return 0;
    return (fetchedAt - t) / 1000;
  }

  function freshness(fetchedAt, now) {
    if (number(fetchedAt) === null) return { age: null, old: false, expired: true };
    const age = Math.max(0, (now - fetchedAt) / 1000);
    return { age, old: age > 60, expired: age > 180 };
  }

  function arrivals(vehicles, stopId, routeId, fetchedAt, now) {
    const stop = id(stopId);
    const route = id(routeId);
    if (!stop || number(fetchedAt) === null) return [];
    const result = [];
    const seen = new Set();
    const elapsed = Math.max(0, (now - fetchedAt) / 1000);

    for (const v of Array.isArray(vehicles) ? vehicles : []) {
      if (!v || number(v.inService) !== 1 || !Array.isArray(v.minutesToNextStops)) {
        continue;
      }
      const age = elapsed + reportAge(v.receiveTime, fetchedAt);
      for (const eta of v.minutesToNextStops) {
        if (!eta || id(eta.stopID) !== stop) continue;
        const rid = id(eta.routeID) || id(v.routeID);
        if (route && route !== rid) continue;
        const minutes = number(eta.minutes);
        if (minutes === null || !Number.isInteger(minutes) || minutes < 0) continue;
        const bus = id(v.equipmentID) || id(eta.equipmentID);
        const seconds = minutes * 60 - age - 30;
        const key = JSON.stringify([bus || "?" + (eta.time || eta.schedule || minutes), rid, stop]);
        const duplicate = JSON.stringify([key, minutes]);
        if (seen.has(duplicate)) continue;
        seen.add(duplicate);
        const capacity = number(v.capacity);
        const load = number(v.load);
        result.push({
          key, bus, route: rid, minutes, seconds, age,
          deadline: now + seconds * 1000,
          fullness: capacity > 0 && load !== null && load >= 0
            ? Math.round(100 * load / capacity) : null
        });
      }
    }
    return result.sort((a, b) => a.seconds - b.seconds);
  }

  function activeRoutes(vehicles, stopId, fetchedAt, now) {
    return Array.from(new Set(
      arrivals(vehicles, stopId, "", fetchedAt, now)
        .filter(a => a.route && a.age <= 180)
        .map(a => a.route)
    ));
  }

  function decide(buses, meters, walk, sprint, lazy) {
    const list = buses.filter(b => b.age === undefined || b.age <= 180);
    if (!list.length) return { kind: buses.length ? "STALE" : "NO_BUS" };
    if (number(meters) === null || meters < 0) return { kind: "LOCATION" };
    const speed = speeds(walk, sprint);
    const first = list[0];
    if (meters <= 30) {
      return { kind: "HERE", bus: list.find(b => b.seconds > 0) || first };
    }
    const bus = list.find(b =>
      b.seconds > 0 && meters / b.seconds <= (lazy ? speed.walk : Math.max(speed.walk, speed.sprint))
    );
    const lostNeed = first.seconds > 0 ? meters / first.seconds : null;
    if (!bus) return { kind: "GIVE_UP", lost: first, lostNeed };
    const needed = meters / bus.seconds;
    const leave = bus.seconds - meters / speed.walk - 60;
    let kind = leave > 0 ? "SIT" : needed <= speed.walk ? "WALK" : "RUN";
    const action = kind;
    if (bus !== first) kind = "GIVE_UP";
    return { kind, bus, lost: bus !== first ? first : null, lostNeed: bus !== first ? lostNeed : null, needed, leave, action };
  }

  const urgency = { NO_BUS: 0, HERE: 0, SIT: 1, WALK: 2, RUN: 3, GIVE_UP: 4 };

  function stabilize(state, next, now) {
    const previous = state && state.value;
    if (!previous || !(next.kind in urgency) || !(previous.kind in urgency) ||
        urgency[next.kind] >= urgency[previous.kind]) {
      return { value: next, pending: null };
    }
    const pending = state.pending;
    if (!pending || pending.kind !== next.kind) {
      return { value: previous, pending: { kind: next.kind, since: now } };
    }
    if (now - pending.since >= 5000) return { value: next, pending: null };
    return state;
  }

  function counter(value) {
    value = value || {};
    return {
      made: Math.max(0, Math.floor(number(value.made) ?? 0)),
      failed: Math.max(0, Math.floor(number(value.failed) ?? 0)),
      skipped: Math.max(0, Math.floor(number(value.skipped) ?? 0)),
      dignity: clamp(Math.round(number(value.dignity) ?? 100), 0, 100)
    };
  }

  function score(value, made) {
    const c = counter(value);
    if (made) c.made++;
    else c.failed++;
    c.dignity = clamp(c.dignity + (made ? 3 : -7), 0, 100);
    return c;
  }

  // Letting a bus go on purpose is dignified.
  function skip(value) {
    const c = counter(value);
    c.skipped++;
    c.dignity = clamp(c.dignity + 1, 0, 100);
    return c;
  }

  // Class mode. Everything here comes from a setup code pasted on the device.
  function clock(value) {
    const m = /^([01]\d|2[0-3]):?([0-5]\d)$/.exec(String(value));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  }

  function dateKey(d) {
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" +
      String(d.getDate()).padStart(2, "0");
  }

  function setup(raw) {
    if (!raw || typeof raw !== "object") return null;
    const text = v => typeof v === "string" ? v.trim().slice(0, 60) : "";
    const span = (v, max, fallback) => clamp(number(v) ?? fallback, 0, max);
    const times = Array.from(new Set((Array.isArray(raw.times) ? raw.times : [])
      .map(clock).filter(t => t !== null))).sort((a, b) => a - b);
    const classes = (Array.isArray(raw.classes) ? raw.classes : []).map(c => c && {
      days: String(c.d || "").replace(/[^0-6]/g, ""), start: clock(c.t),
      name: text(c.n), room: text(c.r), walk: span(c.w, 60, 5),
      off: Array.isArray(c.x) ? c.x.map(String) : []
    }).filter(c => c && c.days && c.start !== null && c.name);
    const dates = v => typeof v === "string" && /^\d{4}-\d\d-\d\d$/.test(v) ? v : "";
    if (!times.length || !classes.length) return null;
    const s = raw.stop && id(raw.stop.id) ? {
      id: id(raw.stop.id), name: text(raw.stop.name) || "Stop " + id(raw.stop.id), routes: [],
      ...(point(raw.stop) || { lat: null, lng: null })
    } : null;
    return { stop: s, route: id(raw.route), routeName: text(raw.routeName), times, classes, ride: span(raw.ride, 120, 20),
      early: span(raw.early, 60, 8), first: dates(raw.first), last: dates(raw.last),
      off: (Array.isArray(raw.off) ? raw.off : []).map(dates).filter(Boolean) };
  }

  function readCode(code) {
    try {
      const body = String(code).replace(/\s+/g, "");
      if (!body.startsWith("SOS1.")) return null;
      const bin = atob(body.slice(5).replace(/-/g, "+").replace(/_/g, "/"));
      const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
      const raw = JSON.parse(new TextDecoder().decode(bytes));
      return setup(raw) ? raw : null;
    } catch {
      return null;
    }
  }

  function nextClass(plan, now) {
    const today = new Date(now);
    let from = 0;
    if (plan.first && dateKey(today) < plan.first) {
      const [y, m, d] = plan.first.split("-").map(Number);
      from = Math.round((new Date(y, m - 1, d, 12) -
        new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12)) / 86400000);
    }
    for (let i = from; i < from + 21; i++) {
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i);
      const key = dateKey(day);
      if (plan.last && key > plan.last) return null;
      if (plan.off.includes(key)) continue;
      const found = plan.classes
        .filter(c => c.days.includes(String(day.getDay())) && !c.off.includes(key))
        .map(c => ({ ...c, day, at: new Date(day.getFullYear(), day.getMonth(), day.getDate(),
          0, c.start).getTime() }))
        .filter(c => c.at > now).sort((a, b) => a.at - b.at)[0];
      if (found) {
        const first = Math.min(...plan.classes.filter(c => c.days.includes(String(day.getDay())) &&
          !c.off.includes(key)).map(c => c.start));
        return { ...found, inDays: i, later: found.start > first };
      }
    }
    return null;
  }

  // walkSeconds may be null when the walk to the stop is unknown.
  function planClass(plan, now, walkSeconds) {
    const c = nextClass(plan, now);
    if (!c) return null;
    const walk = walkSeconds === null ? 0 : walkSeconds * 1000;
    const buses = plan.times.map(m => {
      const dep = new Date(c.day.getFullYear(), c.day.getMonth(), c.day.getDate(), 0, m).getTime();
      return { dep, arrive: dep + (plan.ride + c.walk) * 60000 };
    }).filter(b => b.dep - walk >= now);
    const good = buses.filter(b => b.arrive <= c.at - plan.early * 60000);
    const bus = good.length ? good[good.length - 1] : buses[0] || null;
    if (!bus) return { kind: "NONE", c };
    // Leave 2 minutes of slack at the stop.
    const leave = bus.dep - walk - 120000;
    const late = Math.ceil((bus.arrive - c.at) / 60000);
    return { kind: good.length ? (leave <= now ? "GO" : "PLAN") : late > 0 ? "LATE" : "TIGHT",
      c, bus, leave, late, known: walkSeconds !== null };
  }

  function demo(elapsed, now) {
    const t = ((elapsed % 60000) + 60000) % 60000;
    const phase = Math.floor(t / 10000);
    const within = (t % 10000) / 1000;
    const stop = { id: "14", name: "The Concourse", lat: 32.602, lng: -85.49,
      routes: ["1", "2"] };
    const meters = [320, 155, 80, 200, 12, 100][phase];
    const position = {
      lat: stop.lat + meters / (1.3 * 6371000) * 180 / Math.PI,
      lng: stop.lng
    };
    const vehicles = [];
    function add(bus, route, minutes, age) {
      vehicles.push({
        equipmentID: bus, routeID: route, inService: 1,
        receiveTime: now - age * 1000, load: 21, capacity: 48,
        minutesToNextStops: [{ stopID: 14, routeID: route, minutes }]
      });
    }
    if (phase === 0) add("401", 1, 11, within);
    if (phase === 1) add("402", 1, 3, within);
    if (phase === 2) add("403", 1, 1, within);
    if (phase === 3) {
      add("403", 1, 0, within);
      add("404", 2, 11, within);
    }
    if (phase === 4) add("404", 2, 2, within);
    return { stop, position, vehicles, phase };
  }

  root.SOS = {
    number, id, clamp, speeds, point, distance, walkingDistance, mergeStops,
    nearest, reportAge, freshness, arrivals, activeRoutes, decide, stabilize,
    counter, score, skip, demo,
    clock, dateKey, setup, readCode, nextClass, planClass
  };
})(window);
