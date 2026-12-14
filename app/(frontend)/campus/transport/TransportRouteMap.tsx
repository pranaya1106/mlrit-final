'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { BusRoute } from '@/lib/transport-routes';
import { ROUTE_PATHS, STOP_POINTS, CAMPUS } from '@/lib/transport-geo';
import { Locate, Compass, Map as MapIcon, Play, Pause, RotateCcw } from 'lucide-react';

/* ── reduced-motion ── */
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

/* ── constants (verbatim from AIMS BusRouteTracker) ── */
const TRIP_SECONDS = 90;
const SPEEDS = [1, 2, 5, 10] as const;
type Speed = (typeof SPEEDS)[number];
const CAMERA_EASE = 0.08;
const ROTATE_EASE = 0.03;
const FOLLOW_ZOOM = 14.2;
const FIT_PADDING = 50;
const followZoom = (speed: number) => FOLLOW_ZOOM - Math.log2(speed) * 0.75;
type CameraMode = 'follow' | 'free' | 'overview';

/* ── AIMS color palette (light theme) ── */
const C = {
  base:        'rgba(31,51,81,0.3)',
  progress:    '#1f3351',
  label:       '#162740',
  halo:        '#ffffff',
  badgeFill:   ['#ffffff', '#1f3351', '#0d2346'],   // upcoming, passed, current
  badgeStroke: ['#1f3351', '#1f3351', '#9fb3cf'],
  badgeText:   ['#1f3351', '#ffffff', '#ffffff'],
};

/* ── byStatus expression helper ── */
function byStatus([upcoming, passed, current]: string[]) {
  return ['match', ['feature-state', 'status'], 'passed', passed, 'current', current, upcoming];
}

/* ── geometry: convert MLRIT [lat,lng] → turf [lng,lat] ── */
function toLngLat(c: [number, number]): [number, number] {
  return [c[1], c[0]];
}

function getRouteCoords(routeNumber: number): [number, number][] {
  const path = ROUTE_PATHS[routeNumber];
  if (!path || path.length < 2) return [];
  return path.map(toLngLat);
}

function stopLngLat(name: string): [number, number] | null {
  const pt = STOP_POINTS[name] ?? (name === 'MLRIT' ? CAMPUS : null);
  if (!pt) return null;
  return [pt[1], pt[0]];
}

/* ── trailGradient expression ── */
function trailGradient(p: number) {
  return [
    'step',
    ['line-progress'],
    C.progress,
    Math.max(p, 1e-6),
    C.base,
  ];
}

/* ── lerp helpers ── */
function lerp(a: number, b: number, t: number) { return a + (b - a) * t; }
function lerpLng(a: [number,number], b: [number,number], t: number): [number,number] {
  return [lerp(a[0],b[0],t), lerp(a[1],b[1],t)];
}
function lerpBearing(a: number, b: number, t: number) {
  const diff = ((b - a) % 360 + 540) % 360 - 180;
  return a + diff * t;
}

/* ══════════════════════════════════════════════ COMPONENT ═══════════ */

export default function TransportRouteMap({ route }: { route: BusRoute }) {
  const mapRef      = useRef<HTMLDivElement>(null);
  const mapInst     = useRef<import('maplibre-gl').Map | null>(null);
  const busHandle   = useRef<import('@/lib/busLayer').BusLayerHandle | null>(null);
  const rafRef      = useRef<number>(0);
  const mapReady    = useRef(false);
  const userMoving  = useRef(false);

  // Playback
  const speedRef    = useRef<Speed>(1);
  const progressRef = useRef(0);
  const playingRef  = useRef(false);

  // Camera lerp state
  const camCenter  = useRef<[number,number]>([78.44, 17.59]);
  const camZoom    = useRef(10);
  const camPitch   = useRef(0);
  const camBearing = useRef(0);
  const lastBusPos = useRef<[number,number] | null>(null);

  const [playing,    setPlaying]    = useState(false);
  const [speed,      setSpeed]      = useState<Speed>(1);
  const [camera,     setCamera]     = useState<CameraMode>('overview');
  const [progress,   setProgress]   = useState(0);
  const [loaded,     setLoaded]     = useState(false);

  /* ── geometry computed once per route ── */
  const { line, totalKm, stopKm, stopPos, bounds } = useMemo(() => {
    // Lazy-load turf synchronously (CJS compatible)
    // We do real computation here; turf is imported in the useEffect where needed
    const coords = getRouteCoords(route.routeNumber);
    if (coords.length < 2) {
      return { line: null, totalKm: 0, stopKm: [] as number[], stopPos: [] as [number,number][], bounds: null };
    }

    // Build bounds
    const lngs = coords.map(c => c[0]);
    const lats  = coords.map(c => c[1]);
    const bounds: [[number,number],[number,number]] = [
      [Math.min(...lngs), Math.min(...lats)],
      [Math.max(...lngs), Math.max(...lats)],
    ];

    // We store coords for sync use; turf runs async in useEffect for stop placement
    return { line: coords, totalKm: 0, stopKm: [] as number[], stopPos: [] as [number,number][], bounds };
  }, [route.routeNumber]);

  /* ── turf geometry (async, computed once) ── */
  const turfGeo = useRef<{
    lineStr: object; // turf Feature<LineString>
    totalKm: number;
    stopKm: number[];
    stopPos: [number,number][];
    bounds: [[number,number],[number,number]];
    coords: [number,number][];
  } | null>(null);

  /* ── init map ── */
  useEffect(() => {
    if (!mapRef.current) return;
    let destroyed = false;

    (async () => {
      const turf = await import('@turf/turf');
      const maplibre = await import('maplibre-gl');

      try {
        maplibre.setWorkerUrl('https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl-worker.mjs');
      } catch {}

      const rawCoords = getRouteCoords(route.routeNumber);
      if (rawCoords.length < 2 || destroyed) return;

      const lineStr = turf.lineString(rawCoords);
      const totalKm = turf.length(lineStr);

      /* ── stop km placement (exact AIMS algorithm) ── */
      const at = (stopName: string, from = 0, to = totalKm): number => {
        if (to - from < 0.01) return from;
        const ll = stopLngLat(stopName);
        if (!ll) return from;
        const slice = turf.lineSliceAlong(lineStr, from, to);
        const nearest = turf.nearestPointOnLine(slice, turf.point(ll));
        return from + (nearest.properties.location ?? 0);
      };

      let prev = 0;
      const rawStopKm = route.stops.map(s => {
        const km = at(s, prev);
        prev = Math.max(prev, km);
        return km;
      });
      // last stop is always campus terminus
      rawStopKm[rawStopKm.length - 1] = totalKm;

      const stopKm = rawStopKm;
      const stopPos = stopKm.map(d => turf.along(lineStr, d).geometry.coordinates as [number,number]);

      // actual stop dot positions from STOP_POINTS (more accurate for display)
      const displayPos = route.stops.map((name, i) => {
        const ll = stopLngLat(name);
        return ll ?? stopPos[i];
      });

      const lngs = rawCoords.map(c => c[0]);
      const lats  = rawCoords.map(c => c[1]);
      const bbox: [[number,number],[number,number]] = [
        [Math.min(...lngs), Math.min(...lats)],
        [Math.max(...lngs), Math.max(...lats)],
      ];

      turfGeo.current = { lineStr, totalKm, stopKm, stopPos: displayPos, bounds: bbox, coords: rawCoords };

      if (destroyed) return;

      /* ── map init ── */
      const map = new maplibre.Map({
        container: mapRef.current!,
        style: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
        bounds: bbox,
        fitBoundsOptions: { padding: FIT_PADDING },
        attributionControl: { compact: true },
        cooperativeGestures: true,
      });

      mapInst.current = map;
      map.addControl(new maplibre.NavigationControl(), 'top-right');

      map.on('dragstart', () => {
        userMoving.current = true;
        if (playingRef.current) {
          // switching to free while playing
        }
      });
      map.on('dragend', () => { userMoving.current = false; });
      map.on('drag', () => {
        userMoving.current = true;
        setCamera(c => { if (c === 'follow') { return 'free'; } return c; });
      });

      map.on('load', async () => {
        if (destroyed) return;

        const geo = turfGeo.current!;
        const initPos = turf.along(geo.lineStr, 0).geometry.coordinates as [number,number];

        /* ── route line source (lineMetrics: true for line-gradient) ── */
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
            'line-gradient': trailGradient(0) as any,
          },
        });

        /* ── stops source ── */
        const stopFeatures = route.stops.map((name, i) => ({
          type: 'Feature' as const,
          id: i,
          properties: { name, no: String(i + 1) },
          geometry: { type: 'Point' as const, coordinates: geo.stopPos[i] },
        }));

        map.addSource('stops', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: stopFeatures },
        });

        /* ── stop-dots layer ── */
        map.addLayer({
          id: 'stop-dots',
          type: 'circle',
          source: 'stops',
          paint: {
            'circle-radius': byStatus(['10', '10', '13']) as any,
            'circle-color': byStatus(C.badgeFill) as any,
            'circle-stroke-color': byStatus(C.badgeStroke) as any,
            'circle-stroke-width': byStatus(['2', '2', '3']) as any,
          },
        });

        /* ── stop number labels ── */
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
            'text-color': byStatus(C.badgeText) as any,
          },
        });

        /* ── stop name labels ── */
        map.addLayer(
          {
            id: 'stop-names',
            type: 'symbol',
            source: 'stops',
            layout: {
              'text-field': ['get', 'name'],
              'text-font': ['Open Sans Regular', 'Arial Unicode MS Regular'],
              'text-size': ['interpolate', ['linear'], ['zoom'], 10, 11, 15, 13],
              'text-variable-anchor': ['left', 'right', 'top', 'bottom'],
              'text-radial-offset': 1.3,
              'text-justify': 'auto',
              'text-max-width': 9,
              'text-padding': 4,
            },
            paint: {
              'text-color': C.label,
              'text-halo-color': C.halo,
              'text-halo-width': 1.6,
            },
          },
          'stop-numbers',
        );

        /* ── 3D bus layer ── */
        const { createBusLayer } = await import('@/lib/busLayer');
        const bus = createBusLayer('bus-3d', 1);
        busHandle.current = bus;
        map.addLayer(bus.layer);

        // position bus at start
        const initHeading = (() => {
          if (geo.coords.length < 2) return 0;
          const a = geo.coords[0];
          const b = geo.coords[Math.min(1, geo.coords.length - 1)];
          return turf.bearing(turf.point(a), turf.point(b));
        })();
        bus.setPosition(initPos, initHeading, true);

        // init feature-states
        route.stops.forEach((_, i) => {
          map.setFeatureState({ source: 'stops', id: i }, { status: 'upcoming' });
        });
        // first stop is current
        map.setFeatureState({ source: 'stops', id: 0 }, { status: 'current' });

        // click on stop dot
        map.on('click', 'stop-dots', e => {
          const feat = e.features?.[0];
          if (!feat) return;
          const idx = Number(feat.id);
          jumpToStop(idx);
        });
        map.on('mouseenter', 'stop-dots', () => { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', 'stop-dots', () => { map.getCanvas().style.cursor = ''; });

        mapReady.current = true;
        setLoaded(true);
      });
    })();

    return () => {
      destroyed = true;
      cancelAnimationFrame(rafRef.current);
      mapInst.current?.remove();
      mapInst.current = null;
      busHandle.current = null;
      turfGeo.current = null;
      mapReady.current = false;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.routeNumber]);

  /* ── jump to stop ── */
  function jumpToStop(idx: number) {
    const geo = turfGeo.current;
    const map = mapInst.current;
    if (!geo || !map) return;
    const km = geo.stopKm[idx] ?? 0;
    const p = km / geo.totalKm;
    progressRef.current = p;
    setProgress(p);
    if (camera !== 'free') {
      const pos = geo.stopPos[idx] ?? [78.44, 17.59] as [number,number];
      map.easeTo({ center: pos, zoom: followZoom(speedRef.current), pitch: 45, duration: 600 });
    }
  }

  /* ── rAF playback + camera follow (exact AIMS lerp) ── */
  useEffect(() => {
    if (!loaded) return;

    playingRef.current = playing;
    speedRef.current = speed;

    if (!playing) {
      cancelAnimationFrame(rafRef.current);
      // ease to bus on pause
      const geo = turfGeo.current;
      const map = mapInst.current;
      if (geo && map && camera === 'follow') {
        const p = progressRef.current;
        import('@turf/turf').then(turf => {
          const km = p * geo.totalKm;
          const pos = turf.along(geo.lineStr, km).geometry.coordinates as [number,number];
          const vb = turf.bearing(
            turf.point(turf.along(geo.lineStr, Math.max(0, km - 0.08 * Math.sqrt(speed))).geometry.coordinates),
            turf.point(turf.along(geo.lineStr, Math.min(geo.totalKm, km + 0.35 * Math.sqrt(speed))).geometry.coordinates),
          );
          map.easeTo({ center: pos, zoom: followZoom(speed), pitch: 45, bearing: vb, duration: 600 });
        });
      }
      return;
    }

    let last: number | null = null;

    const tick = async (t: number) => {
      const dt = last == null ? 0 : (t - last) / 1000;
      last = t;
      const next = Math.min(1, progressRef.current + (dt * speedRef.current) / TRIP_SECONDS);
      progressRef.current = next;
      setProgress(next);
      if (next >= 1) {
        setPlaying(false);
        playingRef.current = false;
        return;
      }

      const geo = turfGeo.current;
      const map = mapInst.current;
      const bus = busHandle.current;
      if (!geo || !map || !bus || !mapReady.current) {
        rafRef.current = requestAnimationFrame(tick);
        return;
      }

      const turf = await import('@turf/turf');
      const km = next * geo.totalKm;
      const spd = speedRef.current;

      const lookBack  = Math.max(0.04, 0.02  * Math.sqrt(spd));
      const lookAhead = Math.max(0.05, 0.035 * Math.sqrt(spd));

      const pos = turf.along(geo.lineStr, km).geometry.coordinates as [number,number];
      const heading = turf.bearing(
        turf.point(turf.along(geo.lineStr, Math.max(0, km - lookBack)).geometry.coordinates),
        turf.point(turf.along(geo.lineStr, Math.min(geo.totalKm, km + lookAhead)).geometry.coordinates),
      );

      bus.setPosition(pos, heading);
      bus.setSpeed(spd);

      /* line-gradient trail */
      try {
        map.setPaintProperty('route', 'line-gradient', trailGradient(next) as any);
      } catch {}

      /* stop feature-states */
      const n = geo.stopKm.length;
      for (let i = 0; i < n; i++) {
        const stopD = geo.stopKm[i];
        const nextD = geo.stopKm[i + 1] ?? geo.totalKm;
        const status = km + 1e-6 >= nextD ? 'passed' : km + 1e-6 >= stopD ? 'current' : 'upcoming';
        try { map.setFeatureState({ source: 'stops', id: i }, { status }); } catch {}
      }

      /* camera follow (exact AIMS lerp) */
      if (camera === 'follow' && !userMoving.current) {
        const vb = turf.bearing(
          turf.point(turf.along(geo.lineStr, Math.max(0, km - 0.08 * Math.sqrt(spd))).geometry.coordinates),
          turf.point(turf.along(geo.lineStr, Math.min(geo.totalKm, km + 0.35 * Math.sqrt(spd))).geometry.coordinates),
        );
        const zTarget = followZoom(spd);
        const curCenter = map.getCenter();
        const ref = lastBusPos.current ?? pos;
        lastBusPos.current = pos;
        const k = 1 - CAMERA_EASE;

        camCenter.current = lerpLng(camCenter.current, pos, CAMERA_EASE);
        camZoom.current    = lerp(camZoom.current, zTarget, CAMERA_EASE);
        camPitch.current   = lerp(camPitch.current, 45, CAMERA_EASE);
        camBearing.current = lerpBearing(camBearing.current, vb, ROTATE_EASE);

        map.jumpTo({
          center: [
            pos[0] + (curCenter.lng - ref[0]) * k,
            pos[1] + (curCenter.lat - ref[1]) * k,
          ],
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

  /* ── handlers ── */
  const togglePlay = () => {
    if (!playing && camera === 'overview') {
      // Switch to follow when starting from overview (exact AIMS behaviour)
      setCamera('follow');
      const map = mapInst.current;
      if (map) {
        const geo = turfGeo.current;
        if (geo) {
          import('@turf/turf').then(turf => {
            const p = progressRef.current;
            const km = p * geo.totalKm;
            const pos = turf.along(geo.lineStr, km).geometry.coordinates as [number,number];
            camCenter.current = pos as [number,number];
            camZoom.current = followZoom(speedRef.current);
            camPitch.current = 0;
            camBearing.current = map.getBearing();
          });
        }
      }
    }
    if (progress >= 1) {
      progressRef.current = 0;
      setProgress(0);
    }
    setPlaying(p => !p);
  };

  const handleRestart = () => {
    progressRef.current = 0;
    setProgress(0);
    setPlaying(true);
    if (camera === 'overview') setCamera('follow');
  };

  const handleScrub = (e: React.ChangeEvent<HTMLInputElement>) => {
    const frac = Number(e.target.value) / 1000;
    progressRef.current = frac;
    setProgress(frac);
  };

  const cycleSpeed = () => {
    const idx = SPEEDS.indexOf(speed);
    const next = SPEEDS[(idx + 1) % SPEEDS.length];
    speedRef.current = next;
    setSpeed(next);
    busHandle.current?.setSpeed(next);
  };

  const switchCamera = (mode: CameraMode) => {
    setCamera(mode);
    const map = mapInst.current;
    if (!map || !mapReady.current) return;
    if (mode === 'overview') {
      const geo = turfGeo.current;
      if (geo) {
        map.fitBounds(geo.bounds, { padding: FIT_PADDING, pitch: 0, bearing: 0, duration: 800 });
      }
      camPitch.current = 0;
      camBearing.current = 0;
    } else if (mode === 'follow') {
      camCenter.current  = map.getCenter().toArray() as [number,number];
      camZoom.current    = map.getZoom();
      camPitch.current   = map.getPitch();
      camBearing.current = map.getBearing();
      lastBusPos.current = null;
    }
  };

  /* ── current stop label ── */
  const currentStopIdx = useMemo(() => {
    const geo = turfGeo.current;
    if (!geo || geo.stopKm.length === 0) return 0;
    const km = progress * geo.totalKm;
    return geo.stopKm.reduce((cur, d, i) => (km + 1e-6 >= d ? i : cur), 0);
  }, [progress]);

  const currentStopName = route.stops[currentStopIdx] ?? route.stops[0];
  const isAtFirst  = currentStopIdx === 0;
  const isAtLast   = progress >= 1 || currentStopIdx === route.stops.length - 1;
  const stopLabel  = isAtLast ? 'Arrived' : isAtFirst ? 'Starts at' : 'Passed';

  /* ── stop list status ── */
  const getStatus = (i: number): 'passed' | 'current' | 'upcoming' => {
    const geo = turfGeo.current;
    if (!geo || geo.stopKm.length === 0) return i === 0 ? 'current' : 'upcoming';
    const km = progress * geo.totalKm;
    const d    = geo.stopKm[i];
    const next = geo.stopKm[i + 1] ?? geo.totalKm;
    return km + 1e-6 >= next ? 'passed' : km + 1e-6 >= d ? 'current' : 'upcoming';
  };

  /* ══════════════════════════════ JSX ═══════════════════════════════ */
  return (
    <>
      {/* Map — h-[420px] sm:h-[520px] matches AIMS exactly */}
      <div className="relative mt-5 h-[420px] overflow-hidden rounded-2xl sm:h-[520px]">
        <div ref={mapRef} className="absolute inset-0" />

        {!loaded && (
          <div className="absolute inset-0 flex items-center justify-center bg-[#f8fafc]">
            <div className="h-8 w-8 animate-spin rounded-full border-2 border-[#1f3351] border-t-transparent" />
          </div>
        )}

        {/* Current-stop overlay — top-left below camera pill */}
        {loaded && (
          <div className="pointer-events-none absolute left-3 top-16 z-10">
            <div className="rounded-xl bg-white/90 px-3 py-1.5 shadow-sm backdrop-blur-sm">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[#64748b]">
                {stopLabel}
              </span>
              <p className="text-sm font-semibold text-[#162740]">{currentStopName}</p>
            </div>
          </div>
        )}

        {/* Camera mode pill — top-left */}
        {loaded && (
          <div className="pointer-events-auto absolute left-3 top-3 z-10 flex overflow-hidden rounded-xl border border-[#e5e7eb] bg-white shadow-sm">
            {(['follow', 'free', 'overview'] as CameraMode[]).map((mode, mi) => {
              const Icon = mode === 'follow' ? Locate : mode === 'free' ? Compass : MapIcon;
              const label = mode === 'follow' ? 'Follow' : mode === 'free' ? 'Free' : 'Overview';
              return (
                <button
                  key={mode}
                  type="button"
                  onClick={() => switchCamera(mode)}
                  className={`flex items-center gap-1.5 px-3 py-2 text-xs font-semibold transition ${
                    mi > 0 ? 'border-l border-[#e5e7eb]' : ''
                  } ${camera === mode ? 'bg-[#1f3351] text-white' : 'text-[#64748b] hover:bg-[#f1f5f9]'}`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </button>
              );
            })}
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
                  : <Play  className="h-4 w-4 translate-x-px" />
                }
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

              {/* Speed pills (cycle on click) */}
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

      {/* Stop list — matches AIMS: grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 */}
      <ol className="mt-4 grid grid-cols-1 gap-1 sm:grid-cols-2 xl:grid-cols-3">
        {route.stops.map((name, i) => {
          const st = getStatus(i);
          return (
            <li key={`${name}-${i}`}>
              <button
                type="button"
                onClick={() => jumpToStop(i)}
                className="group flex w-full items-center gap-2.5 rounded-xl border border-transparent px-3 py-2 text-left text-sm transition hover:border-[#e5e7eb] hover:bg-slate-50"
              >
                <span
                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10px] font-bold transition ${
                    st === 'current'  ? 'bg-[#0d2346] text-white'
                    : st === 'passed' ? 'bg-[#1f3351] text-white'
                    :                   'bg-[#e5e7eb] text-[#64748b]'
                  }`}
                >
                  {i + 1}
                </span>
                <span
                  className={`min-w-0 flex-1 truncate font-medium transition ${
                    st === 'current'  ? 'text-[#0d2346]'
                    : st === 'passed' ? 'text-[#1f3351]'
                    :                   'text-[#64748b]'
                  }`}
                >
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
