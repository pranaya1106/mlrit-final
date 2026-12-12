'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import type { BusRoute } from '@/lib/transport-routes';
import { ROUTE_PATHS, stopPoint, CAMPUS } from '@/lib/transport-geo';
import { Locate, Compass, MapIcon, Play, Pause, RotateCcw, ChevronLeft, ChevronRight } from 'lucide-react';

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

/* ── constants (from AIMS BusRouteTracker verbatim) ── */
const TRIP_SECONDS = 90;
const SPEEDS = [1, 2, 5, 10] as const;
type Speed = (typeof SPEEDS)[number];
const CAMERA_EASE = 0.08;
const ROTATE_EASE = 0.03;
const FOLLOW_ZOOM = 14.2;
const followZoom = (speed: Speed) => FOLLOW_ZOOM - Math.log2(speed) * 0.75;
type CameraMode = 'follow' | 'free' | 'overview';

const colors = {
  base: '#94a3b8',
  progress: '#1f3351',
  stop: {
    upcoming: '#94a3b8',
    current: '#e85d04',
    passed: '#1f3351',
  },
};

/* ── geometry helpers ── */
// ROUTE_PATHS is [lat,lng]; MapLibre needs [lng,lat]
function toLngLat(c: [number, number]): [number, number] {
  return [c[1], c[0]];
}

function getRouteCoords(routeNumber: number): [number, number][] {
  const path = ROUTE_PATHS[routeNumber];
  if (!path || path.length < 2) {
    // Fallback: straight line through stops from STOP_POINTS
    return [];
  }
  return path.map(toLngLat);
}

function coordsLength(coords: [number, number][]): number {
  let len = 0;
  for (let i = 1; i < coords.length; i++) {
    const dx = (coords[i][0] - coords[i - 1][0]) * Math.cos((coords[i][1] * Math.PI) / 180) * 111320;
    const dy = (coords[i][1] - coords[i - 1][1]) * 111320;
    len += Math.sqrt(dx * dx + dy * dy);
  }
  return len;
}

function positionAlong(coords: [number, number][], frac: number): [number, number] {
  if (frac <= 0) return coords[0];
  if (frac >= 1) return coords[coords.length - 1];
  const total = coordsLength(coords);
  const target = total * frac;
  let accum = 0;
  for (let i = 1; i < coords.length; i++) {
    const dx = (coords[i][0] - coords[i - 1][0]) * Math.cos((coords[i][1] * Math.PI) / 180) * 111320;
    const dy = (coords[i][1] - coords[i - 1][1]) * 111320;
    const seg = Math.sqrt(dx * dx + dy * dy);
    if (accum + seg >= target) {
      const t = (target - accum) / seg;
      return [
        coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * t,
        coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * t,
      ];
    }
    accum += seg;
  }
  return coords[coords.length - 1];
}

function bearingBetween(a: [number, number], b: [number, number]): number {
  const dLng = b[0] - a[0];
  const dLat = b[1] - a[1];
  return (Math.atan2(dLng, dLat) * 180) / Math.PI;
}

function headingOver(coords: [number, number][], frac: number, lookBack: number, lookAhead: number): number {
  const a = positionAlong(coords, Math.max(0, frac - lookBack));
  const b = positionAlong(coords, Math.min(1, frac + lookAhead));
  return bearingBetween(a, b);
}

// Map stop names → fraction along route
function stopFracs(route: BusRoute, coords: [number, number][]): number[] {
  const total = coordsLength(coords);
  return route.stops.map((name) => {
    const pt = stopPoint(name) ?? (name === 'MLRIT' ? CAMPUS : null);
    if (!pt) return -1;
    const ll: [number, number] = [pt[1], pt[0]];
    // Find closest point along the route
    let best = 0;
    let bestDist = Infinity;
    let accum = 0;
    for (let i = 1; i < coords.length; i++) {
      const dx = (coords[i][0] - coords[i - 1][0]) * Math.cos((coords[i][1] * Math.PI) / 180) * 111320;
      const dy = (coords[i][1] - coords[i - 1][1]) * 111320;
      const seg = Math.sqrt(dx * dx + dy * dy);
      // Project ll onto segment
      const ux = (ll[0] - coords[i - 1][0]) * Math.cos((coords[i][1] * Math.PI) / 180) * 111320;
      const uy = (ll[1] - coords[i - 1][1]) * 111320;
      const dot = (ux * dx + uy * dy) / (seg * seg || 1);
      const t = Math.max(0, Math.min(1, dot));
      const px = ux - dx * t;
      const py = uy - dy * t;
      const dist = Math.sqrt(px * px + py * py);
      if (dist < bestDist) {
        bestDist = dist;
        best = (accum + seg * t) / total;
      }
      accum += seg;
    }
    return best;
  });
}

function lerp(a: number, b: number, t: number) { return a + (b - a) * t; }
function lerpLngLat(
  a: [number, number], b: [number, number], t: number
): [number, number] {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];
}
function shortestBearingLerp(a: number, b: number, t: number): number {
  let diff = ((b - a) % 360 + 540) % 360 - 180;
  return a + diff * t;
}

/* ── component ── */
export default function TransportRouteMap({ route }: { route: BusRoute }) {
  const mapRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<import('maplibre-gl').Map | null>(null);
  const busLayerRef = useRef<import('@/lib/busLayer').BusLayerHandle | null>(null);
  const rafRef = useRef<number>(0);
  const startTimeRef = useRef<number | null>(null);
  const pausedAtRef = useRef<number>(0);
  const speedRef = useRef<Speed>(1);
  const cameraModeRef = useRef<CameraMode>('follow');

  // Camera lerp state
  const camCenterRef = useRef<[number, number]>([78.44, 17.59]);
  const camZoomRef = useRef<number>(FOLLOW_ZOOM);
  const camPitchRef = useRef<number>(0);
  const camBearingRef = useRef<number>(0);
  const mapReadyRef = useRef(false);

  const [playing, setPlaying] = useState(true);
  const [speed, setSpeedState] = useState<Speed>(1);
  const [cameraMode, setCameraMode] = useState<CameraMode>('follow');
  const [progress, setProgress] = useState(0);
  const [loaded, setLoaded] = useState(false);

  const coords = useRef<[number, number][]>([]);
  const fracs = useRef<number[]>([]);

  /* ── stop badge state for display ── */
  const getStopStatus = useCallback((i: number, p: number): 'passed' | 'current' | 'upcoming' => {
    const f = fracs.current[i];
    if (f < 0) return 'upcoming';
    const nextF = fracs.current[i + 1] ?? 1;
    if (p >= nextF) return 'passed';
    if (p >= f) return 'current';
    return 'upcoming';
  }, []);

  /* ── jump to stop ── */
  const jumpToStop = useCallback((i: number) => {
    const f = fracs.current[i];
    if (f < 0 || !mapInstanceRef.current) return;
    const totalMs = (TRIP_SECONDS * 1000) / speedRef.current;
    pausedAtRef.current = f * totalMs;
    if (startTimeRef.current !== null) {
      startTimeRef.current = performance.now() - pausedAtRef.current;
    }
    setProgress(f);

    if (cameraModeRef.current !== 'free') {
      const pos = positionAlong(coords.current, f);
      mapInstanceRef.current.easeTo({ center: pos, zoom: followZoom(speedRef.current), pitch: 45, duration: 600 });
    }
  }, []);

  /* ── init map ── */
  useEffect(() => {
    if (!mapRef.current) return;

    let destroyed = false;

    // Compute route geometry
    const c = getRouteCoords(route.routeNumber);
    coords.current = c.length >= 2 ? c : [
      ...(route.stops.slice(0, -1).map(s => { const p = stopPoint(s); return p ? [p[1], p[0]] as [number,number] : null; }).filter(Boolean) as [number,number][]),
      [CAMPUS[1], CAMPUS[0]],
    ];
    fracs.current = stopFracs(route, coords.current);

    const initCenter = coords.current.length > 0
      ? positionAlong(coords.current, 0)
      : [78.44, 17.59] as [number, number];

    // Bounds for overview
    const allLng = coords.current.map(c => c[0]);
    const allLat = coords.current.map(c => c[1]);
    const bounds: [[number,number],[number,number]] = [
      [Math.min(...allLng) - 0.02, Math.min(...allLat) - 0.02],
      [Math.max(...allLng) + 0.02, Math.max(...allLat) + 0.02],
    ];

    (async () => {
      const maplibre = await import('maplibre-gl');

      // Set worker URL to avoid Vite-specific import
      try {
        maplibre.setWorkerUrl('https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl-worker.mjs');
      } catch {}

      if (destroyed) return;

      const map = new maplibre.Map({
        container: mapRef.current!,
        style: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
        center: initCenter,
        zoom: 11,
        pitch: 0,
        bearing: 0,
        cooperativeGestures: true,
        antialias: true,
      });

      mapInstanceRef.current = map;

      map.addControl(new maplibre.NavigationControl(), 'top-right');

      map.on('load', async () => {
        if (destroyed) return;

        // Route line source (line-gradient requires line-progress)
        map.addSource('route', {
          type: 'geojson',
          lineMetrics: true,
          data: {
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: coords.current },
            properties: {},
          },
        });

        map.addLayer({
          id: 'route-line',
          type: 'line',
          source: 'route',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: {
            'line-color': colors.base,
            'line-width': 4,
            'line-gradient': [
              'step',
              ['line-progress'],
              colors.progress,
              1e-6,
              colors.base,
            ] as any,
          },
        });

        // Stop dots source
        const stopFeatures = route.stops
          .map((name, i) => {
            const pt = stopPoint(name) ?? (name === 'MLRIT' ? CAMPUS : null);
            if (!pt) return null;
            return {
              type: 'Feature' as const,
              id: i,
              geometry: { type: 'Point' as const, coordinates: [pt[1], pt[0]] },
              properties: { name, index: i },
            };
          })
          .filter(Boolean);

        map.addSource('stops', {
          type: 'geojson',
          data: { type: 'FeatureCollection', features: stopFeatures as any[] },
        });

        // Stop circle layers
        map.addLayer({
          id: 'stop-circle-bg',
          type: 'circle',
          source: 'stops',
          paint: {
            'circle-radius': 8,
            'circle-color': [
              'case',
              ['==', ['feature-state', 'status'], 'current'], colors.stop.current,
              ['==', ['feature-state', 'status'], 'passed'], colors.stop.passed,
              colors.stop.upcoming,
            ],
            'circle-stroke-width': 2,
            'circle-stroke-color': '#ffffff',
          },
        });

        map.addLayer({
          id: 'stop-circle',
          type: 'circle',
          source: 'stops',
          paint: {
            'circle-radius': 5,
            'circle-color': '#ffffff',
          },
        });

        // Click on stop dot
        map.on('click', 'stop-circle-bg', (e) => {
          const idx = e.features?.[0]?.properties?.index;
          if (typeof idx === 'number') jumpToStop(idx);
        });
        map.on('mouseenter', 'stop-circle-bg', () => { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', 'stop-circle-bg', () => { map.getCanvas().style.cursor = ''; });

        // 3D bus layer
        const { createBusLayer } = await import('@/lib/busLayer');
        const busHandle = createBusLayer('bus-3d-model', speedRef.current);
        busLayerRef.current = busHandle;
        map.addLayer(busHandle.layer);

        // Camera listen: free mode on drag
        map.on('dragstart', () => {
          if (cameraModeRef.current === 'follow') {
            cameraModeRef.current = 'free';
            setCameraMode('free');
          }
        });

        mapReadyRef.current = true;
        setLoaded(true);

        // Fit to route bounds initially in overview
        map.fitBounds(bounds, { padding: 60, duration: 800 });
        setTimeout(() => { cameraModeRef.current = 'follow'; setCameraMode('follow'); }, 900);
      });
    })();

    return () => {
      destroyed = true;
      cancelAnimationFrame(rafRef.current);
      mapInstanceRef.current?.remove();
      mapInstanceRef.current = null;
      busLayerRef.current = null;
      mapReadyRef.current = false;
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.routeNumber]);

  /* ── animation loop ── */
  useEffect(() => {
    if (!loaded) return;

    let isPlaying = playing;
    speedRef.current = speed;
    cameraModeRef.current = cameraMode;

    if (!isPlaying) {
      cancelAnimationFrame(rafRef.current);
      return;
    }

    const totalMs = (TRIP_SECONDS * 1000) / speed;
    if (startTimeRef.current === null) {
      startTimeRef.current = performance.now() - pausedAtRef.current;
    } else {
      startTimeRef.current = performance.now() - pausedAtRef.current;
    }

    const tick = (now: number) => {
      const elapsed = now - (startTimeRef.current ?? now);
      let p = Math.min(elapsed / totalMs, 1);

      if (p >= 1) {
        // Loop: restart
        startTimeRef.current = now;
        pausedAtRef.current = 0;
        p = 0;
      }

      setProgress(p);

      const map = mapInstanceRef.current;
      const bus = busLayerRef.current;
      if (!map || !bus || !mapReadyRef.current) {
        rafRef.current = requestAnimationFrame(tick);
        return;
      }

      const position = positionAlong(coords.current, p);
      const spd = speedRef.current;

      const lookBack = Math.max(0.04, 0.02 * Math.sqrt(spd));
      const lookAhead = Math.max(0.05, 0.035 * Math.sqrt(spd));
      const heading = headingOver(coords.current, p, lookBack, lookAhead);

      bus.setPosition(position, heading);
      bus.setSpeed(spd);

      // Update line gradient
      try {
        map.setPaintProperty('route-line', 'line-gradient', [
          'step',
          ['line-progress'],
          colors.progress,
          Math.max(p, 1e-6),
          colors.base,
        ] as any);
      } catch {}

      // Update stop feature-state badges
      const n = route.stops.length;
      for (let i = 0; i < n; i++) {
        const f = fracs.current[i];
        if (f < 0) continue;
        const nextF = fracs.current[i + 1] ?? 1;
        const status = p >= nextF ? 'passed' : p >= f ? 'current' : 'upcoming';
        try {
          map.setFeatureState({ source: 'stops', id: i }, { status });
        } catch {}
      }

      // Camera
      const mode = cameraModeRef.current;
      if (mode === 'follow') {
        const viewLookBack = 0.08 * Math.sqrt(spd);
        const viewLookAhead = 0.35 * Math.sqrt(spd);
        const viewHeading = headingOver(coords.current, p, viewLookBack, viewLookAhead);

        const targetCenter = position;
        const targetZoom = followZoom(spd);
        const targetPitch = 45;
        const targetBearing = viewHeading;

        camCenterRef.current = lerpLngLat(camCenterRef.current, targetCenter, CAMERA_EASE);
        camZoomRef.current = lerp(camZoomRef.current, targetZoom, CAMERA_EASE);
        camPitchRef.current = lerp(camPitchRef.current, targetPitch, CAMERA_EASE);
        camBearingRef.current = shortestBearingLerp(camBearingRef.current, targetBearing, ROTATE_EASE);

        map.jumpTo({
          center: camCenterRef.current,
          zoom: camZoomRef.current,
          pitch: camPitchRef.current,
          bearing: camBearingRef.current,
        });
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [playing, speed, cameraMode, loaded, route.stops]);

  /* ── pause: ease to bus ── */
  useEffect(() => {
    if (!playing && loaded && mapReadyRef.current && mapInstanceRef.current) {
      const p = pausedAtRef.current / ((TRIP_SECONDS * 1000) / speedRef.current);
      const position = positionAlong(coords.current, p);
      const viewHeading = headingOver(coords.current, p, 0.08, 0.35);
      mapInstanceRef.current.easeTo({
        center: position,
        zoom: followZoom(speedRef.current),
        pitch: 45,
        bearing: viewHeading,
        duration: 600,
      });
    }
  }, [playing, loaded]);

  /* ── handlers ── */
  const handlePlayPause = () => {
    if (playing) {
      // Pause: record elapsed
      const totalMs = (TRIP_SECONDS * 1000) / speedRef.current;
      if (startTimeRef.current !== null) {
        pausedAtRef.current = Math.min(performance.now() - startTimeRef.current, totalMs);
      }
      startTimeRef.current = null;
    }
    setPlaying(p => !p);
  };

  const handleRestart = () => {
    pausedAtRef.current = 0;
    startTimeRef.current = null;
    setProgress(0);
    setPlaying(true);
  };

  const handleScrub = (e: React.ChangeEvent<HTMLInputElement>) => {
    const frac = Number(e.target.value) / 1000;
    const totalMs = (TRIP_SECONDS * 1000) / speedRef.current;
    pausedAtRef.current = frac * totalMs;
    if (startTimeRef.current !== null) {
      startTimeRef.current = performance.now() - pausedAtRef.current;
    }
    setProgress(frac);
  };

  const handleSpeed = () => {
    const idx = SPEEDS.indexOf(speed);
    const next = SPEEDS[(idx + 1) % SPEEDS.length];
    busLayerRef.current?.setSpeed(next);
    // Recalculate start time for new speed
    const oldTotalMs = (TRIP_SECONDS * 1000) / speed;
    const oldElapsed = startTimeRef.current !== null
      ? Math.min(performance.now() - startTimeRef.current, oldTotalMs)
      : pausedAtRef.current;
    const newFrac = oldElapsed / oldTotalMs;
    const newTotalMs = (TRIP_SECONDS * 1000) / next;
    pausedAtRef.current = newFrac * newTotalMs;
    if (startTimeRef.current !== null) {
      startTimeRef.current = performance.now() - pausedAtRef.current;
    }
    speedRef.current = next;
    setSpeedState(next);
  };

  const handleCameraMode = (mode: CameraMode) => {
    cameraModeRef.current = mode;
    setCameraMode(mode);
    const map = mapInstanceRef.current;
    if (!map || !mapReadyRef.current) return;
    if (mode === 'overview') {
      const allLng = coords.current.map(c => c[0]);
      const allLat = coords.current.map(c => c[1]);
      const bounds: [[number,number],[number,number]] = [
        [Math.min(...allLng) - 0.02, Math.min(...allLat) - 0.02],
        [Math.max(...allLng) + 0.02, Math.max(...allLat) + 0.02],
      ];
      map.fitBounds(bounds, { padding: 60, duration: 800, pitch: 0, bearing: 0 });
      camPitchRef.current = 0;
      camBearingRef.current = 0;
    } else if (mode === 'follow') {
      camCenterRef.current = map.getCenter().toArray() as [number, number];
      camZoomRef.current = map.getZoom();
      camPitchRef.current = map.getPitch();
      camBearingRef.current = map.getBearing();
    }
  };

  /* ── stop list entry status ── */
  const getStatus = (i: number) => getStopStatus(i, progress);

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

        {/* Camera mode pill — top-left */}
        {loaded && (
          <div className="pointer-events-auto absolute left-3 top-3 z-10 flex overflow-hidden rounded-xl border border-[#e5e7eb] bg-white shadow-sm">
            <button
              type="button"
              onClick={() => handleCameraMode('follow')}
              className={`flex items-center gap-1.5 px-3 py-2 text-xs font-semibold transition ${
                cameraMode === 'follow'
                  ? 'bg-[#1f3351] text-white'
                  : 'text-[#64748b] hover:bg-[#f1f5f9]'
              }`}
              title="Follow bus"
            >
              <Locate className="h-3.5 w-3.5" />
              Follow
            </button>
            <button
              type="button"
              onClick={() => handleCameraMode('free')}
              className={`flex items-center gap-1.5 border-x border-[#e5e7eb] px-3 py-2 text-xs font-semibold transition ${
                cameraMode === 'free'
                  ? 'bg-[#1f3351] text-white'
                  : 'text-[#64748b] hover:bg-[#f1f5f9]'
              }`}
              title="Free camera"
            >
              <Compass className="h-3.5 w-3.5" />
              Free
            </button>
            <button
              type="button"
              onClick={() => handleCameraMode('overview')}
              className={`flex items-center gap-1.5 px-3 py-2 text-xs font-semibold transition ${
                cameraMode === 'overview'
                  ? 'bg-[#1f3351] text-white'
                  : 'text-[#64748b] hover:bg-[#f1f5f9]'
              }`}
              title="Route overview"
            >
              <MapIcon className="h-3.5 w-3.5" />
              Overview
            </button>
          </div>
        )}

        {/* Playback controls — bottom */}
        {loaded && (
          <div className="pointer-events-auto absolute bottom-3 left-3 right-3 z-10">
            <div className="flex items-center gap-2 rounded-2xl border border-[#e5e7eb] bg-white/90 px-3 py-2 shadow-sm backdrop-blur-sm">
              {/* Restart */}
              <button
                type="button"
                onClick={handleRestart}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[#64748b] transition hover:bg-[#f1f5f9] hover:text-[#1f3351]"
                title="Restart"
              >
                <RotateCcw className="h-4 w-4" />
              </button>

              {/* Play / Pause */}
              <button
                type="button"
                onClick={handlePlayPause}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#1f3351] text-white transition hover:bg-[#0d2346]"
                title={playing ? 'Pause' : 'Play'}
              >
                {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              </button>

              {/* Scrub slider */}
              <input
                type="range"
                min={0}
                max={1000}
                value={Math.round(progress * 1000)}
                onChange={handleScrub}
                className="h-1.5 flex-1 cursor-pointer accent-[#1f3351]"
                aria-label="Route progress"
              />

              {/* Speed */}
              <button
                type="button"
                onClick={handleSpeed}
                className="flex h-8 shrink-0 items-center justify-center rounded-lg border border-[#e5e7eb] px-2.5 text-xs font-bold tabular-nums text-[#1f3351] transition hover:border-[#1f3351]"
                title="Change speed"
              >
                {speed}×
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Stop list — matches AIMS: grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 */}
      <ul className="mt-4 grid grid-cols-1 gap-1 sm:grid-cols-2 xl:grid-cols-3">
        {route.stops.map((name, i) => {
          const status = getStatus(i);
          return (
            <li key={`${name}-${i}`}>
              <button
                type="button"
                onClick={() => jumpToStop(i)}
                className="group flex w-full items-center gap-2.5 rounded-xl border border-transparent px-3 py-2 text-left text-sm transition hover:border-[#e5e7eb] hover:bg-slate-50"
              >
                {/* Stop badge */}
                <span
                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10px] font-bold transition ${
                    status === 'current'
                      ? 'bg-[#e85d04] text-white'
                      : status === 'passed'
                      ? 'bg-[#1f3351] text-white'
                      : 'bg-[#e5e7eb] text-[#64748b]'
                  }`}
                >
                  {i + 1}
                </span>
                <span
                  className={`min-w-0 truncate font-medium transition ${
                    status === 'current'
                      ? 'text-[#e85d04]'
                      : status === 'passed'
                      ? 'text-[#1f3351]'
                      : 'text-[#64748b]'
                  }`}
                >
                  {name}
                </span>
                {status === 'current' && (
                  <span className="ml-auto shrink-0 text-[10px] font-bold uppercase tracking-wider text-[#e85d04]">
                    Now
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}
