import { NextToday } from "../today-screen";

export const metadata = { title: "Today" };

export default function Page() { return <NextToday planned={process.env.JOBGUARD_LOCAL_V2 === "1"}/>; }
