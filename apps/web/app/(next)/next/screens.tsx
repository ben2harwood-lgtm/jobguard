"use client";

import { Frame, Rows } from "./frame";

// DB-C1 placeholder. It opens today's screen, so nothing is out of reach while the new screen is built.

export function NextMoney() {
  return <Frame active="money" heading="Money">{() => <Rows label="Money" rows={[
    { title: "Money across your jobs", text: "The new screen is coming.", href: "/money" },
  ]}/>}</Frame>;
}
