'use client';

import Image from 'next/image';
import Link from 'next/link';

export default function TransportHero() {
  return (
    <header
      className="relative isolate overflow-hidden flex flex-col"
      style={{ background: '#0d2346', paddingBottom: 'clamp(5rem,10vw,7rem)', paddingTop: 'clamp(8rem,12vw,10rem)' }}
    >
      {/* Background photo — desaturated and dark-overlaid */}
      <div className="absolute inset-0 -z-10" aria-hidden="true">
        <Image
          src="/images/campus/transport/bus-route-3.jpg"
          alt=""
          fill
          priority
          quality={85}
          sizes="100vw"
          className="object-cover"
          style={{ objectPosition: '40% 55%', filter: 'saturate(0.35) brightness(0.38)' }}
        />
        {/* Navy tint overlay */}
        <div
          className="absolute inset-0"
          style={{ background: 'rgba(13,35,70,0.55)', mixBlendMode: 'multiply' }}
        />
        {/* Bottom fade */}
        <div
          className="absolute inset-x-0 bottom-0 h-1/2"
          style={{ background: 'linear-gradient(to top, #0d2346 10%, transparent)' }}
        />
      </div>

      <div className="relative mx-auto w-full max-w-[1280px] px-4 sm:px-8 lg:px-12">
        <div className="max-w-2xl lg:max-w-[700px]">
          {/* Breadcrumb pill */}
          <nav
            aria-label="Breadcrumb"
            className="mb-7 inline-flex items-center gap-1.5 rounded-full border border-white/20 bg-white/10 px-3.5 py-1.5 text-xs font-semibold uppercase tracking-[0.14em] text-white/70 backdrop-blur-sm"
          >
            <Link href="/" className="transition-colors hover:text-white">Home</Link>
            <span className="text-white/35" aria-hidden="true">/</span>
            <Link href="/campus" className="transition-colors hover:text-white">Campus</Link>
            <span className="text-white/35" aria-hidden="true">/</span>
            <span className="text-white">Transport</span>
          </nav>

          {/* Eyebrow rule */}
          <div className="mb-4 flex w-fit items-center gap-3">
            <span className="h-px w-10 flex-shrink-0 bg-white/50" aria-hidden="true" />
            <span
              className="text-xs font-semibold uppercase tracking-[0.24em]"
              style={{ color: 'rgba(241,245,249,0.9)', marginRight: '-0.24em' }}
            >
              Campus Transport
            </span>
            <span className="h-px w-10 flex-shrink-0 bg-white/50" aria-hidden="true" />
          </div>

          {/* Heading */}
          <h1
            className="font-bold leading-[1.1] tracking-tight text-white"
            style={{ fontSize: 'clamp(2rem, 5vw, 3.5rem)', textShadow: '0 2px 20px rgba(0,0,0,0.4)' }}
          >
            College Bus Routes
          </h1>

          {/* Dek */}
          <p
            className="mt-5 leading-relaxed"
            style={{ fontSize: 'clamp(0.9rem, 1.6vw, 1.0625rem)', color: 'rgba(226,232,240,0.9)' }}
          >
            27 college bus routes connect Hyderabad, Secunderabad and Sangareddy to the
            campus at Dundigal. Find the bus that passes your area, preview its path on
            the map and call the route incharge directly.
          </p>
        </div>
      </div>
    </header>
  );
}
