import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { useV2CloseOut } from "../ui/close-out-route";
import DesignedLayout, { dynamic } from "./layout";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
function Route() { return <span data-route={useV2CloseOut() ? "v2" : "main"}/>; }

// CW-40c: the close-out route is chosen from the server's own environment on every request, never from the build's.
it("is rendered per request, so a static page can't bake in the build's environment", () => {
  expect(dynamic).toBe("force-dynamic");
});
it.each([["1", "v2"], [undefined, "main"]] as const)("with JOBGUARD_LOCAL_V2=%s the job checks read the %s close-out route", (flag, route) => {
  vi.stubGlobal("React", React); // the layout is compiled with the classic JSX runtime here
  vi.stubEnv("JOBGUARD_LOCAL_V2", flag);
  expect(renderToStaticMarkup(<DesignedLayout><Route/></DesignedLayout>)).toContain(`data-route="${route}"`);
});
