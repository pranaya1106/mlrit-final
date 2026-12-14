'use client';

import { useEffect, useRef, useState } from 'react';
import type { BusRoute } from '@/lib/transport-routes';
import { ROUTE_PATHS, STOP_POINTS, CAMPUS } from '@/lib/transport-geo';
import { Locate, Compass, Map as MapIcon, Play, Pause, RotateCcw } from 'lucide-react';

/* ── reduced-motion hook (exported for TransportRoutes.tsx) ── */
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

/* ── constants (from AIMS BusRouteTracker verbatim) ── */
const TRIP_SECONDS = 90;
const SPEEDS = [1, 2, 5, 10] as const;
type Speed = (typeof SPEEDS)[number];
type CameraMode = 'follow' | 'free' | 'overview';
const CAMERA_EASE  = 0.08;
const ROTATE_EASE  = 0.03;
const FOLLOW_ZOOM  = 14.2;
const FIT_PADDING  = 50;
const followZoom   = (s: number) => FOLLOW_ZOOM - Math.log2(s) * 0.75;

/* ── AIMS colors ── */
const BASE_COLOR     = 'rgba(31,51,81,0.3)';
const PROGRESS_COLOR = '#1f3351';
const LABEL_COLOR    = '#162740';
const HALO_COLOR     = '#ffffff';

/* ── geometry helpers ── */
function toLngLat(c: [number, number]): [number, number] { return [c[1], c[0]]; }

function getCoords(routeNumber: number): [number, number][] {
  const p = ROUTE_PATHS[routeNumber];
  return p && p.length >= 2 ? p.map(toLngLat) : [];
}

function stopLL(name: string): [number, number] | null {
  const pt = STOP_POINTS[name] ?? (name === 'MLRIT' ? CAMPUS : null);
  return pt ? [pt[1], pt[0]] : null;
}

/* ── lerp helpers ── */
function lerp(a: number, b: number, t: number) { return a + (b - a) * t; }
function lerpBearing(a: number, b: number, t: number) {
  return a + (((b - a) % 360 + 540) % 360 - 180) * t;
}

/* ── stored turf geometry (populated after first load) ── */
interface GeoCache {
  turf:    typeof import('@turf/turf');
  lineStr: ReturnType<typeof import('@turf/turf').lineString>;
  totalKm: number;
  stopKm:  number[];
  stopPos: [number, number][]; // display coords for each stop
  coords:  [number, number][]; // raw route coords
  bounds:  [[number,number],[number,number]];
}

/* ═══════════════════════════════════════════════════════════════════════
   COMPONENT
   ═══════════════════════════════════════════════════════════════════════ */
export default function TransportRouteMap({ route }: { route: BusRoute }) {
  const containerRef = useRef<HTMLDivElement>(null);

  /* stable refs — never trigger re-renders */
  const mapRef     = useRef<import('maplibre-gl').Map | null>(null);
  const busRef     = useRef<import('@/lib/busLayer').BusLayerHandle | null>(null);
  const geoRef     = useRef<GeoCache | null>(null);
  const rafRef     = useRef<number>(0);
  const mapReady   = useRef(false);
  const userMoving = useRef(false);

  /* playback refs (avoid stale closure in rAF) */
  const progressRef = useRef(0);
  const playingRef  = useRef(false);
  const speedRef    = useRef<Speed>(1);
  const cameraRef   = useRef<CameraMode>('overview');

  /* camera lerp state */
  const camCenter  = useRef<[number,number]>([78.44, 17.59]);
  const camZoom    = useRef(10);
  const camPitch   = useRef(0);
  const camBearing = useRef(0);
  const lastBusPos = useRef<[number,number] | null>(null);

  /* react state — only what drives renders */
  const [loaded,   setLoaded]   = useState(false);
  const [errored,  setErrored]  = useState(false);
  const [playing,  setPlaying]  = useState(false);
  const [speed,    setSpeed]    = useState<Speed>(1);
  const [camera,   setCamera]   = useState<CameraMode>('overview');
  const [progress, setProgress] = useState(0);

  /* ── init map (once per route) ─────────────────────────────────────── */
  useEffect(() => {
    if (!containerRef.current) return;
    let cancelled = false;

    async function init() {
      /* 1 — load deps in parallel */
      const [turf, maplibre, { createBusLayer }] = await Promise.all([
        import('@turf/turf'),
        import('maplibre-gl'),
        import('@/lib/busLayer'),
      ]);

      if (cancelled) return;

      /* 2 — set MapLibre worker URL (CDN, avoids Vite ?worker&url) */
      try {
        maplibre.setWorkerUrl(
          'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl-worker.mjs',
        );
      } catch { /* already set */ }

      /* 3 — build route geometry */
      const coords = getCoords(route.routeNumber);
      if (coords.length < 2) { setErrored(true); return; }

      const lineStr = turf.lineString(coords);
      const totalKm = turf.length(lineStr);

      /* stop km along route (AIMS nearestPointOnLine algorithm) */
      let prev = 0;
      const stopKm = route.stops.map(name => {
        const ll = stopLL(name);
        if (!ll) return prev;
        const to = totalKm;
        const slice  = turf.lineSliceAlong(lineStr, prev, to);
        const nearest = turf.nearestPointOnLine(slice, turf.point(ll));
        const km = prev + (nearest.properties.location ?? 0);
        prev = Math.max(prev, km);
        return prev;
      });
      stopKm[stopKm.length - 1] = totalKm;

      /* display position: use STOP_POINTS directly (more accurate for dots) */
      const stopPos: [number,number][] = route.stops.map((name, i) =>
        stopLL(name) ?? (turf.along(lineStr, stopKm[i]).geometry.coordinates as [number,number])
      );

      const lngs = coords.map(c => c[0]);
      const lats  = coords.map(c => c[1]);
      const bounds: [[number,number],[number,number]] = [
        [Math.min(...lngs), Math.min(...lats)],
        [Math.max(...lngs), Math.max(...lats)],
      ];

      geoRef.current = { turf, lineStr, totalKm, stopKm, stopPos, coords, bounds };

      if (cancelled) return;

      /* 4 — create map */
      const map = new maplibre.Map({
        container: containerRef.current!,
        style: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
        bounds,
        fitBoundsOptions: { padding: FIT_PADDING },
        attributionControl: { compact: true },
        cooperativeGestures: true,
      });
      mapRef.current = map;

      map.addControl(new maplibre.NavigationControl(), 'top-right');

      /* detect user panning → free mode */
      map.on('dragstart', () => {
        userMoving.current = true;
        if (cameraRef.current === 'follow') {
          cameraRef.current = 'free';
          setCamera('free');
        }
      });
      map.on('dragend',   () => { userMoving.current = false; });

      /* 5 — wait for style to load, then add layers */
      map.on('load', () => {
        if (cancelled) return;

        const geo = geoRef.current!;

        /* route line source — lineMetrics required for line-gradient */
        map.addSource('route', {
          type: 'geojson',
          lineMetrics: true,
          data: {
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: geo.coords },
            properties: {},
          },
        });

        map.addLayer({
          id: 'route',
          type: 'line',
          source: 'route',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: {
            'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3.5, 15, 6],
            'line-gradient': [
              'step', ['line-progress'], PROGRESS_COLOR, 1e-6, BASE_COLOR,
            ] as never,
          },
        });

        /* stops source */
        map.addSource('stops', {
          type: 'geojson',
          data: {
            type: 'FeatureCollection',
            features: route.stops.map((name, i) => ({
              type: 'Feature' as const,
              id: i,
              properties: { name, no: String(i + 1) },
              geometry: { type: 'Point' as const, coordinates: geo.stopPos[i] },
            })),
          },
        });

        /* stop dots */
        map.addLayer({
          id: 'stop-dots',
          type: 'circle',
          source: 'stops',
          paint: {
            'circle-radius': [
              'match', ['feature-state', 'status'],
              'current', 13, 10,
            ] as never,
            'circle-color': [
              'match', ['feature-state', 'status'],
              'passed', '#1f3351', 'current', '#0d2346', '#ffffff',
            ] as never,
            'circle-stroke-color': [
              'match', ['feature-state', 'status'],
              'current', '#9fb3cf', '#1f3351',
            ] as never,
            'circle-stroke-width': [
              'match', ['feature-state', 'status'],
              'current', 3, 2,
            ] as never,
          },
        });

        /* stop number text */
        map.addLayer({
          id: 'stop-numbers',
          type: 'symbol',
          source: 'stops',
          layout: {
            'text-field': ['get', 'no'],
            'text-font': ['Open Sans Bold', 'Arial Unicode MS Bold'],
            'text-size': 10,
            'text-allow-overlap': true,
            'text-padding': 7,
          },
          paint: {
            'text-color': [
              'match', ['feature-state', 'status'],
              'passed', '#ffffff', 'current', '#ffffff', '#1f3351',
            ] as never,
          },
        });

        /* stop name labels */
        map.addLayer(
          {
            id: 'stop-names',
            type: 'symbol',
            source: 'stops',
            layout: {
              'text-field': ['get', 'name'],
              'text-font': ['Open Sans Regular', 'Arial Unicode MS Regular'],
              'text-size': ['interpolate', ['linear'], ['zoom'], 10, 11, 15, 13] as never,
              'text-variable-anchor': ['left', 'right', 'top', 'bottom'],
              'text-radial-offset': 1.3,
              'text-justify': 'auto',
              'text-max-width': 9,
              'text-padding': 4,
            },
            paint: {
              'text-color': LABEL_COLOR,
              'text-halo-color': HALO_COLOR,
              'text-halo-width': 1.6,
            },
          },
          'stop-numbers',
        );

        /* 3-D bus */
        const bus = createBusLayer('bus-3d', 1);
        busRef.current = bus;
        map.addLayer(bus.layer);

        /* initial bus position at route start */
        const initPos = geo.coords[0];
        const initBearing = geo.turf.bearing(
          geo.turf.point(geo.coords[0]),
          geo.turf.point(geo.coords[Math.min(1, geo.coords.length - 1)]),
        );
        bus.setPosition(initPos, initBearing, true);

        /* initial feature-states */
        route.stops.forEach((_, i) => {
          try { map.setFeatureState({ source: 'stops', id: i }, { status: 'upcoming' }); } catch {}
        });
        try { map.setFeatureState({ source: 'stops', id: 0 }, { status: 'current' }); } catch {}

        /* click stop dot to jump */
        map.on('click', 'stop-dots', e => {
          const idx = Number(e.features?.[0]?.id ?? -1);
          if (idx >= 0) handleJumpToStop(idx);
        });
        map.on('mouseenter', 'stop-dots', () => { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', 'stop-dots', () => { map.getCanvas().style.cursor = ''; });

        mapReady.current = true;
        setLoaded(true);         // ← spinner hides
      });

      map.on('error', e => {
        console.error('MapLibre error', e);
      });
    }

    init().catch(err => {
      console.error('Transport map init failed', err);
      if (!cancelled) setErrored(true);
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafRef.current);
      mapRef.current?.remove();
      mapRef.current  = null;
      busRef.current  = null;
      geoRef.current  = null;
      mapReady.current = false;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.routeNumber]);

  /* ── jump to stop ────────────────────────────────────────────────── */
  function handleJumpToStop(idx: number) {
    const geo = geoRef.current;
    const map = mapRef.current;
    if (!geo) return;
    const km = geo.stopKm[idx] ?? 0;
    const p  = km / geo.totalKm;
    progressRef.current = p;
    setProgress(p);
    if (cameraRef.current !== 'free' && map) {
      const pos = geo.stopPos[idx];
      map.easeTo({ center: pos, zoom: followZoom(speedRef.current), pitch: 45, duration: 600 });
    }
  }

  /* ── rAF animation loop ──────────────────────────────────────────── */
  useEffect(() => {
    if (!loaded) return;

    playingRef.current = playing;
    speedRef.current   = speed;
    cameraRef.current  = camera;

    if (!playing) {
      cancelAnimationFrame(rafRef.current);
      /* ease to bus when pausing in follow mode */
      const geo = geoRef.current;
      const map = mapRef.current;
      if (geo && map && camera === 'follow') {
        const km  = progressRef.current * geo.totalKm;
        const pos = geo.turf.along(geo.lineStr, km).geometry.coordinates as [number,number];
        const spd = speedRef.current;
        const vb  = geo.turf.bearing(
          geo.turf.point(geo.turf.along(geo.lineStr, Math.max(0, km - 0.08 * Math.sqrt(spd))).geometry.coordinates),
          geo.turf.point(geo.turf.along(geo.lineStr, Math.min(geo.totalKm, km + 0.35 * Math.sqrt(spd))).geometry.coordinates),
        );
        map.easeTo({ center: pos, zoom: followZoom(spd), pitch: 45, bearing: vb, duration: 600 });
      }
      return;
    }

    let last: number | null = null;

    const tick = (t: number) => {
      const dt   = last == null ? 0 : (t - last) / 1000;
      last = t;
      const next = Math.min(1, progressRef.current + (dt * speedRef.current) / TRIP_SECONDS);
      progressRef.current = next;
      setProgress(next);

      if (next >= 1) {
        setPlaying(false);
        playingRef.current = false;
        return;
      }

      const geo = geoRef.current;
      const map = mapRef.current;
      const bus = busRef.current;
      if (!geo || !map || !bus || !mapReady.current) {
        rafRef.current = requestAnimationFrame(tick);
        return;
      }

      const spd = speedRef.current;
      const km  = next * geo.totalKm;

      const lookBack  = Math.max(0.04, 0.02  * Math.sqrt(spd));
      const lookAhead = Math.max(0.05, 0.035 * Math.sqrt(spd));

      const pos     = geo.turf.along(geo.lineStr, km).geometry.coordinates as [number,number];
      const heading = geo.turf.bearing(
        geo.turf.point(geo.turf.along(geo.lineStr, Math.max(0, km - lookBack)).geometry.coordinates),
        geo.turf.point(geo.turf.along(geo.lineStr, Math.min(geo.totalKm, km + lookAhead)).geometry.coordinates),
      );

      bus.setPosition(pos, heading);
      bus.setSpeed(spd);

      /* line-gradient trail */
      try {
        map.setPaintProperty('route', 'line-gradient', [
          'step', ['line-progress'], PROGRESS_COLOR, Math.max(next, 1e-6), BASE_COLOR,
        ] as never);
      } catch {}

      /* stop feature-states */
      for (let i = 0; i < geo.stopKm.length; i++) {
        const d    = geo.stopKm[i];
        const next_d = geo.stopKm[i + 1] ?? geo.totalKm;
        const st   = km + 1e-6 >= next_d ? 'passed'
                   : km + 1e-6 >= d      ? 'current'
                   :                       'upcoming';
        try { map.setFeatureState({ source: 'stops', id: i }, { status: st }); } catch {}
      }

      /* camera follow (exact AIMS lerp) */
      if (cameraRef.current === 'follow' && !userMoving.current) {
        const vb = geo.turf.bearing(
          geo.turf.point(geo.turf.along(geo.lineStr, Math.max(0, km - 0.08 * Math.sqrt(spd))).geometry.coordinates),
          geo.turf.point(geo.turf.along(geo.lineStr, Math.min(geo.totalKm, km + 0.35 * Math.sqrt(spd))).geometry.coordinates),
        );

        const curC = map.getCenter();
        const ref  = lastBusPos.current ?? pos;
        lastBusPos.current = pos;
        const k = 1 - CAMERA_EASE;

        camZoom.current    = lerp(camZoom.current,    followZoom(spd), CAMERA_EASE);
        camPitch.current   = lerp(camPitch.current,   45,              CAMERA_EASE);
        camBearing.current = lerpBearing(camBearing.current, vb, ROTATE_EASE);

        map.jumpTo({
          center:  [pos[0] + (curC.lng - ref[0]) * k, pos[1] + (curC.lat - ref[1]) * k],
          zoom:    camZoom.current,
          pitch:   camPitch.current,
          bearing: camBearing.current,
        });
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, speed, camera, loaded]);

  /* ── handlers ──────────────────────────────────────────────────────── */
  const togglePlay = () => {
    if (progress >= 1) {
      progressRef.current = 0;
      setProgress(0);
    }
    /* switch overview → follow when first pressing play */
    if (!playing && cameraRef.current === 'overview') {
      cameraRef.current = 'follow';
      setCamera('follow');
      /* seed camera state so lerp starts from current map position */
      const map = mapRef.current;
      if (map) {
        camCenter.current  = map.getCenter().toArray() as [number,number];
        camZoom.current    = map.getZoom();
        camPitch.current   = map.getPitch();
        camBearing.current = map.getBearing();
        lastBusPos.current = null;
      }
    }
    setPlaying(p => !p);
  };

  const handleRestart = () => {
    progressRef.current = 0;
    setProgress(0);
    if (cameraRef.current === 'overview') {
      cameraRef.current = 'follow';
      setCamera('follow');
    }
    setPlaying(true);
  };

  const handleScrub = (e: React.ChangeEvent<HTMLInputElement>) => {
    const frac = Number(e.target.value) / 1000;
    progressRef.current = frac;
    setProgress(frac);
  };

  const cycleSpeed = () => {
    const next = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
    speedRef.current = next;
    setSpeed(next);
    busRef.current?.setSpeed(next);
  };

  const switchCamera = (mode: CameraMode) => {
    cameraRef.current = mode;
    setCamera(mode);
    const map = mapRef.current;
    const geo = geoRef.current;
    if (!map || !mapReady.current) return;
    if (mode === 'overview' && geo) {
      map.fitBounds(geo.bounds, { padding: FIT_PADDING, pitch: 0, bearing: 0, duration: 800 });
      camPitch.current   = 0;
      camBearing.current = 0;
    } else if (mode === 'follow') {
      camCenter.current  = map.getCenter().toArray() as [number,number];
      camZoom.current    = map.getZoom();
      camPitch.current   = map.getPitch();
      camBearing.current = map.getBearing();
      lastBusPos.current = null;
    }
  };

  /* ── derived display state ─────────────────────────────────────────── */
  const geo = geoRef.current;
  const km  = progress * (geo?.totalKm ?? 1);

  const currentStopIdx = geo
    ? geo.stopKm.reduce((cur, d, i) => (km + 1e-6 >= d ? i : cur), 0)
    : 0;

  const isAtFirst = currentStopIdx === 0 && progress < 0.01;
  const isAtLast  = progress >= 1;
  const stopLabel = isAtLast ? 'Arrived' : isAtFirst ? 'Starts at' : 'Passed';
  const stopName  = route.stops[currentStopIdx] ?? route.stops[0];

  const getStatus = (i: number): 'passed' | 'current' | 'upcoming' => {
    if (!geo) return i === 0 ? 'current' : 'upcoming';
    const d    = geo.stopKm[i];
    const next_d = geo.stopKm[i + 1] ?? geo.totalKm;
    return km + 1e-6 >= next_d ? 'passed'
         : km + 1e-6 >= d      ? 'current'
         :                       'upcoming';
  };

  /* ══════════════════════════════ JSX ═══════════════════════════════ */
  return (
    <>
      {/* Map container */}
      <div className="relative mt-5 h-[420px] overflow-hidden rounded-2xl sm:h-[520px]">
        <div ref={containerRef} className="absolute inset-0" />

        {/* Spinner while loading */}
        {!loaded && !errored && (
          <div className="absolute inset-0 flex items-center justify-center bg-[#f8fafc]">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-[#1f3351] border-t-transparent" />
          </div>
        )}

        {/* Error state */}
        {errored && (
          <div className="absolute inset-0 flex items-center justify-center bg-[#f8fafc] text-sm text-[#64748b]">
            Map unavailable — route geometry not found.
          </div>
        )}

        {/* Current-stop overlay */}
        {loaded && (
          <div className="pointer-events-none absolute left-3 top-16 z-10">
            <div className="rounded-xl bg-white/90 px-3 py-1.5 shadow-sm backdrop-blur-sm">
              <p className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">{stopLabel}</p>
              <p className="text-sm font-semibold text-[#162740]">{stopName}</p>
            </div>
          </div>
        )}

        {/* Camera mode pill — top-left */}
        {loaded && (
          <div className="pointer-events-auto absolute left-3 top-3 z-10 flex overflow-hidden rounded-xl border border-[#e5e7eb] bg-white shadow-sm">
            {([
              ['follow',   'Follow',   Locate],
              ['free',     'Free',     Compass],
              ['overview', 'Overview', MapIcon],
            ] as const).map(([mode, label, Icon], mi) => (
              <button
                key={mode}
                type="button"
                onClick={() => switchCamera(mode)}
                className={`flex items-center gap-1.5 px-3 py-2 text-xs font-semibold transition ${
                  mi > 0 ? 'border-l border-[#e5e7eb]' : ''
                } ${camera === mode ? 'bg-[#1f3351] text-white' : 'text-[#64748b] hover:bg-[#f1f5f9]'}`}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden />
                {label}
              </button>
            ))}
          </div>
        )}

        {/* Playback controls — bottom */}
        {loaded && (
          <div className="pointer-events-auto absolute bottom-3 left-3 right-3 z-10">
            <div className="flex items-center gap-2 rounded-2xl border border-[#e5e7eb] bg-white/90 px-3 py-2 shadow-sm backdrop-blur-sm">
              <button
                type="button"
                onClick={handleRestart}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[#64748b] transition hover:bg-[#f1f5f9] hover:text-[#1f3351]"
                title="Restart"
              >
                <RotateCcw className="h-4 w-4" />
              </button>

              <button
                type="button"
                onClick={togglePlay}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#1f3351] text-white shadow transition hover:bg-[#0d2346]"
                title={playing ? 'Pause' : 'Play'}
              >
                {playing
                  ? <Pause className="h-4 w-4" />
                  : <Play  className="h-4 w-4 translate-x-px" />}
              </button>

              <input
                type="range"
                min={0}
                max={1000}
                value={Math.round(progress * 1000)}
                onChange={handleScrub}
                className="h-1.5 flex-1 cursor-pointer accent-[#1f3351]"
                aria-label="Route progress"
              />

              <button
                type="button"
                onClick={cycleSpeed}
                className="flex h-8 shrink-0 items-center justify-center rounded-full border border-[#e5e7eb] px-3 text-xs font-bold tabular-nums text-[#1f3351] transition hover:border-[#1f3351]"
                title="Change speed"
              >
                {speed}×
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Stop list */}
      <ol className="mt-4 grid grid-cols-1 gap-1 sm:grid-cols-2 xl:grid-cols-3">
        {route.stops.map((name, i) => {
          const st = getStatus(i);
          return (
            <li key={`${name}-${i}`}>
              <button
                type="button"
                onClick={() => handleJumpToStop(i)}
                className="group flex w-full items-center gap-2.5 rounded-xl border border-transparent px-3 py-2 text-left text-sm transition hover:border-[#e5e7eb] hover:bg-slate-50"
              >
                <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10px] font-bold transition ${
                  st === 'current'  ? 'bg-[#0d2346] text-white'
                  : st === 'passed' ? 'bg-[#1f3351] text-white'
                  :                   'bg-[#e5e7eb] text-[#64748b]'
                }`}>
                  {i + 1}
                </span>
                <span className={`min-w-0 flex-1 truncate font-medium transition ${
                  st === 'current'  ? 'text-[#0d2346]'
                  : st === 'passed' ? 'text-[#1f3351]'
                  :                   'text-[#64748b]'
                }`}>
                  {name}
                </span>
                {st === 'current' && (
                  <span className="ml-auto shrink-0 text-[10px] font-bold uppercase tracking-wider text-[#0d2346]">
                    Now
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ol>
    </>
  );
}
