'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { usePrefersReducedMotion } from './TransportRouteMap';
import { Search, Phone, MapPin, Info } from 'lucide-react';
import type { BusRoute } from '@/lib/transport-routes';
import { searchRoutes, viaSummary } from '@/lib/transport-routes';
import { routeKm } from '@/lib/transport-geo';
import TransportRouteMap from './TransportRouteMap';

const NAVY = '#1f3351';
const NAVY_DARK = '#0d2346';
const TEAL = '#e85d04';

/* ══════════════════════════════════════ ROUTE ROW ═══════════════ */

function RouteRow({
  route,
  selected,
  onSelect,
  registerRef,
}: {
  route: BusRoute;
  selected: boolean;
  onSelect: (n: number) => void;
  registerRef: (el: HTMLButtonElement | null) => void;
}) {
  return (
    <li>
      <button
        type="button"
        ref={registerRef}
        onClick={() => onSelect(route.routeNumber)}
        aria-current={selected ? 'true' : undefined}
        aria-label={`Route ${route.routeNumber} from ${route.stops[0]} to MLRIT, ${route.stops.length} stops`}
        className="group flex w-full items-center gap-3 rounded-2xl border px-3.5 py-3 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
        style={{
          background: selected ? NAVY : '#fff',
          borderColor: selected ? NAVY : '#e5e7eb',
        }}
      >
        {/* Route number badge */}
        <span
          className="flex-shrink-0 font-mono text-xs font-bold"
          style={{
            width: 36, height: 36, borderRadius: 10,
            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            background: selected ? TEAL : 'rgba(232,93,4,0.09)',
            color: selected ? '#fff' : TEAL,
          }}
        >
          {String(route.routeNumber).padStart(2, '0')}
        </span>

        <span className="min-w-0 flex-1">
          <span
            className="block truncate font-sans font-bold"
            style={{ fontSize: '0.88rem', color: selected ? '#fff' : '#162740' }}
          >
            {route.stops[0]}
          </span>
          <span
            className="block truncate font-sans"
            style={{ fontSize: '0.72rem', color: selected ? 'rgba(255,255,255,0.6)' : '#64748b', marginTop: 2 }}
          >
            via {viaSummary(route.stops)}
          </span>
        </span>

        <span
          className="flex-shrink-0 font-mono text-[0.6rem] uppercase tracking-wider"
          style={{ color: selected ? 'rgba(255,255,255,0.7)' : '#94a3b8' }}
        >
          View
        </span>
      </button>
    </li>
  );
}

/* ══════════════════════════════════════ CONTACT PILL ════════════ */

function ContactPill({ label, name, contact }: { label: string; name: string; contact: string }) {
  const isDriver = label === 'Driver';
  return (
    <a
      href={`tel:${contact.replace(/\s/g, '')}`}
      className="flex items-center gap-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/50"
      style={{
        background: '#fff', border: '1px solid #e5e7eb', borderRadius: 12,
        padding: '9px 14px', textDecoration: 'none',
      }}
    >
      <span
        className="flex flex-shrink-0 items-center justify-center"
        style={{ width: 32, height: 32, borderRadius: '50%', background: 'rgba(31,51,81,0.08)', color: NAVY }}
      >
        {isDriver
          ? <MapPin className="h-3.5 w-3.5" aria-hidden="true" />
          : <Phone className="h-3.5 w-3.5" aria-hidden="true" />}
      </span>
      <span className="min-w-0">
        <span
          className="block font-mono uppercase"
          style={{ fontSize: '0.56rem', letterSpacing: '0.14em', color: '#94a3b8' }}
        >
          {label}
        </span>
        <span
          className="block truncate font-sans font-bold"
          style={{ fontSize: '0.82rem', color: '#162740', marginTop: 1 }}
        >
          {name}
        </span>
        <span
          className="block font-mono"
          style={{ fontSize: '0.74rem', color: TEAL, marginTop: 1 }}
        >
          {contact}
        </span>
      </span>
    </a>
  );
}

/* ══════════════════════════════════════ MAIN COMPONENT ══════════ */

export default function TransportRoutes({ routes }: { routes: BusRoute[] }) {
  const prefersReduced = usePrefersReducedMotion();
  const [query, setQuery] = useState('');
  const [selectedNo, setSelectedNo] = useState(routes[0]?.routeNumber ?? 1);
  const detailRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef(new Map<number, HTMLButtonElement>());

  const filtered = query.trim() ? searchRoutes(query) : routes;
  const selected = filtered.find((r) => r.routeNumber === selectedNo) ?? filtered[0] ?? routes[0];

  useEffect(() => {
    if (filtered.length && !filtered.some((r) => r.routeNumber === selectedNo)) {
      setSelectedNo(filtered[0].routeNumber);
    }
  }, [filtered, selectedNo]);

  useEffect(() => {
    if (!window.matchMedia('(max-width: 1023px)').matches) return;
    detailRef.current?.scrollIntoView({ behavior: prefersReduced ? 'auto' : 'smooth', block: 'start' });
  }, [selectedNo, prefersReduced]);

  const onListKey = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const i = filtered.findIndex((r) => r.routeNumber === selected?.routeNumber);
    const next = e.key === 'ArrowDown' ? Math.min(i + 1, filtered.length - 1) : Math.max(i - 1, 0);
    const route = filtered[next];
    if (!route) return;
    setSelectedNo(route.routeNumber);
    itemRefs.current.get(route.routeNumber)?.focus();
  };

  const km = selected ? routeKm(selected.routeNumber) : undefined;

  return (
    <div
      className="relative z-10 mx-auto w-full max-w-[1280px] px-4 pb-20 pt-8 sm:px-8 sm:pt-12 lg:px-12"
      style={{ background: '#FAF9F5' }}
    >
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">

        {/* ── Route picker sidebar ── */}
        <aside className="lg:col-span-4 lg:sticky lg:top-28 lg:self-start">

          {/* Search input */}
          <label className="relative block" htmlFor="route-search">
            <span className="sr-only">Search routes by area or stop</span>
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2"
              style={{ color: '#94a3b8' }}
              aria-hidden="true"
            />
            <input
              id="route-search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }}
              placeholder="Search your area or stop, e.g. Miyapur"
              className="w-full rounded-2xl border border-[#e5e7eb] bg-white py-3 pl-11 pr-4 text-sm text-[#162740] placeholder:text-[#94a3b8] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1f3351]/40"
            />
          </label>

          {/* Count */}
          <p
            className="mt-3 px-1 text-xs font-semibold uppercase tracking-wider"
            style={{ color: '#64748b' }}
          >
            <span role="status" aria-live="polite">
              {filtered.length} of {routes.length} routes
            </span>
          </p>

          {/* Route list */}
          <ul
            onKeyDown={onListKey}
            className="mt-2 flex max-h-[420px] flex-col gap-1.5 overflow-y-auto pr-1 lg:max-h-[calc(100vh-15rem)]"
          >
            {filtered.map((route) => (
              <RouteRow
                key={route.id}
                route={route}
                selected={route.routeNumber === selected?.routeNumber}
                onSelect={setSelectedNo}
                registerRef={(btn) => {
                  if (btn) itemRefs.current.set(route.routeNumber, btn);
                  else itemRefs.current.delete(route.routeNumber);
                }}
              />
            ))}
            {!filtered.length && (
              <li
                className="font-sans"
                style={{ fontSize: '0.84rem', color: '#64748b', padding: '14px 2px' }}
              >
                No route stops at &ldquo;{query.trim()}&rdquo;. Try an area name such as Miyapur,
                Uppal or Ameerpet.
              </li>
            )}
          </ul>
        </aside>

        {/* ── Selected route detail ── */}
        {selected && (
          <section
            ref={detailRef}
            className="scroll-mt-24 lg:col-span-8"
            aria-labelledby={`route-${selected.routeNumber}-heading`}
          >
            <div
              className="rounded-[28px] border border-[#e5e7eb] bg-white p-4 shadow-[0_10px_30px_rgba(0,0,0,0.04)] sm:p-6"
            >
              {/* Route header */}
              <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
                <div className="min-w-0">
                  <p
                    className="font-mono uppercase"
                    style={{ fontSize: '0.62rem', letterSpacing: '0.18em', color: '#64748b' }}
                  >
                    Route {String(selected.routeNumber).padStart(2, '0')}
                  </p>
                  <h2
                    id={`route-${selected.routeNumber}-heading`}
                    className="mt-1.5 font-sans font-extrabold"
                    style={{
                      fontSize: 'clamp(1.1rem,2.4vw,1.5rem)',
                      lineHeight: 1.2,
                      letterSpacing: '-0.02em',
                      color: '#162740',
                    }}
                  >
                    {selected.stops[0]}{' '}
                    <span style={{ color: '#94a3b8' }}>→</span>{' '}
                    <span style={{ color: TEAL }}>MLRIT</span>
                  </h2>
                  <p
                    className="mt-1.5 font-sans"
                    style={{ fontSize: '0.82rem', color: '#64748b' }}
                  >
                    {selected.stops.length} stops
                    {km ? ` · approx. ${Math.round(km)} km by road` : ''}
                  </p>
                </div>

                {/* Contact pills */}
                <div className="grid grid-cols-1 min-[360px]:grid-cols-2 gap-2 sm:flex">
                  <ContactPill
                    label="Route Incharge"
                    name={selected.inchargeName}
                    contact={selected.inchargeContact}
                  />
                  <ContactPill
                    label="Driver"
                    name={selected.driverName}
                    contact={selected.driverContact}
                  />
                </div>
              </div>

              {/* Map + playback */}
              <div className="relative mt-5 overflow-hidden rounded-2xl border border-[#e5e7eb] bg-[#eef1f5]"
                style={{ minHeight: 420 }}
              >
                <TransportRouteMap route={selected} />
              </div>

              {/* Disclaimer */}
              <p
                className="mt-3 flex gap-2 px-1 text-xs leading-relaxed"
                style={{ color: '#64748b' }}
              >
                <Info className="mt-px h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
                The map is an animated preview of the route, not live GPS tracking. Stop positions are
                approximate — for pick-up timings, call the route incharge.
              </p>
            </div>
          </section>
        )}
      </div>

      {/* ── Transport incharges ── */}
      <div
        className="mt-10 pt-8 md:mt-14"
        style={{ borderTop: '1px solid #e5e7eb' }}
      >
        <h2
          className="mb-4 font-sans font-extrabold"
          style={{
            fontSize: 'clamp(1.1rem,2.2vw,1.5rem)',
            letterSpacing: '-0.02em',
            color: NAVY_DARK,
          }}
        >
          Transport Incharges
        </h2>
        <div className="flex flex-wrap gap-3">
          {[
            { name: 'Mr. J Pradeep', phone: '97039 95722' },
            { name: 'Mr. Hanmandhulu', phone: '91604 04652' },
          ].map(({ name, phone }) => (
            <ContactPill
              key={name}
              label="Transport Incharge"
              name={name}
              contact={phone}
            />
          ))}
        </div>
        <p className="mt-5 text-xs" style={{ color: '#94a3b8' }}>
          Routes and contacts verified from mlrit.ac.in/campus-life/transport-facility/ ·
          Confirm current details with the transport office.
        </p>
      </div>
    </div>
  );
}
