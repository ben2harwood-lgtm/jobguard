import React from "react";
import localFont from "next/font/local";
import { SiteExtra } from "./site-extra";

const inter = localFont({ src: "../../office/fonts/inter-latin.woff2", weight: "400 700", display: "swap" });
export default function Page() { return <div className={inter.className}><SiteExtra /></div>; }
