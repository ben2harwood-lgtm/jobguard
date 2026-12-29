import React from "react";
import { Groups } from "../groups";
import frame from "../office.module.css";
import { setupGroups } from "./groups";

export default function Page() {
  return <><h1 className={frame.heading}>Setup</h1><Groups groups={setupGroups}/></>;
}
