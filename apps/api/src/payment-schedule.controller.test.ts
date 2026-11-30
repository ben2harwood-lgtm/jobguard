import { HttpException } from "@nestjs/common";
import { PaymentScheduleError } from "@jobguard/db";
import { expect, it } from "vitest";
import { PaymentScheduleController } from "./payment-schedule.controller.js";

type Code = ConstructorParameters<typeof PaymentScheduleError>[0];
// The same statuses the Next route returns (apps/web .../payment-schedule/route.test.ts), so both transports agree.
it.each([["STAGE_NOT_DUE", 409], ["STAGE_DRAFT_LIVE", 409], ["STAGE_DRAFT_NOT_FOUND", 409], ["STAGE_DRAFT_COMMAND_CONFLICT", 409],
  ["SCHEDULE_STALE", 409], ["SCHEDULE_REPLAY_CONFLICT", 409], ["SCHEDULE_INVALID", 400], ["SCHEDULE_ACCEPTANCE_REQUIRED", 400]] as const)(
  "the Nest controller maps %s to %i, as the Next route does", async (code, status) => {
    const controller = new PaymentScheduleController({} as never) as unknown as { invoke: (run: () => Promise<never>) => Promise<unknown> };
    const error = await controller.invoke(async () => { throw new PaymentScheduleError(code as Code); }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(status);
    expect((error as HttpException).getResponse()).toEqual({ code });
  });
