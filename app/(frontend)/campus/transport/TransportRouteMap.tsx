'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import 'leaflet/dist/leaflet.css';
import type { BusRoute } from '@/lib/transport-routes';
import { ROUTE_PATHS, stopPoint, type LatLng } from '@/lib/transport-geo';

type Leaflet = typeof import('leaflet');

const NAVY = '#1f3351';
const TEAL = '#e85d04';
const BASE_MS = 42000;
const SPEEDS = [1, 2, 5, 10];

export function usePrefersReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => setReduced(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  return reduced;
}

const PIN = (n: number, passed: boolean) =>
  `<span style="display:flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:50%;` +
  `background:${passed ? TEAL : '#fff'};color:${passed ? '#fff' : NAVY};` +
  `border:2px solid ${passed ? TEAL : NAVY};` +
  `font:700 10px/1 ui-monospace,monospace;box-shadow:0 1px 6px rgba(0,0,0,0.22)">${n}</span>`;

const BUS_PIN =
  `<span style="display:flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:50%;background:${NAVY};box-shadow:0 2px 10px rgba(0,0,0,0.3)">` +
  `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
  `<path d="M8 6v6M16 6v6M2 12h19.5M4 6h16a2 2 0 0 1 2 2v10a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1v-1H5v1a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V8a2 2 0 0 1 2-2Z"/>` +
  `<path d="M6 18h12" stroke="${TEAL}"/></svg></span>`;

function distance(a: LatLng, b: LatLng) {
  const R = 6371000, toR = Math.PI / 180;
  const dLat = (b[0] - a[0]) * toR, dLng = (b[1] - a[1]) * toR;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * toR) * Math.cos(b[0] * toR) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function geometry(route: BusRoute) {
  const path = (ROUTE_PATHS[route.routeNumber] ?? []) as LatLng[];
  const stops = route.stops.map((name) => stopPoint(name)).filter((p): p is LatLng => !!p);

  const cum: number[] = [0];
  for (let i = 1; i < path.length; i++) cum.push(cum[i - 1] + distance(path[i - 1], path[i]));
  const total = cum[cum.length - 1] || 1;

  const offsets: number[] = [];
  let cursor = 0;
  for (const s of stops) {
    let best = cursor, bestD = Infinity;
    for (let i = cursor; i < path.length; i++) {
      const d = distance(path[i], s);
      if (d < bestD) { bestD = d; best = i; }
    }
    offsets.push(cum[best] / total);
    cursor = best;
  }
  return { path, stops, cum, total, offsets };
}

function pointAt(geo: ReturnType<typeof geometry>, t: number): LatLng {
  const target = t * geo.total;
  let i = 1;
  while (i < geo.cum.length - 1 && geo.cum[i] < target) i++;
  const a = geo.path[i - 1], b = geo.path[i];
  const span = geo.cum[i] - geo.cum[i - 1] || 1;
  const f = Math.min(Math.max((target - geo.cum[i - 1]) / span, 0), 1);
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
}

export default function TransportRouteMap({ route }: { route: BusRoute }) {
  const prefersReduced = usePrefersReducedMotion();
  const hostRef = useRef<HTMLDivElement>(null);
  const LRef = useRef<Leaflet | null>(null);
  const mapRef = useRef<import('leaflet').Map | null>(null);
  const layerRef = useRef<import('leaflet').LayerGroup | null>(null);
  const pinsRef = useRef<import('leaflet').Marker[]>([]);
  const busRef = useRef<import('leaflet').Marker | null>(null);
  const geoRef = useRef<ReturnType<typeof geometry> | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastRef = useRef(0);
  const sliderRef = useRef<HTMLInputElement>(null);

  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [atStop, setAtStop] = useState(0);

  const geo = useMemo(() => geometry(route), [route]);

  useEffect(() => {
    let cancelled = false;
    import('leaflet').then((mod) => {
      const L = (mod.default ?? mod) as unknown as Leaflet;
      if (cancelled || !hostRef.current) return;
      LRef.current = L;
      const map = L.map(hostRef.current, { zoomControl: false, scrollWheelZoom: false });
      L.control.zoom({ position: 'topright' }).addTo(map);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      }).addTo(map);
      layerRef.current = L.layerGroup().addTo(map);
      mapRef.current = map;
      setReady(true);
    });
    return () => {
      cancelled = true;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      mapRef.current?.remove();
      mapRef.current = null;
      layerRef.current = null;
      pinsRef.current = [];
      busRef.current = null;
    };
  }, []);

  useEffect(() => {
    const dragging = mapRef.current?.dragging;
    if (!ready || !dragging) return;
    prefersReduced ? dragging.disable() : dragging.enable();
  }, [ready, prefersReduced]);

  useEffect(() => {
    const L = LRef.current, map = mapRef.current, group = layerRef.current;
    if (!L || !map || !group || !ready || geo.path.length < 2) return;
    geoRef.current = geo;
    group.clearLayers();
    pinsRef.current = [];

    group.addLayer(L.polyline(geo.path, { color: NAVY, weight: 6, opacity: 0.15, lineJoin: 'round' }));
    const ink = L.polyline(geo.path, { color: NAVY, weight: 4, opacity: 0.9, lineJoin: 'round' });
    group.addLayer(ink);
    map.fitBounds(ink.getBounds(), { padding: [36, 36] });

    pinsRef.current = geo.stops.map((pos, i) =>
      L.marker(pos, {
        icon: L.divIcon({ className: '', html: PIN(i + 1, i === 0), iconSize: [24, 24], iconAnchor: [12, 12] }),
        title: `${i + 1}. ${route.stops[i]}`,
        alt: `${route.stops[i]}, stop ${i + 1} of ${route.stops.length}`,
        keyboard: true,
      }).addTo(group)
    );
    busRef.current = L.marker(geo.path[0], {
      icon: L.divIcon({ className: '', html: BUS_PIN, iconSize: [28, 28], iconAnchor: [14, 14] }),
      zIndexOffset: 1000,
      interactive: false,
      title: `Route ${route.routeNumber} bus preview`,
      alt: `Animated preview marker for Route ${route.routeNumber}`,
    }).addTo(group);

    setAtStop(0);
    setPlaying(false);
    if (sliderRef.current) sliderRef.current.value = '0';
  }, [geo, ready, route]);

  useEffect(() => {
    const L = LRef.current;
    if (!L) return;
    pinsRef.current.forEach((marker, i) => {
      marker.setIcon(L.divIcon({ className: '', html: PIN(i + 1, i <= atStop), iconSize: [24, 24], iconAnchor: [12, 12] }));
    });
  }, [atStop, ready]);

  const paint = (t: number, forceStop?: number) => {
    const g = geoRef.current;
    if (!g || !busRef.current) return;
    busRef.current.setLatLng(pointAt(g, t));
    if (sliderRef.current) sliderRef.current.value = String(Math.round(t * 1000));
    const reached = forceStop ?? g.offsets.reduce((acc, o, i) => (t + 1e-4 >= o ? i : acc), 0);
    setAtStop((cur) => (cur === reached ? cur : reached));
  };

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
  }, [playing, speed, prefersReduced]);

  const jumpToStop = (i: number) => {
    const g = geoRef.current;
    if (!g) return;
    const clamped = Math.min(Math.max(i, 0), g.stops.length - 1);
    setAtStop(clamped);
    paint(g.offsets[clamped], clamped);
  };

  const onPlay = () => {
    if (prefersReduced) {
      jumpToStop(atStop + 1 >= route.stops.length ? 0 : atStop + 1);
      return;
    }
    if (Number(sliderRef.current?.value ?? 0) >= 995) paint(0);
    setPlaying((p) => !p);
  };

  const hasMap = geo.path.length > 1;

  return (
    <div className="h-full flex flex-col">
      {/* Map canvas */}
      {hasMap && (
        <div className="relative flex-1" style={{ minHeight: 320 }}>
          <div ref={hostRef} className="h-full w-full" style={{ minHeight: 320 }} />
          {/* Start label */}
          <div
            className="pointer-events-none absolute left-3 top-3 z-[500] font-sans font-semibold"
            style={{
              background: 'rgba(255,255,255,0.95)', border: '1px solid #e5e7eb',
              borderRadius: 999, padding: '5px 12px',
              fontSize: '0.74rem', color: NAVY,
              boxShadow: '0 2px 8px rgba(0,0,0,0.08)',
            }}
          >
            Starts at <span style={{ color: '#94a3b8' }}>·</span> {route.stops[0]}
          </div>
        </div>
      )}

      {/* Playback controls */}
      <div
        className="mt-3 flex flex-wrap items-center gap-2 rounded-2xl border border-[#e5e7eb] bg-[#f8fafc] p-3"
      >
        {/* Play/pause */}
        <button
          type="button"
          onClick={onPlay}
          aria-label={
            prefersReduced
              ? 'Move the preview to the next stop'
              : playing
              ? 'Pause the route preview'
              : 'Play the route preview'
          }
          className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
          style={{ background: NAVY, border: 'none', cursor: 'pointer' }}
        >
          {prefersReduced ? (
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5 4l10 8-10 8V4zM19 5v14" />
            </svg>
          ) : playing ? (
            <svg viewBox="0 0 24 24" width="14" height="14" fill="#fff" aria-hidden="true">
              <rect x="6" y="5" width="4" height="14" rx="1" />
              <rect x="14" y="5" width="4" height="14" rx="1" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" width="14" height="14" fill="#fff" aria-hidden="true">
              <path d="M8 5v14l11-7z" />
            </svg>
          )}
        </button>

        {/* Skip-prev */}
        <button
          type="button"
          onClick={() => jumpToStop(atStop - 1)}
          aria-label="Previous stop"
          className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full transition hover:bg-[#e5e7eb] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
          style={{ color: '#475569', background: 'transparent', border: 'none', cursor: 'pointer' }}
        >
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M19 20L9 12l10-8v16zM5 19V5" />
          </svg>
        </button>

        {/* Scrub slider */}
        <input
          ref={sliderRef}
          type="range"
          min={0}
          max={1000}
          defaultValue={0}
          aria-label="Position along the route"
          onChange={(e) => { setPlaying(false); paint(Number(e.target.value) / 1000); }}
          className="aims-range h-1.5 min-w-[120px] flex-1 cursor-pointer"
          style={{ accentColor: NAVY }}
        />

        {/* Skip-next */}
        <button
          type="button"
          onClick={() => jumpToStop(atStop + 1)}
          aria-label="Next stop"
          className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full transition hover:bg-[#e5e7eb] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
          style={{ color: '#475569', background: 'transparent', border: 'none', cursor: 'pointer' }}
        >
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 4l10 8-10 8V4zM19 5v14" />
          </svg>
        </button>

        {/* Speed buttons */}
        <div
          className="flex items-center gap-0.5 rounded-full bg-white p-1 ring-1 ring-[#e5e7eb]"
          role="group"
          aria-label="Preview speed"
        >
          {SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setSpeed(s)}
              aria-pressed={speed === s}
              className="rounded-full font-mono transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
              style={{
                fontSize: '0.65rem', padding: '4px 9px', cursor: 'pointer', border: 'none',
                background: speed === s ? NAVY : 'transparent',
                color: speed === s ? '#fff' : '#475569',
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
                  background: active ? NAVY : passed ? 'rgba(31,51,81,0.04)' : '#fff',
                  borderColor: active ? NAVY : passed ? 'rgba(31,51,81,0.18)' : '#e5e7eb',
                }}
              >
                <span
                  className="flex-shrink-0 font-mono"
                  style={{
                    fontSize: '0.6rem', width: 20, height: 20, borderRadius: '50%',
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    background: active ? TEAL : passed ? 'rgba(31,51,81,0.12)' : '#f1f5f9',
                    color: active ? '#fff' : passed ? NAVY : '#94a3b8',
                    fontWeight: 700,
                  }}
                >
                  {i + 1}
                </span>
                <span
                  className="truncate font-sans"
                  style={{
                    fontSize: '0.78rem',
                    color: active ? '#fff' : '#162740',
                    fontWeight: active ? 700 : 500,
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
        .aims-range { -webkit-appearance: none; appearance: none; height: 6px; border-radius: 999px;
          background: #e5e7eb; outline: none; }
        .aims-range::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 14px; height: 14px;
          border-radius: 50%; background: ${NAVY}; border: 2px solid #fff;
          box-shadow: 0 1px 4px rgba(0,0,0,.25); cursor: pointer; }
        .aims-range::-moz-range-thumb { width: 14px; height: 14px; border-radius: 50%;
          background: ${NAVY}; border: 2px solid #fff; cursor: pointer; }
        .aims-range:focus-visible { box-shadow: 0 0 0 3px rgba(31,51,81,.3); }
        .leaflet-container { font-family: ui-sans-serif, system-ui, sans-serif; background: #eef1f5; }
        .leaflet-tile-pane { filter: saturate(0.2) contrast(0.9) brightness(1.05); }
        .leaflet-control-zoom a { color: ${NAVY} !important; border-color: #e5e7eb !important; }
        .leaflet-control-attribution { font-size: 10px !important; background: rgba(255,255,255,.8) !important; }
      `}</style>
    </div>
  );
}
