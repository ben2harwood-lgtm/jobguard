import React from "react";
import type { Metadata } from "next";
import localFont from "next/font/local";
import { currentHome } from "./current-home";
import { OfficeFrame } from "./office-frame";

const inter = localFont({ src: "./fonts/inter-latin.woff2", weight: "400 700", display: "swap" });
export const metadata: Metadata = { title: "Office" };

export default async function OfficeLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const answer = await currentHome();
  // A client approver, or a role with no office work, gets no menu. If the role can't be read the menu stays: it grants nothing.
  const menu = answer === null || (answer.home !== null && answer.home !== "client");
  return <OfficeFrame menu={menu} fontClass={inter.className}>{children}</OfficeFrame>;
}
