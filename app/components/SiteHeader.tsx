import { SiteNav, NAV_LINKS } from "./SiteNav";
import { PublicFooter } from "./PublicFooter";

export { NAV_LINKS };

// Header shared by the standalone public pages (404, download). One navbar, in SiteNav.
export function SiteHeader({ current }: { current?: string }) {
  return <SiteNav current={current} />;
}

// One footer for every public page.
export function SiteFooter() {
  return <PublicFooter />;
}
