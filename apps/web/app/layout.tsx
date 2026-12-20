import type { Metadata } from "next";
import "./styles.css";
import { BRAND_NAME, PRODUCT_NAME } from "./brand";

export const metadata: Metadata = { title: { default: PRODUCT_NAME, template: `%s · ${BRAND_NAME}` }, description: "Know where every job stands" };

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en-GB"><body><section aria-label="Practice sandbox"><div className="sandbox-banner" role="note" aria-label="Practice sandbox notice">Practice sandbox — synthetic data; nothing is sent or charged</div></section>{children}</body></html>;
}
