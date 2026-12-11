import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { paymentScheduleSetV1, paymentScheduleTaskDoneV1, stageDraftCommandV1, stageDraftWithdrawCommandV1 } from "@jobguard/db";
import { scheduleConflict } from "./payment-schedule.controller.js";

const conflicts = ["SCHEDULE_STALE", "SCHEDULE_REPLAY_CONFLICT", "STAGE_NOT_DUE", "STAGE_DRAFT_LIVE", "STAGE_DRAFT_NOT_FOUND", "STAGE_DRAFT_COMMAND_CONFLICT"];
const invalid = ["SCHEDULE_INVALID", "SCHEDULE_ACCEPTANCE_REQUIRED", "SCHEDULE_BUILDER_REQUIRED"];

it("answers 409 for the same schedule codes as the web route, and 400 for the rest", () => {
  for (const code of conflicts) expect(scheduleConflict(code), code).toBe(true);
  for (const code of invalid) expect(scheduleConflict(code), code).toBe(false);
  // The web route's own rule, read from its source, so the two transports cannot drift apart.
  const route = readFileSync(join(__dirname, "../../web/app/api/jobs/[id]/payment-schedule/route.ts"), "utf8");
  const rule = new RegExp(/const conflict = \/(.+)\/u\.test\(code\)/u.exec(route)![1]!, "u");
  for (const code of [...conflicts, ...invalid]) expect(rule.test(code), code).toBe(scheduleConflict(code));
});

it("documents the job id and every command the POST accepts", () => {
  const spec = JSON.parse(readFileSync(join(__dirname, "../openapi.json"), "utf8"));
  const path = spec.paths["/jobs/{id}/payment-schedule"];
  for (const method of ["get", "post"]) {
    expect(path[method].parameters, method).toEqual([{ name: "id", required: true, in: "path", schema: { type: "string", format: "uuid" } }]);
  }
  const versions = path.post.requestBody.content["application/json"].schema.oneOf.map((schema: { properties: { version: { const: string } } }) => schema.properties.version.const);
  expect(versions).toEqual([paymentScheduleSetV1, paymentScheduleTaskDoneV1, stageDraftCommandV1, stageDraftWithdrawCommandV1]
    .map(schema => schema.shape.version.value));
  expect(Object.keys(path.post.responses).sort()).toEqual(["201", "400", "409"]);
});
