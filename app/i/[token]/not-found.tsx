import type { Metadata } from "next";
import { DocLinkNotFound } from "@/app/components/docs/DocLinkNotFound";

export const metadata: Metadata = { title: "Statement link not valid", robots: { index: false, follow: false } };

export default function NotFound() {
  return <DocLinkNotFound what="statement" />;
}
