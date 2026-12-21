import { NextJobs } from "../jobs-screen";

export const metadata = { title: "Jobs" };

export default function Page() { return <NextJobs planned={process.env.JOBGUARD_LOCAL_V2 === "1"}/>; }
