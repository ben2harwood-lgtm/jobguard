import React from "react";
import { Groups } from "../groups";
import frame from "../office.module.css";
import { reportGroups } from "./groups";

export default function Page() {
  return <><h1 className={frame.heading}>Reports</h1><Groups groups={reportGroups}/></>;
}
