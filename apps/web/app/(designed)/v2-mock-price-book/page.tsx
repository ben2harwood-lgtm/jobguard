import { notFound } from "next/navigation";
import { PriceBookMock } from "./price-book-mock";

export const dynamic = "force-dynamic";

export default function V2MockPriceBookPage() {
  if (process.env.JOBGUARD_LOCAL_V2 !== "1" || process.env.JOBGUARD_ENV !== "synthetic_demo") notFound();
  return <PriceBookMock/>;
}
