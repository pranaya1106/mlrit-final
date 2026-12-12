'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import 'leaflet/dist/leaflet.css';
import type { BusRoute } from '@/lib/transport-routes';
import { ROUTE_PATHS, stopPoint, type LatLng } from '@/lib/transport-geo';

type Leaflet = typeof import('leaflet');
type LMap    = import('leaflet').Map;
type LMarker = import('leaflet').Marker;
type LPolyline = import('leaflet').Polyline;

const NAVY   = '#1f3351';
const ORANGE = '#e85d04';
const BASE_MS = 42000;
const SPEEDS  = [1, 2, 5, 10];

/* ─── reduced-motion hook ─────────────────────────────────────── */
export function usePrefersReducedMotion() {
  const [r, setR] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setR(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  return r;
}

/* ─── geometry helpers ────────────────────────────────────────── */
function haversine(a: LatLng, b: LatLng): number {
  const R = 6371000, d = Math.PI / 180;
  const dLat = (b[0] - a[0]) * d, dLng = (b[1] - a[1]) * d;
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(a[0] * d) * Math.cos(b[0] * d) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Bearing in degrees (0 = north, clockwise) between two lat/lng points. */
function bearing(a: LatLng, b: LatLng): number {
  const d = Math.PI / 180;
  const dLng = (b[1] - a[1]) * d;
  const y = Math.sin(dLng) * Math.cos(b[0] * d);
  const x = Math.cos(a[0] * d) * Math.sin(b[0] * d)
    - Math.sin(a[0] * d) * Math.cos(b[0] * d) * Math.cos(dLng);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function buildGeo(route: BusRoute) {
  const path  = (ROUTE_PATHS[route.routeNumber] ?? []) as LatLng[];
  const stops = route.stops.map(stopPoint).filter((p): p is LatLng => !!p);

  const cum: number[] = [0];
  for (let i = 1; i < path.length; i++)
    cum.push(cum[i - 1] + haversine(path[i - 1], path[i]));
  const total = cum[cum.length - 1] || 1;

  // Pin each stop to its nearest vertex (monotone along the path).
  // geoOffsets = real distance fractions; animOffsets = evenly-spaced time fractions.
  const geoOffsets: number[] = [];
  let cursor = 0;
  for (const s of stops) {
    let best = cursor, bestD = Infinity;
    for (let i = cursor; i < path.length; i++) {
      const d = haversine(path[i], s);
      if (d < bestD) { bestD = d; best = i; }
    }
    geoOffsets.push(cum[best] / total);
    cursor = best;
  }

  // Each inter-stop leg gets equal animation time so short legs are still visible.
  const n = stops.length;
  const animOffsets = stops.map((_, i) => i / Math.max(n - 1, 1));

  return { path, stops, cum, total, geoOffsets, animOffsets };
}

type Geo = ReturnType<typeof buildGeo>;

/**
 * Map animation time t [0,1] → real distance fraction [0,1].
 * Piecewise linear through (animOffset[i], geoOffset[i]) pairs so each
 * inter-stop leg takes the same amount of wall-clock time.
 */
function animToGeo(geo: Geo, t: number): number {
  const { animOffsets: at, geoOffsets: gt } = geo;
  if (!at.length) return t;
  if (t <= at[0]) return gt[0];
  if (t >= at[at.length - 1]) return gt[gt.length - 1];
  for (let i = 1; i < at.length; i++) {
    if (t <= at[i]) {
      const f = (t - at[i - 1]) / (at[i] - at[i - 1] || 1);
      return gt[i - 1] + f * (gt[i] - gt[i - 1]);
    }
  }
  return gt[gt.length - 1];
}

/** Interpolated position along the polyline at real-distance fraction g ∈ [0,1]. */
function pointAtGeo(geo: Geo, g: number): LatLng {
  const target = g * geo.total;
  let i = 1;
  while (i < geo.cum.length - 1 && geo.cum[i] < target) i++;
  const a = geo.path[i - 1], b = geo.path[i];
  const span = geo.cum[i] - geo.cum[i - 1] || 1;
  const f = Math.min(Math.max((target - geo.cum[i - 1]) / span, 0), 1);
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}

/** pointAt using animation time t. */
function pointAt(geo: Geo, t: number): LatLng {
  return pointAtGeo(geo, animToGeo(geo, t));
}

/** Slice of path up to animation time t (for the progress polyline). */
function pathUpTo(geo: Geo, t: number): LatLng[] {
  const g = animToGeo(geo, t);
  const target = g * geo.total;
  const result: LatLng[] = [];
  for (let i = 0; i < geo.path.length; i++) {
    if (geo.cum[i] <= target) {
      result.push(geo.path[i]);
    } else {
      const a = geo.path[i - 1], b = geo.path[i];
      const span = geo.cum[i] - geo.cum[i - 1] || 1;
      const f = (target - geo.cum[i - 1]) / span;
      result.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
      break;
    }
  }
  return result.length ? result : [geo.path[0]];
}

/** Bearing from path vertex just before animation time t to the vertex after. */
function bearingAt(geo: Geo, t: number): number {
  const g = animToGeo(geo, t);
  const target = g * geo.total;
  let i = 1;
  while (i < geo.cum.length - 1 && geo.cum[i] < target) i++;
  return bearing(geo.path[Math.max(0, i - 1)], geo.path[i]);
}

/* ─── marker HTML generators ──────────────────────────────────── */
const STOP_PIN = (n: number, state: 'upcoming' | 'passed' | 'current') => {
  const bg    = state === 'current' ? NAVY    : state === 'passed' ? ORANGE : '#fff';
  const color = state === 'current' ? '#fff'  : state === 'passed' ? '#fff' : NAVY;
  const stroke= state === 'upcoming' ? NAVY   : bg;
  const size  = state === 'current' ? 28 : 24;
  const half  = size / 2;
  return (
    `<span style="display:flex;align-items:center;justify-content:center;` +
    `width:${size}px;height:${size}px;border-radius:50%;` +
    `background:${bg};color:${color};border:2px solid ${stroke};` +
    `font:700 10px/1 ui-monospace,monospace;` +
    `box-shadow:0 2px 8px rgba(0,0,0,0.25);transition:all .15s" ` +
    `data-stop-pin="${n}">${n}</span>`
  );
  void half;
};

/**
 * Bus marker using the real route bus photo.
 * The photo circle stays upright; a direction arrow orbits around it
 * so the heading is communicated without distorting the photo.
 * deg = bearing in degrees (0 = north / up).
 */
const BUS_ICON_HTML = (deg: number, imgSrc: string) =>
  // Outer wrapper — the arrow orbits by rotating this whole container.
  `<div style="width:52px;height:52px;position:relative;transform:rotate(${deg}deg);` +
  `transform-origin:center;transition:transform .1s linear">` +
  // Direction arrow at the top of the wrapper (points "forward").
  `<div style="position:absolute;top:-4px;left:50%;transform:translateX(-50%);` +
  `width:0;height:0;border-left:5px solid transparent;border-right:5px solid transparent;` +
  `border-bottom:9px solid ${ORANGE};filter:drop-shadow(0 1px 2px rgba(0,0,0,.35))"></div>` +
  // Photo circle — counter-rotated so it always faces up regardless of bearing.
  `<div style="position:absolute;inset:6px;border-radius:50%;overflow:hidden;` +
  `border:2.5px solid #fff;box-shadow:0 2px 10px rgba(0,0,0,.35);` +
  `transform:rotate(${-deg}deg);transition:transform .1s linear">` +
  `<img src="${imgSrc}" alt="Bus" style="width:100%;height:100%;object-fit:cover;object-position:center;display:block" />` +
  `</div>` +
  `</div>`;

/* ══════════════════════════════ COMPONENT ════════════════════════ */

export default function TransportRouteMap({ route }: { route: BusRoute }) {
  const prefersReduced = usePrefersReducedMotion();

  /* ── refs ── */
  const hostRef     = useRef<HTMLDivElement>(null);
  const LRef        = useRef<Leaflet | null>(null);
  const mapRef      = useRef<LMap | null>(null);
  const geoRef      = useRef<Geo | null>(null);
  const rafRef      = useRef<number | null>(null);
  const lastRef     = useRef(0);
  const sliderRef   = useRef<HTMLInputElement>(null);

  // Map layers (created once per route).
  const baseLineRef = useRef<LPolyline | null>(null);
  const progLineRef = useRef<LPolyline | null>(null);
  const pinsRef     = useRef<LMarker[]>([]);
  const busRef      = useRef<LMarker | null>(null);
  const busElRef    = useRef<HTMLElement | null>(null); // DOM el for direct style mutation

  /* ── state ── */
  const [ready,   setReady]   = useState(false);
  const [playing, setPlaying] = useState(false);
  const [speed,   setSpeed]   = useState(1);
  const [atStop,  setAtStop]  = useState(0);
  const [progress, setProgress] = useState(0);        // t ∈ [0,1]
  const [view,    setView]    = useState<'overview'|'follow'>('overview');

  const geo = useMemo(() => buildGeo(route), [route]);

  /* Label logic matching AIMS exactly */
  const t = progress;
  const labelPrefix = t >= 1 ? 'Arrived' : (atStop === 0 && t < 0.01 ? 'Starts at' : 'Passed');

  /* ── boot Leaflet map (once) ── */
  useEffect(() => {
    let cancelled = false;
    import('leaflet').then((mod) => {
      const L = (mod.default ?? mod) as unknown as Leaflet;
      if (cancelled || !hostRef.current) return;
      LRef.current = L;
      const map = L.map(hostRef.current, {
        zoomControl: false,
        scrollWheelZoom: false,
        preferCanvas: true,   // smoother for many-vertex polylines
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
      baseLineRef.current = null;
      progLineRef.current = null;
      pinsRef.current = [];
      busRef.current = null;
      busElRef.current = null;
    };
  }, []);

  /* ── redraw route when route or geo changes ── */
  useEffect(() => {
    const L = LRef.current, map = mapRef.current;
    if (!L || !map || !ready || geo.path.length < 2) return;
    geoRef.current = geo;

    // Remove old layers.
    baseLineRef.current?.remove();
    progLineRef.current?.remove();
    pinsRef.current.forEach(m => m.remove());
    busRef.current?.remove();
    pinsRef.current = [];

    // Base route line (muted).
    const base = L.polyline(geo.path, {
      color: NAVY, weight: 5, opacity: 0.18, lineJoin: 'round', lineCap: 'round',
    }).addTo(map);
    baseLineRef.current = base;

    // Progress line (orange, grows as bus moves).
    const prog = L.polyline([geo.path[0]], {
      color: NAVY, weight: 5, opacity: 0.9, lineJoin: 'round', lineCap: 'round',
    }).addTo(map);
    progLineRef.current = prog;

    // Fit to route.
    map.fitBounds(base.getBounds(), { padding: [40, 40], animate: false });

    // Stop pins.
    pinsRef.current = geo.stops.map((pos, i) =>
      L.marker(pos, {
        icon: L.divIcon({
          className: '',
          html: STOP_PIN(i + 1, i === 0 ? 'current' : 'upcoming'),
          iconSize: [24, 24], iconAnchor: [12, 12],
        }),
        title: `${i + 1}. ${route.stops[i]}`,
        keyboard: true,
        zIndexOffset: i === 0 ? 500 : 0,
      }).addTo(map)
    );

    // Bus marker — use the real route photo.
    const ext = route.routeNumber === 2 ? 'jpg' : 'png';
    const imgSrc = `/images/campus/transport/buses/Route ${route.routeNumber} Bus.${ext}`;
    const busMarker = L.marker(geo.path[0], {
      icon: L.divIcon({
        className: '',
        html: BUS_ICON_HTML(0, imgSrc),
        iconSize: [52, 52], iconAnchor: [26, 26],
      }),
      zIndexOffset: 2000,
      interactive: false,
    }).addTo(map);
    busRef.current = busMarker;
    // Grab the DOM element for direct mutation (much faster than setIcon each frame).
    busElRef.current = busMarker.getElement() as HTMLElement | null;

    // Reset state.
    setAtStop(0);
    setProgress(0);
    setPlaying(false);
    setView('overview');
    if (sliderRef.current) sliderRef.current.value = '0';
  }, [geo, ready, route]);

  /* ── update stop pin styles when atStop changes ── */
  useEffect(() => {
    const L = LRef.current;
    if (!L) return;
    pinsRef.current.forEach((marker, i) => {
      const state: 'passed' | 'current' | 'upcoming' =
        i < atStop ? 'passed' : i === atStop ? 'current' : 'upcoming';
      marker.setIcon(L.divIcon({
        className: '',
        html: STOP_PIN(i + 1, state),
        iconSize: i === atStop ? [28, 28] : [24, 24],
        iconAnchor: i === atStop ? [14, 14] : [12, 12],
      }));
      // Raise z-index for current stop.
      (marker as unknown as { setZIndexOffset: (n: number) => void }).setZIndexOffset(
        state === 'current' ? 500 : 0,
      );
    });
  }, [atStop, ready]);

  /* ── paint: move bus + grow progress line ── */
  const paint = (t: number, forceStop?: number) => {
    const g = geoRef.current;
    const map = mapRef.current;
    if (!g) return;

    const pos = pointAt(g, t);
    const deg = bearingAt(g, t);

    // Move bus marker position.
    busRef.current?.setLatLng(pos);

    // Rotate outer wrapper (bearing) and counter-rotate photo circle so photo stays upright.
    const el = busElRef.current;
    if (el) {
      const outer = el.firstElementChild as HTMLElement | null;
      const photoCircle = outer?.lastElementChild as HTMLElement | null;
      if (outer)       outer.style.transform       = `rotate(${deg}deg)`;
      if (photoCircle) photoCircle.style.transform  = `rotate(${-deg}deg)`;
    }

    // Update progress line.
    progLineRef.current?.setLatLngs(pathUpTo(g, t) as [number, number][]);

    // Camera follow.
    if (view === 'follow' && !prefersReduced) {
      map?.panTo(pos, { animate: true, duration: 0.1, easeLinearity: 1 });
    }

    // Sync slider.
    if (sliderRef.current) sliderRef.current.value = String(Math.round(t * 1000));

    // Update progress state (for label).
    setProgress(t);

    // Update reached stop.
    const reached = forceStop ?? g.animOffsets.reduce((acc, o, i) => (t + 1e-4 >= o ? i : acc), 0);
    setAtStop(cur => cur === reached ? cur : reached);
  };

  /* ── playback loop ── */
  useEffect(() => {
    if (!playing || prefersReduced) return;
    lastRef.current = performance.now();
    const tick = (now: number) => {
      const dt = now - lastRef.current;
      lastRef.current = now;
      const t = Math.min(Number(sliderRef.current?.value ?? 0) / 1000 + (dt * speed) / BASE_MS, 1);
      paint(t);
      if (t >= 1) { setPlaying(false); return; }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, speed, prefersReduced, view]);

  /* ── fit map when switching to overview ── */
  useEffect(() => {
    const g = geoRef.current, map = mapRef.current, Lmod = LRef.current;
    if (!g || !map || !Lmod || view !== 'overview') return;
    map.fitBounds(
      Lmod.latLngBounds(g.path as [number, number][]),
      { padding: [40, 40], animate: true, duration: 0.6 },
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  /* ── helpers ── */
  const jumpToStop = (i: number) => {
    const g = geoRef.current;
    if (!g) return;
    const c = Math.min(Math.max(i, 0), g.stops.length - 1);
    setAtStop(c);
    paint(g.animOffsets[c], c);
  };

  const onPlay = () => {
    if (prefersReduced) { jumpToStop(atStop + 1 >= route.stops.length ? 0 : atStop + 1); return; }
    if (Number(sliderRef.current?.value ?? 0) >= 995) { paint(0); }
    if (!playing && view === 'overview') setView('follow');
    setPlaying(p => !p);
  };

  const onRestart = () => { setPlaying(false); paint(0); };

  const hasMap = geo.path.length > 1;

  return (
    <div className="flex h-full flex-col">

      {/* Map canvas */}
      {hasMap && (
        <div className="relative overflow-hidden rounded-2xl border border-[#e5e7eb] bg-[#eef1f5]"
          style={{ height: 'clamp(320px, 42vh, 520px)' }}>
          <div ref={hostRef} className="h-full w-full" />

          {/* Dynamic start/passed/arrived label */}
          <div
            className="pointer-events-none absolute left-3 top-3 z-[500] max-w-[70%] rounded-full border border-[#e5e7eb] bg-white/90 px-3.5 py-1.5 text-xs font-semibold text-[#162740] shadow-sm backdrop-blur-sm"
          >
            <span className="text-[#64748b]">{labelPrefix} · </span>
            {route.stops[atStop]}
          </div>

          {/* Overview / Follow toggle */}
          <div
            className="absolute right-3 top-3 z-[500] flex items-center gap-0.5 rounded-full border border-[#e5e7eb] bg-white/90 p-1 shadow-sm backdrop-blur-sm"
            role="group"
            aria-label="Map view"
          >
            {(['overview', 'follow'] as const).map(v => (
              <button
                key={v}
                type="button"
                onClick={() => setView(v)}
                aria-pressed={view === v}
                className="rounded-full px-2.5 py-1 text-[0.6rem] font-semibold uppercase tracking-wider transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
                style={{
                  background: view === v ? NAVY : 'transparent',
                  color:      view === v ? '#fff' : '#64748b',
                  border: 'none', cursor: 'pointer',
                }}
              >
                {v === 'overview' ? 'Map' : 'Follow'}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Playback controls bar */}
      <div className="mt-3 flex flex-wrap items-center gap-2 rounded-2xl border border-[#e5e7eb] bg-[#f8fafc] p-2 sm:gap-3">

        {/* Play / Pause */}
        <button
          type="button"
          onClick={onPlay}
          aria-label={playing ? 'Pause' : 'Play'}
          className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full transition hover:opacity-90 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
          style={{ background: NAVY, border: 'none', cursor: 'pointer' }}
        >
          {playing ? (
            <svg viewBox="0 0 24 24" width="16" height="16" fill="#fff" aria-hidden="true">
              <rect x="6" y="5" width="4" height="14" rx="1" />
              <rect x="14" y="5" width="4" height="14" rx="1" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" width="16" height="16" fill="#fff" aria-hidden="true">
              <path d="M8 5v14l11-7z" />
            </svg>
          )}
        </button>

        {/* Restart */}
        <button
          type="button"
          onClick={onRestart}
          aria-label="Restart"
          className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full transition hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
          style={{ color: '#475569', background: 'transparent', border: 'none', cursor: 'pointer' }}
        >
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
          </svg>
        </button>

        {/* Scrub slider */}
        <input
          ref={sliderRef}
          type="range"
          min={0}
          max={1000}
          defaultValue={0}
          aria-label="Trip progress"
          onChange={(e) => { setPlaying(false); paint(Number(e.target.value) / 1000); }}
          className="aims-range h-1.5 min-w-[120px] flex-1 cursor-pointer"
        />

        {/* Speed group */}
        <div
          className="flex items-center gap-0.5 rounded-full bg-white p-1 ring-1 ring-[#e5e7eb]"
          role="group"
          aria-label="Preview speed"
        >
          {SPEEDS.map(s => (
            <button
              key={s}
              type="button"
              onClick={() => setSpeed(s)}
              aria-pressed={speed === s}
              className="rounded-full font-mono transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
              style={{
                fontSize: '0.65rem', padding: '4px 9px', border: 'none', cursor: 'pointer',
                background: speed === s ? NAVY : 'transparent',
                color:      speed === s ? '#fff' : '#475569',
                fontWeight: speed === s ? 700 : 500,
              }}
            >
              {s}×
            </button>
          ))}
        </div>
      </div>

      {/* Stop list */}
      <p className="sr-only" role="status" aria-live="polite">
        {`Stop ${atStop + 1} of ${route.stops.length}: ${route.stops[atStop]}`}
      </p>
      <ol className="mt-5 grid grid-cols-1 gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
        {route.stops.map((stop, i) => {
          const active = i === atStop;
          const passed = i < atStop;
          return (
            <li key={`${route.id}-s-${i}`}>
              <button
                type="button"
                onClick={() => { setPlaying(false); jumpToStop(i); }}
                aria-current={active ? 'step' : undefined}
                className="flex w-full items-center gap-2.5 rounded-xl border text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
                style={{
                  padding: '7px 10px', cursor: 'pointer',
                  background:   active ? NAVY : passed ? 'rgba(31,51,81,0.04)' : '#fff',
                  borderColor:  active ? NAVY : passed ? 'rgba(31,51,81,0.18)' : '#e5e7eb',
                }}
              >
                <span
                  className="flex-shrink-0 font-mono"
                  style={{
                    fontSize: '0.6rem', width: 20, height: 20, borderRadius: '50%',
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    background: active ? ORANGE : passed ? 'rgba(31,51,81,0.12)' : '#f1f5f9',
                    color:      active ? '#fff'  : passed ? NAVY : '#94a3b8',
                    fontWeight: 700,
                  }}
                >
                  {i + 1}
                </span>
                <span
                  className="truncate font-sans"
                  style={{
                    fontSize: '0.78rem',
                    color:      active ? '#fff' : '#162740',
                    fontWeight: active ? 700  : 500,
                  }}
                >
                  {stop}
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      <style>{`
        .aims-range {
          -webkit-appearance: none; appearance: none;
          height: 6px; border-radius: 999px; background: #e5e7eb; outline: none;
        }
        .aims-range::-webkit-slider-thumb {
          -webkit-appearance: none; appearance: none;
          width: 14px; height: 14px; border-radius: 50%;
          background: ${NAVY}; border: 2px solid #fff;
          box-shadow: 0 1px 4px rgba(0,0,0,.25); cursor: pointer;
        }
        .aims-range::-moz-range-thumb {
          width: 14px; height: 14px; border-radius: 50%;
          background: ${NAVY}; border: 2px solid #fff; cursor: pointer; border: none;
        }
        .aims-range:focus-visible { box-shadow: 0 0 0 3px rgba(31,51,81,.3); }

        /* Leaflet overrides to match AIMS look */
        .leaflet-container {
          font-family: ui-sans-serif, system-ui, sans-serif;
          background: #eef1f5;
        }
        /* Desaturate OSM tiles so the route and pins stand out */
        .leaflet-tile-pane { filter: saturate(0.18) contrast(0.9) brightness(1.06); }
        .leaflet-control-zoom a {
          color: ${NAVY} !important; border-color: #e5e7eb !important;
          font-weight: 700 !important;
        }
        .leaflet-control-zoom { border: 1px solid #e5e7eb !important; border-radius: 10px !important; overflow: hidden; }
        .leaflet-control-attribution {
          font-size: 10px !important;
          background: rgba(255,255,255,.8) !important;
          border-radius: 6px !important;
        }
      `}</style>
    </div>
  );
}
