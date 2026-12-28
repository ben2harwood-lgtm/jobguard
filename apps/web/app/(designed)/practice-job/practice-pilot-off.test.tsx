import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The guided practice job is off in the pilot for now. In the pilot the job screens still offer the send buttons on a
// practice job (the database refuses them), so it is not plainly kept apart from real jobs: the Today offer, the More
// entry and the three practice pages are off there.
const seen = vi.hoisted(() => ({ today: [] as unknown[], more: [] as unknown[] }));
vi.mock("next/navigation", () => ({ notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../home-screens", () => ({
  DesignedToday: (props: unknown) => { seen.today.push(props); return null; },
  DesignedMore: (props: unknown) => { seen.more.push(props); return null; },
}));
vi.mock("../jobs-screens", () => ({ DesignedNewJob: () => null }));
vi.mock("../../lib/hosted-speech-server", () => ({ hostedSpeechEnabled: () => false }));
vi.mock("../practice-job-screens", () => ({
  DesignedPracticeJob: () => null, DesignedPracticeExtra: () => null, DesignedPracticeFinalAccount: () => null,
}));
import TodayPage from "../today/page";
import MorePage from "../more/page";
import PracticeJobPage from "./page";
import PracticeExtraPage from "./extra/page";
import PracticeFinalAccountPage from "./final-account/page";
import NewJobPage from "../jobs/new/page";
import { featureMenu } from "../more/feature-menu";

const modes = {
  pilot: { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "pilot_no_charge" },
  rehearsal: { JOBGUARD_LOCAL_V2: "1", JOBGUARD_ENV: "synthetic_demo" },
} as const;
const set = (env: Record<string, string>) => { for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value); };
const render = (page: () => unknown) => { const element = page() as React.ReactElement<Record<string, unknown>>; return element.props; };

beforeEach(() => { vi.stubGlobal("React", React); seen.today = []; seen.more = []; });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("practice job in the pilot", () => {
  it("Today offers it outside the pilot only", () => {
    set(modes.rehearsal);
    expect(render(TodayPage)).toMatchObject({ practice: true });
    set(modes.pilot);
    expect(render(TodayPage)).toMatchObject({ practice: false });
  });

  it("More lists it outside the pilot only, and keeps the V2 menu in the pilot", () => {
    set(modes.rehearsal);
    expect(render(MorePage)).toEqual({ v2: true });
    set(modes.pilot);
    expect(render(MorePage)).toEqual({ v2: true, practice: false });
  });

  it("a new job's ?practice=1 is not a practice start in the pilot", () => {
    set(modes.rehearsal);
    expect(render(NewJobPage)).toEqual({ hostedSpeech: false });
    set(modes.pilot);
    expect(render(NewJobPage)).toEqual({ hostedSpeech: false, pilot: true, practice: false });
  });

  it("the menu drops only the practice entry when it is off", () => {
    const hrefs = (practice: boolean) => featureMenu(null, { practice }).flatMap(stage => stage.items.map(item => item.href));
    expect(hrefs(true)).toContain("/practice-job");
    expect(hrefs(false)).not.toContain("/practice-job");
    expect(hrefs(true).filter(href => href !== "/practice-job")).toEqual(hrefs(false));
  });

  it.each([["practice job", PracticeJobPage], ["extra", PracticeExtraPage], ["final account", PracticeFinalAccountPage]] as const)(
    "the %s page is not found in the pilot and opens in the rehearsal", (_name, Page) => {
      set(modes.pilot);
      expect(() => Page()).toThrow("NEXT_NOT_FOUND");
      set(modes.rehearsal);
      expect(() => Page()).not.toThrow();
    });
});
