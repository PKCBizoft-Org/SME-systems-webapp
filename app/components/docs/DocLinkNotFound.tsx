import Link from "next/link";
import shared from "../site-pages.module.css";

// Shown when a receipt or statement link does not open: cut short when copied, or the record was removed.
export function DocLinkNotFound({ what }: { what: "receipt" | "statement" }) {
  return (
    <div className={shared.page}>
      <main className={shared.main}>
        <section>
          <p className={shared.kicker}>Link not valid</p>
          <h1 className={shared.title}>This {what} link does not open.</h1>
          <p className={shared.lead}>
            The link may have been cut short when it was copied, or the {what === "receipt" ? "payment" : "bill"} was removed. Open the
            app to see your {what === "receipt" ? "receipts" : "bills"}, or ask the business that sent it for a new link.
          </p>
          <div className={shared.actions}>
            <Link href="/download" className={shared.primary}>
              Open the app
            </Link>
            <Link href="/" className={shared.secondary}>
              Home
            </Link>
          </div>
        </section>
      </main>
    </div>
  );
}
