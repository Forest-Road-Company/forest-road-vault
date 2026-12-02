"use client";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & {digest?: string};
  reset: () => void;
}) {
  return (
    <html lang="en">
      <head>
        <title>Application recovery | Forest Road Vault</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
      </head>
      <body
        style={{
          margin: 0,
          minHeight: "100dvh",
          backgroundColor: "#f7f7f4",
          color: "#1c2d48",
          fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
          WebkitFontSmoothing: "antialiased",
        }}
      >
        <main
          style={{
            margin: "0 auto",
            display: "flex",
            minHeight: "100dvh",
            maxWidth: "42rem",
            alignItems: "center",
            padding: "4rem 1.25rem",
            boxSizing: "border-box",
          }}
        >
          <div
            style={{
              width: "100%",
              borderRadius: "12px",
              border: "1px solid #d9dde4",
              backgroundColor: "#ffffff",
              padding: "2rem",
              boxShadow: "0 1px 2px rgba(28, 45, 72, 0.06)",
            }}
          >
            <p
              style={{
                margin: 0,
                fontSize: "11px",
                fontWeight: 600,
                letterSpacing: "0.18em",
                textTransform: "uppercase",
                color: "#2e4e6f",
              }}
            >
              Application recovery
            </p>
            <h1
              style={{
                margin: "0.75rem 0 0",
                fontSize: "26px",
                fontWeight: 600,
                lineHeight: 1.25,
                color: "#1c2d48",
              }}
            >
              The interface encountered an unexpected error.
            </h1>
            <p
              style={{
                margin: "1rem 0 0",
                fontSize: "14px",
                lineHeight: 1.65,
                color: "#465266",
              }}
            >
              No transaction was submitted automatically. Retry or reload the page to restore the
              application.
            </p>
            {error?.digest ? (
              <p
                style={{
                  margin: "1rem 0 0",
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  fontSize: "11px",
                  color: "#6b7688",
                }}
              >
                Reference: {error.digest}
              </p>
            ) : null}
            <div
              style={{
                marginTop: "1.5rem",
                display: "flex",
                flexWrap: "wrap",
                gap: "0.75rem",
              }}
            >
              <button
                type="button"
                onClick={() => reset()}
                style={{
                  cursor: "pointer",
                  borderRadius: "9999px",
                  border: "none",
                  backgroundColor: "#1c2d48",
                  padding: "0.625rem 1.25rem",
                  fontSize: "13px",
                  fontWeight: 600,
                  color: "#ffffff",
                }}
              >
                Try again
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                style={{
                  cursor: "pointer",
                  borderRadius: "9999px",
                  border: "1px solid #d9dde4",
                  backgroundColor: "#f7f7f4",
                  padding: "0.625rem 1.25rem",
                  fontSize: "13px",
                  fontWeight: 500,
                  color: "#1c2d48",
                }}
              >
                Reload page
              </button>
            </div>
          </div>
        </main>
      </body>
    </html>
  );
}
