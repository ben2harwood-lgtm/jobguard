import { CrewBriefRepository, CrewContactRepository, CrewDayListError, CrewDayListRepository, PracticeAccessError, WorkPlanRepository,
  crewDayListMessage, planCrewDayLists, v2CatcherAddress, type CrewDayListCrew, type VerifiedTenantContext } from "@jobguard/db";
import { v2FeatureMode } from "@jobguard/core";
import type { Pool } from "pg";
import { PracticeAccess } from "../practice-access.js";
import type { ReadinessAdapters } from "../readiness-adapters.js";
import { localV2HolidayAdapters } from "../v2-holiday-calendar.js";
import { AfternoonCheckApplication } from "./afternoon-check.application.js";

export { CrewDayListError, type CrewDayListCrew, type CrewDayListState } from "@jobguard/db";

export type CrewDayListView = { version: "v2-crew-day-lists.v1"; jobId: string; workday: string; calendar: "known" | "unknown";
  /** True from 6pm London on the day before the workday: the lists can go then, never earlier. */
  due: boolean; crews: CrewDayListCrew[] };

const londonHour = (now: Date) => Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit",
  hourCycle: "h23" }).format(now));
export const CREW_LIST_HOUR = 18;

/**
 * V2-E8, V2 only: tomorrow's list per crew record, from the job's current crew briefs, sent at 6pm to the local
 * catcher only. The workday is the afternoon check's own, so both screens agree on "tomorrow".
 */
export class CrewDayListApplication {
  private readonly access: PracticeAccess;
  private readonly lists: CrewDayListRepository;
  private readonly check: AfternoonCheckApplication;

  constructor(private readonly pool: Pool, private readonly sessionId?: string, adapters: ReadinessAdapters = localV2HolidayAdapters) {
    this.access = new PracticeAccess(pool, sessionId);
    this.lists = new CrewDayListRepository(pool);
    this.check = new AfternoonCheckApplication(pool, sessionId, adapters);
  }

  async read(jobId: string, now: Date = new Date()): Promise<CrewDayListView> {
    const context = (await this.authorize(jobId)).context;
    return (await this.compute(context, jobId, now)).view;
  }

  /** Sends every ready list not sent yet. Before 6pm, or with no known workday, nothing is sent. */
  async send(jobId: string, now: Date = new Date()): Promise<CrewDayListView> {
    const context = (await this.authorize(jobId)).context;
    if (!this.sessionId) throw new PracticeAccessError("UNAUTHENTICATED");
    // CW-46 run area: crew lists stay off in the V2 pilot (Ben), refused before anything is read or written.
    if (v2FeatureMode(process.env) === "pilot") throw new CrewDayListError("CREW_LIST_SENDING_OFF");
    const { view, ready } = await this.compute(context, jobId, now);
    if (view.calendar !== "known") throw new CrewDayListError("CREW_LIST_WORKDAY_UNKNOWN");
    if (!view.due) throw new CrewDayListError("CREW_LIST_TOO_EARLY");
    await this.lists.send(context, jobId, this.sessionId, view.workday, ready);
    return (await this.compute(context, jobId, now)).view;
  }

  private async compute(context: VerifiedTenantContext, jobId: string, now: Date) {
    const { workday, calendar } = await this.check.read(jobId, now);
    const [briefs, crew, sent, plan] = await Promise.all([
      new CrewBriefRepository(this.pool).read(context, jobId, { version: "v2-crew-brief-query.v1" }),
      new CrewContactRepository(this.pool).list(context),
      this.lists.sent(context, jobId, workday),
      new WorkPlanRepository(this.pool).readCurrent(context, jobId),
    ]);
    // What the plan gives each crew tomorrow: a crew whose current briefs miss one of those tasks is held, not
    // silently skipped, and a brief task the plan no longer gives that crew that day doesn't count.
    const plannedTasks = (plan?.tasks ?? []).flatMap(task => task.scheduledDate === workday && task.assigneeRef
      ? [{ scopeItemId: task.scopeItemId, taskKey: task.key, trade: task.trade, crewId: task.assigneeRef }] : []);
    const byId = new Map(crew.map(member => [member.crewId, member]));
    const ready: { crewId: string; recipient: string; message: string }[] = [];
    const crews = planCrewDayLists(briefs, crew, workday, plannedTasks).map(list => {
      const member = byId.get(list.crewId)!;
      const recipient = v2CatcherAddress(member.email, member.phone);
      const sentAt = sent.get(list.crewId) ?? null;
      const state = sentAt ? "sent" as const : !list.current ? "brief_out_of_date" as const
        : !recipient ? "no_practice_address" as const : "ready" as const;
      if (state === "ready") ready.push({ crewId: list.crewId, recipient: recipient!, message: crewDayListMessage(workday, list.tasks) });
      return { crewId: list.crewId, displayName: member.displayName, taskCount: list.taskCount, state, sentAt };
    });
    const view: CrewDayListView = { version: "v2-crew-day-lists.v1", jobId, workday, calendar,
      due: londonHour(now) >= CREW_LIST_HOUR, crews };
    return { view, ready };
  }

  private authorize(jobId: string) {
    if (process.env.JOBGUARD_LOCAL_V2 !== "1") throw new PracticeAccessError("SYNTHETIC_MODE_REQUIRED");
    return this.access.job(jobId);
  }
}
