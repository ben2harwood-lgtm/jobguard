import AccountsPage from "../../../(designed)/accounts/page";
import CrewPage from "../../../(designed)/crew/page";
import CustomerImportPage from "../../../(designed)/customers/import/page";
import InboundMailPage from "../../../(designed)/inbound-mail/page";
import PricesPage from "../../../(designed)/prices/page";
import GettingStartedPage from "../../../(designed)/start/page";
import { NextFirm, type Gated } from "../firm-screen";

export const metadata = { title: "Your firm" };
// Which of today's screens are on is read on every request, never at build time.
export const dynamic = "force-dynamic";

const PAGES: readonly [Gated, () => unknown][] = [["/start", GettingStartedPage], ["/prices", PricesPage],
  ["/customers/import", CustomerImportPage], ["/crew", CrewPage], ["/inbound-mail", InboundMailPage], ["/accounts", AccountsPage]];

/** Each page's own gate answers: today's pages do nothing but check it and return their screen, or throw "not found". */
const isOpen = (page: () => unknown) => { try { page(); return true; } catch { return false; } };

export default function Page() { return <NextFirm closed={PAGES.filter(([, page]) => !isOpen(page)).map(([href]) => href)}/>; }
