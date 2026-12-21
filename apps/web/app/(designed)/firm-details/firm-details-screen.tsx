"use client";
import { FirmDetailsScreen } from "../../firm-details/firm-details";
import { Screen, Shell } from "../designed-ui";

export function DesignedFirmDetails() {
  return <Screen title="Your firm details." active="more">{workspace =>
    <Shell workspace={workspace} title="Your firm details." subtitle="Your trading name, address and contact details, as your customers see them." active="more">
      <FirmDetailsScreen designed/>
    </Shell>}
  </Screen>;
}
