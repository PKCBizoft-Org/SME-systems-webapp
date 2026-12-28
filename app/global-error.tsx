"use client";

// Last-resort screen when the whole site fails to load (the root layout itself crashed). It has to bring
// its own page and styles, so it is kept small and plain.
export default function GlobalError({ retry }: { error: Error & { digest?: string }; retry: () => void }) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          padding: 24,
          background: "#050d13",
          color: "#e8f1f5",
          fontFamily: "system-ui, -apple-system, Segoe UI, Roboto, sans-serif",
        }}
      >
        <title>Something went wrong | PKC BIZOFT</title>
        <main style={{ maxWidth: 520 }}>
          <p style={{ margin: "0 0 12px", color: "#8ea6b2", fontSize: 14 }}>PKC BIZOFT</p>
          <h1 style={{ margin: "0 0 14px", fontSize: 32, fontWeight: 600, lineHeight: 1.15 }}>The site could not load.</h1>
          <p style={{ margin: "0 0 24px", color: "#8ea6b2", fontSize: 16, lineHeight: 1.6 }}>
            Please try again in a moment. If it keeps happening, call 0964 143 5211.
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
            <button
              type="button"
              onClick={() => retry()}
              style={{
                minHeight: 44,
                padding: "10px 20px",
                border: 0,
                borderRadius: 999,
                background: "#4ce8ff",
                color: "#03141c",
                font: "inherit",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Try again
            </button>
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a
              href="/"
              style={{
                display: "inline-flex",
                alignItems: "center",
                minHeight: 44,
                padding: "10px 20px",
                border: "1px solid rgba(160, 220, 235, 0.3)",
                borderRadius: 999,
                color: "inherit",
                textDecoration: "none",
              }}
            >
              Home page
            </a>
          </div>
        </main>
      </body>
    </html>
  );
}
