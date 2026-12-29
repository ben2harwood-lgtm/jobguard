import React from "react";
import type { Metadata } from "next";
import localFont from "next/font/local";
import { OfficeFrame } from "./office-frame";

const inter = localFont({ src: "./fonts/inter-latin.woff2", weight: "400 700", display: "swap" });
export const metadata: Metadata = { title: "Office" };

export default function OfficeLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <OfficeFrame fontClass={inter.className}>{children}</OfficeFrame>;
}
