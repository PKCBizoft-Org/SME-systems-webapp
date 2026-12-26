import type { Metadata } from "next";

// The page itself is a client component, so its search title and description live here.
export const metadata: Metadata = {
  title: "Who we are",
  description:
    "PKC BIZOFT was founded by Paul Kent Cairel with co-founder Prince AJ Y. Cuyos. Meet the team behind the business systems and the customer app.",
  alternates: { canonical: "/who-we-are" },
  openGraph: {
    title: "Who we are | PKC BIZOFT",
    description: "Founder Paul Kent Cairel and co-founder Prince AJ Y. Cuyos, the team behind PKC BIZOFT business systems.",
    url: "/who-we-are",
    images: ["/opengraph-image.png"],
  },
};

export default function WhoWeAreLayout({ children }: { children: React.ReactNode }) {
  return children;
}
