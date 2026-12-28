import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Smaller images for phones: AVIF first, WebP as the fallback.
  images: {
    formats: ["image/avif", "image/webp"],
    minimumCacheTTL: 60 * 60 * 24 * 30,
  },
  // The customer app for iPhone (and any browser): the Expo web build of the phone app,
  // copied into public/app/ from pkc-mobile (npm run export:web). Real files are served
  // first; every other /app address opens the app, which picks the screen itself.
  async rewrites() {
    return {
      // "/app" itself is also a folder name, which Vercel answers with a 404 unless it is sent on first.
      beforeFiles: [{ source: "/app", destination: "/app/index.html" }],
      afterFiles: [],
      fallback: [
        { source: "/app/:path*", destination: "/app/index.html" },
      ],
    };
  },
  async headers() {
    return [
      {
        // Security headers on every response. The CSP only limits framing, <base> and plugins, so it
        // cannot block the site's own scripts, styles, images or Supabase calls.
        source: "/:path*",
        headers: [
          // Other sites cannot show these pages inside a frame (clickjacking). Same-site frames still work.
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Content-Security-Policy", value: "frame-ancestors 'self'; base-uri 'self'; object-src 'none'" },
          // Browsers must trust the declared file type instead of guessing it.
          { key: "X-Content-Type-Options", value: "nosniff" },
          // Other sites see only bizoftph.com, never the full address (which can hold tokens).
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
      {
        // Files in public/ (logo, photos, videos, icons) keep their names when replaced, so they are not
        // "immutable": browsers and the CDN keep them a day, then quietly refresh in the background for a week.
        // (/_next/ files already get a one-year immutable cache from Next.js; leave those alone.)
        source: "/:file((?!_next/|api/).*\\.(?:svg|jpg|jpeg|png|webp|avif|gif|ico|mp4|webm|woff2))",
        headers: [
          { key: "Cache-Control", value: "public, max-age=86400, stale-while-revalidate=604800" },
        ],
      },
    ];
  },
};

export default nextConfig;
