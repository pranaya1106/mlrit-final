'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import 'leaflet/dist/leaflet.css';
import type { BusRoute } from '@/lib/transport-routes';
import { ROUTE_PATHS, stopPoint, type LatLng } from '@/lib/transport-geo';

type Leaflet   = typeof import('leaflet');
type LMap      = import('leaflet').Map;
type LMarker   = import('leaflet').Marker;
type LPolyline = import('leaflet').Polyline;

const NAVY   = '#1f3351';
const ORANGE = '#e85d04';

/** Full trip at 1× speed takes this many ms. */
const TRIP_MS = 90_000;
const SPEEDS  = [1, 2, 5, 10] as const;

/* ─── reduced-motion ──────────────────────────────────────────── */
export function usePrefersReducedMotion() {
  const [r, setR] = useState(false);
  useEffect(() => {
    const mq   = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setR(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  return r;
}

/* ─── geometry ────────────────────────────────────────────────── */
function haversine(a: LatLng, b: LatLng): number {
  const R = 6_371_000, r = Math.PI / 180;
  const dLat = (b[0] - a[0]) * r, dLng = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function bearingDeg(a: LatLng, b: LatLng): number {
  const r = Math.PI / 180, dLng = (b[1] - a[1]) * r;
  const y = Math.sin(dLng) * Math.cos(b[0] * r);
  const x = Math.cos(a[0] * r) * Math.sin(b[0] * r)
    - Math.sin(a[0] * r) * Math.cos(b[0] * r) * Math.cos(dLng);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function buildGeo(route: BusRoute) {
  const path  = (ROUTE_PATHS[route.routeNumber] ?? []) as LatLng[];
  const stops = route.stops.map(stopPoint).filter((p): p is LatLng => !!p);

  /* cumulative distance along path vertices */
  const cum: number[] = [0];
  for (let i = 1; i < path.length; i++)
    cum.push(cum[i - 1] + haversine(path[i - 1], path[i]));
  const total = cum[cum.length - 1] || 1;

  /* snap each stop to its nearest vertex, monotone */
  const geoFrac: number[] = [];
  let cursor = 0;
  for (const s of stops) {
    let best = cursor, bestD = Infinity;
    for (let i = cursor; i < path.length; i++) {
      const d = haversine(path[i], s);
      if (d < bestD) { bestD = d; best = i; }
    }
    geoFrac.push(cum[best] / total);
    cursor = best;
  }

  /*
   * Give each inter-stop leg equal wall-clock time (animFrac is evenly spaced
   * 0…1) but map it to the real geographic position (geoFrac). Short urban legs
   * become fully visible; long highway legs don't rush through either.
   */
  const n        = stops.length;
  const animFrac = stops.map((_, i) => i / Math.max(n - 1, 1));

  return { path, stops, cum, total, geoFrac, animFrac };
}

type Geo = ReturnType<typeof buildGeo>;

/** Animation time t → geographic distance fraction. */
function tToGeo(geo: Geo, t: number): number {
  const { animFrac: af, geoFrac: gf } = geo;
  if (!af.length) return t;
  if (t <= af[0]) return gf[0];
  if (t >= af[af.length - 1]) return gf[gf.length - 1];
  for (let i = 1; i < af.length; i++) {
    if (t <= af[i]) {
      const f = (t - af[i - 1]) / (af[i] - af[i - 1] || 1);
      return gf[i - 1] + f * (gf[i] - gf[i - 1]);
    }
  }
  return gf[gf.length - 1];
}

function pointAt(geo: Geo, t: number): LatLng {
  const target = tToGeo(geo, t) * geo.total;
  let i = 1;
  while (i < geo.cum.length - 1 && geo.cum[i] < target) i++;
  const a = geo.path[i - 1], b = geo.path[i];
  const span = geo.cum[i] - geo.cum[i - 1] || 1;
  const f    = Math.min(Math.max((target - geo.cum[i - 1]) / span, 0), 1);
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}

function pathUpTo(geo: Geo, t: number): LatLng[] {
  const target = tToGeo(geo, t) * geo.total;
  const out: LatLng[] = [];
  for (let i = 0; i < geo.path.length; i++) {
    if (geo.cum[i] <= target) { out.push(geo.path[i]); continue; }
    const a = geo.path[i - 1], b = geo.path[i];
    const span = geo.cum[i] - geo.cum[i - 1] || 1;
    const f    = (target - geo.cum[i - 1]) / span;
    out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
    break;
  }
  return out.length ? out : [geo.path[0]];
}

function bearingAt(geo: Geo, t: number): number {
  const target = tToGeo(geo, t) * geo.total;
  let i = 1;
  while (i < geo.cum.length - 1 && geo.cum[i] < target) i++;
  return bearingDeg(geo.path[Math.max(0, i - 1)], geo.path[i]);
}

/* ─── marker HTML ─────────────────────────────────────────────── */
/*
 * Stop badge colours — matches AIMS LINE.light feature-state exactly:
 *   upcoming → white fill, navy stroke, navy text
 *   passed   → navy fill, navy stroke, white text
 *   current  → dark-navy fill (#0d2346), slate stroke (#9fb3cf), white text, larger
 */
const STOP_PIN = (n: number, state: 'upcoming' | 'passed' | 'current') => {
  const fill   = state === 'upcoming' ? '#ffffff' : state === 'passed' ? NAVY   : '#0d2346';
  const stroke = state === 'current'  ? '#9fb3cf' : NAVY;
  const color  = state === 'upcoming' ? NAVY      : '#ffffff';
  const size   = state === 'current'  ? 26        : 22;
  return (
    `<span style="display:flex;align-items:center;justify-content:center;` +
    `width:${size}px;height:${size}px;border-radius:50%;` +
    `background:${fill};color:${color};border:2px solid ${stroke};` +
    `font:700 11px/1 ui-monospace,monospace;` +
    `box-shadow:0 2px 8px rgba(0,0,0,0.2)">${n}</span>`
  );
};

/*
 * Bus icon: real route photo in a circle that stays upright.
 * An orange direction arrow orbits outside to show heading.
 * Outer div rotates for bearing; inner photo div counter-rotates to stay level.
 */
const BUS_ICON_HTML = (deg: number, imgSrc: string) =>
  `<div style="width:52px;height:52px;position:relative;` +
  `transform:rotate(${deg}deg);transform-origin:center;transition:transform .1s linear">` +
  /* Direction arrow at 12 o'clock of the wrapper */
  `<div style="position:absolute;top:-4px;left:50%;transform:translateX(-50%);` +
  `width:0;height:0;border-left:5px solid transparent;border-right:5px solid transparent;` +
  `border-bottom:9px solid ${ORANGE};filter:drop-shadow(0 1px 2px rgba(0,0,0,.4))"></div>` +
  /* Photo circle, counter-rotated so photo stays upright */
  `<div style="position:absolute;inset:6px;border-radius:50%;overflow:hidden;` +
  `border:2.5px solid #fff;box-shadow:0 2px 10px rgba(0,0,0,.3);` +
  `transform:rotate(${-deg}deg);transition:transform .1s linear">` +
  `<img src="${imgSrc}" alt="" style="width:100%;height:100%;object-fit:cover;display:block"/>` +
  `</div></div>`;

/* ══════════════════════════════ COMPONENT ════════════════════════ */

export default function TransportRouteMap({ route }: { route: BusRoute }) {
  const prefersReduced = usePrefersReducedMotion();

  /* refs */
  const hostRef   = useRef<HTMLDivElement>(null);
  const LRef      = useRef<Leaflet | null>(null);
  const mapRef    = useRef<LMap | null>(null);
  const geoRef    = useRef<Geo | null>(null);
  const rafRef    = useRef<number | null>(null);
  const lastRef   = useRef(0);
  const sliderRef = useRef<HTMLInputElement>(null);
  const baseRef   = useRef<LPolyline | null>(null);
  const progRef   = useRef<LPolyline | null>(null);
  const pinsRef   = useRef<LMarker[]>([]);
  const busRef    = useRef<LMarker | null>(null);
  const busElRef  = useRef<HTMLElement | null>(null);

  /* state */
  const [ready,    setReady]    = useState(false);
  const [playing,  setPlaying]  = useState(false);
  const [speed,    setSpeed]    = useState<typeof SPEEDS[number]>(1);
  const [atStop,   setAtStop]   = useState(0);
  const [progress, setProgress] = useState(0);          // t ∈ [0,1]
  const [view,     setView]     = useState<'overview' | 'follow'>('overview');

  const geo = useMemo(() => buildGeo(route), [route]);

  /* AIMS label logic: Starts at / Passed / Arrived */
  const labelText = progress >= 1
    ? 'Arrived'
    : (atStop === 0 && progress < 0.01 ? 'Starts at' : 'Passed');

  /* ── boot Leaflet (once) ── */
  useEffect(() => {
    let cancelled = false;
    import('leaflet').then(mod => {
      const L = (mod.default ?? mod) as unknown as Leaflet;
      if (cancelled || !hostRef.current) return;
      LRef.current = L;
      const map = L.map(hostRef.current, {
        zoomControl: false, scrollWheelZoom: false, preferCanvas: true,
      });
      L.control.zoom({ position: 'topright' }).addTo(map);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      }).addTo(map);
      mapRef.current = map;
      setReady(true);
    });
    return () => {
      cancelled = true;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      mapRef.current?.remove();
      mapRef.current = null;
      baseRef.current = null; progRef.current = null;
      pinsRef.current = []; busRef.current = null; busElRef.current = null;
    };
  }, []);

  /* ── rebuild layers when route changes ── */
  useEffect(() => {
    const L = LRef.current, map = mapRef.current;
    if (!L || !map || !ready || geo.path.length < 2) return;
    geoRef.current = geo;

    baseRef.current?.remove();
    progRef.current?.remove();
    pinsRef.current.forEach(m => m.remove());
    busRef.current?.remove();
    pinsRef.current = [];

    /* Base route — muted, matches AIMS base opacity */
    const base = L.polyline(geo.path, {
      color: NAVY, weight: 5, opacity: 0.3, lineJoin: 'round', lineCap: 'round',
    }).addTo(map);
    baseRef.current = base;

    /* Progress line — solid navy, grows with bus (matches AIMS progress colour) */
    const prog = L.polyline([geo.path[0]], {
      color: NAVY, weight: 5, opacity: 1, lineJoin: 'round', lineCap: 'round',
    }).addTo(map);
    progRef.current = prog;

    map.fitBounds(base.getBounds(), { padding: [40, 40], animate: false });

    /* Stop pins */
    pinsRef.current = geo.stops.map((pos, i) =>
      L.marker(pos, {
        icon: L.divIcon({
          className: '',
          html: STOP_PIN(i + 1, i === 0 ? 'current' : 'upcoming'),
          iconSize: [22, 22], iconAnchor: [11, 11],
        }),
        title: `${i + 1}. ${route.stops[i]}`,
        keyboard: true,
        zIndexOffset: i === 0 ? 500 : 0,
      }).addTo(map)
    );

    /* Bus marker with real route photo */
    const ext    = route.routeNumber === 2 ? 'jpg' : 'png';
    const imgSrc = `/images/campus/transport/buses/Route ${route.routeNumber} Bus.${ext}`;
    const bus    = L.marker(geo.path[0], {
      icon: L.divIcon({
        className: '',
        html: BUS_ICON_HTML(0, imgSrc),
        iconSize: [52, 52], iconAnchor: [26, 26],
      }),
      zIndexOffset: 2000,
      interactive: false,
    }).addTo(map);
    busRef.current = bus;
    busElRef.current = bus.getElement() as HTMLElement | null;

    setAtStop(0); setProgress(0); setPlaying(false); setView('overview');
    if (sliderRef.current) sliderRef.current.value = '0';
  }, [geo, ready, route]);

  /* ── update pin states when atStop changes ── */
  useEffect(() => {
    const L = LRef.current;
    if (!L) return;
    pinsRef.current.forEach((marker, i) => {
      const state: 'passed' | 'current' | 'upcoming' =
        i < atStop ? 'passed' : i === atStop ? 'current' : 'upcoming';
      marker.setIcon(L.divIcon({
        className: '',
        html: STOP_PIN(i + 1, state),
        iconSize:   state === 'current' ? [26, 26] : [22, 22],
        iconAnchor: state === 'current' ? [13, 13] : [11, 11],
      }));
      (marker as unknown as { setZIndexOffset(n: number): void })
        .setZIndexOffset(state === 'current' ? 500 : 0);
    });
  }, [atStop, ready]);

  /* ── paint: advance bus, grow progress line, follow camera ── */
  const paint = (t: number, forceStop?: number) => {
    const g = geoRef.current, map = mapRef.current;
    if (!g) return;

    const pos = pointAt(g, t);
    const deg = bearingAt(g, t);

    busRef.current?.setLatLng(pos);

    /* Direct DOM style mutation — no icon recreation per frame */
    const el = busElRef.current;
    if (el) {
      const outer = el.firstElementChild as HTMLElement | null;
      const inner = outer?.lastElementChild as HTMLElement | null;
      if (outer) outer.style.transform = `rotate(${deg}deg)`;
      if (inner) inner.style.transform = `rotate(${-deg}deg)`;
    }

    progRef.current?.setLatLngs(pathUpTo(g, t) as [number, number][]);

    if (view === 'follow' && !prefersReduced)
      map?.panTo(pos, { animate: true, duration: 0.1, easeLinearity: 1 });

    if (sliderRef.current)
      sliderRef.current.value = String(Math.round(t * 1000));

    setProgress(t);

    const reached = forceStop ?? g.animFrac.reduce(
      (acc, o, i) => (t + 1e-4 >= o ? i : acc), 0,
    );
    setAtStop(cur => cur === reached ? cur : reached);
  };

  /* ── playback rAF loop ── */
  useEffect(() => {
    if (!playing || prefersReduced) return;
    lastRef.current = performance.now();
    const tick = (now: number) => {
      const dt   = now - lastRef.current;
      lastRef.current = now;
      const next = Math.min(
        Number(sliderRef.current?.value ?? 0) / 1000 + (dt * speed) / TRIP_MS, 1,
      );
      paint(next);
      if (next >= 1) { setPlaying(false); return; }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, speed, prefersReduced, view]);

  /* ── fit bounds when switching to overview ── */
  useEffect(() => {
    const g = geoRef.current, map = mapRef.current, L = LRef.current;
    if (!g || !map || !L || view !== 'overview') return;
    map.fitBounds(L.latLngBounds(g.path as [number, number][]), {
      padding: [40, 40], animate: true, duration: 0.6,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  /* ── helpers ── */
  const jumpToStop = (i: number) => {
    const g = geoRef.current;
    if (!g) return;
    const c = Math.min(Math.max(i, 0), g.stops.length - 1);
    setAtStop(c);
    paint(g.animFrac[c], c);
  };

  const onPlay = () => {
    if (prefersReduced) {
      jumpToStop(atStop + 1 >= route.stops.length ? 0 : atStop + 1);
      return;
    }
    if (Number(sliderRef.current?.value ?? 0) >= 995) paint(0);
    if (!playing && view === 'overview') setView('follow');
    setPlaying(p => !p);
  };

  const onRestart = () => { setPlaying(false); paint(0); };

  const hasMap = geo.path.length > 1;

  return (
    <>
      {/* ════════════════════════════════════════════════════════════
          MAP CANVAS
          Matches AIMS exactly:
            h-[420px] on mobile, sm:h-[520px] on sm+
            overflow-hidden rounded-2xl border border-[#e5e7eb] bg-[#eef1f5]
          ════════════════════════════════════════════════════════════ */}
      {hasMap && (
        <div className="relative mt-5 h-[420px] overflow-hidden rounded-2xl border border-[#e5e7eb] bg-[#eef1f5] sm:h-[520px]">
          <div ref={hostRef} className="h-full w-full" />

          {/* Status label — matches AIMS: backdrop-blur, shadow-sm */}
          <div className="pointer-events-none absolute left-3 top-3 z-[500] max-w-[70%] rounded-full border border-[#e5e7eb] bg-white/90 px-3.5 py-1.5 text-xs font-semibold text-[#162740] shadow-sm backdrop-blur">
            <span className="text-[#64748b]">{labelText} · </span>
            {route.stops[atStop]}
          </div>
        </div>
      )}

      {/* ════════════════════════════════════════════════════════════
          CONTROLS BAR
          Matches AIMS: mt-3 flex flex-wrap items-center gap-2 sm:gap-3
            rounded-2xl border border-[#e5e7eb] bg-[#f8fafc] p-2
          Order: play · restart · slider · [view pill] · [speed pill]
          ════════════════════════════════════════════════════════════ */}
      <div className="mt-3 flex flex-wrap items-center gap-2 rounded-2xl border border-[#e5e7eb] bg-[#f8fafc] p-2 sm:gap-3">

        {/* Play / Pause — matches AIMS: h-10 w-10 rounded-full bg-[#1f3351] hover:bg-[#162740] active:scale-95 */}
        <button
          type="button"
          onClick={onPlay}
          aria-label={playing ? 'Pause' : 'Play'}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-[#1f3351] text-white transition hover:bg-[#162740] active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
        >
          {playing ? (
            <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
              <rect x="6" y="5" width="4" height="14" rx="1" />
              <rect x="14" y="5" width="4" height="14" rx="1" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">
              <path d="M8 5v14l11-7z" />
            </svg>
          )}
        </button>

        {/* Restart — matches AIMS: h-9 w-9 rounded-full hover:bg-slate-100 */}
        <button
          type="button"
          onClick={onRestart}
          aria-label="Restart"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[#475569] transition hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
        >
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
        </button>

        {/* Scrub slider — matches AIMS: h-1.5 min-w-[120px] flex-1 accent-[#1f3351] */}
        <input
          ref={sliderRef}
          type="range"
          min={0}
          max={1000}
          defaultValue={0}
          aria-label="Trip progress"
          onChange={e => { setPlaying(false); paint(Number(e.target.value) / 1000); }}
          className="h-1.5 min-w-[120px] flex-1 cursor-pointer accent-[#1f3351]"
        />

        {/* View pill — matches AIMS second pill group: rounded-full bg-white p-1 ring-1 ring-[#e5e7eb] */}
        <div
          className="flex items-center gap-0.5 rounded-full bg-white p-1 ring-1 ring-[#e5e7eb]"
          role="group"
          aria-label="Map view"
        >
          {(['overview', 'follow'] as const).map(v => (
            <button
              key={v}
              type="button"
              onClick={() => setView(v)}
              aria-pressed={view === v}
              className={`rounded-full px-2.5 py-1.5 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50 ${
                view === v
                  ? 'bg-[#1f3351] text-white'
                  : 'text-[#475569] hover:bg-slate-100 hover:text-[#1f3351]'
              }`}
            >
              {v === 'overview' ? 'Map' : 'Follow'}
            </button>
          ))}
        </div>

        {/* Speed pill — matches AIMS: identical structure to view pill */}
        <div
          className="flex items-center gap-0.5 rounded-full bg-white p-1 ring-1 ring-[#e5e7eb]"
          role="group"
          aria-label="Playback speed"
        >
          {SPEEDS.map(s => (
            <button
              key={s}
              type="button"
              onClick={() => setSpeed(s)}
              aria-pressed={speed === s}
              className={`rounded-full px-2.5 py-1.5 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50 ${
                speed === s
                  ? 'bg-[#1f3351] text-white'
                  : 'text-[#475569] hover:bg-slate-100 hover:text-[#1f3351]'
              }`}
            >
              {s}×
            </button>
          ))}
        </div>
      </div>

      {/* ════════════════════════════════════════════════════════════
          STOP LIST
          Matches AIMS exactly:
            mt-5 grid grid-cols-1 gap-1.5 sm:grid-cols-2 xl:grid-cols-3
          Stop item: flex gap-3 rounded-xl border px-3 py-2 text-sm
          Active:   border-[#1f3351] bg-[#1f3351] text-white
          Others:   border-transparent hover:border-[#e5e7eb] hover:bg-slate-50
          Badge:    h-6 w-6 rounded-full text-[11px] font-bold
          ════════════════════════════════════════════════════════════ */}
      <p className="sr-only" role="status" aria-live="polite">
        Stop {atStop + 1} of {route.stops.length}: {route.stops[atStop]}
      </p>
      <ol className="mt-5 grid grid-cols-1 gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
        {route.stops.map((stop, i) => {
          const isActive = i === atStop;
          const isPassed = i < atStop;
          return (
            <li key={`${route.id}-s-${i}`}>
              <button
                type="button"
                onClick={() => { setPlaying(false); jumpToStop(i); }}
                aria-current={isActive ? 'step' : undefined}
                className={`flex w-full items-center gap-3 rounded-xl border px-3 py-2 text-left text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50 ${
                  isActive
                    ? 'border-[#1f3351] bg-[#1f3351] text-white'
                    : 'border-transparent hover:border-[#e5e7eb] hover:bg-slate-50'
                }`}
              >
                {/* Badge — h-6 w-6, matches AIMS exactly */}
                <span
                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                    isActive
                      ? 'bg-white text-[#1f3351]'
                      : isPassed
                      ? 'bg-[#1f3351] text-white'
                      : 'border border-[#cbd5e1] text-[#64748b]'
                  }`}
                >
                  {i + 1}
                </span>
                {/* Stop name */}
                <span className={`truncate ${isActive ? 'font-semibold' : 'text-[#162740]'}`}>
                  {stop}
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      {/* Leaflet overrides — desaturated tiles match AIMS Carto Positron feel */}
      <style>{`
        .leaflet-tile-pane      { filter: saturate(0.18) contrast(0.9) brightness(1.06); }
        .leaflet-container      { font-family: ui-sans-serif, system-ui, sans-serif; background: #eef1f5; }
        .leaflet-control-zoom   { border: 1px solid #e5e7eb !important; border-radius: 10px !important; overflow: hidden; box-shadow: 0 1px 4px rgba(0,0,0,.08) !important; }
        .leaflet-control-zoom a { color: ${NAVY} !important; border-color: #e5e7eb !important; font-weight: 700 !important; }
        .leaflet-control-attribution { font-size: 10px !important; background: rgba(255,255,255,.8) !important; border-radius: 6px !important; }
      `}</style>
    </>
  );
}
