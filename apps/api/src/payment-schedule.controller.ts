import { Body, Controller, Get, Headers, HttpException, Param, Post } from "@nestjs/common";
import { ApiBody, ApiOperation, ApiParam, ApiResponse, ApiTags } from "@nestjs/swagger";
import { PaymentScheduleError, PracticeAccessError, paymentScheduleSetV1, paymentScheduleTaskDoneV1,
  stageDraftCommandV1, stageDraftWithdrawCommandV1 } from "@jobguard/db";
import { z } from "zod";
import { Pool } from "pg";
import { practiceCookie } from "./practice-access.js";
import { PaymentScheduleApplication } from "./workspace/payment-schedule.application.js";

// The documented body is made from the same schemas the commands are parsed with, so it cannot drift.
const commands = [paymentScheduleSetV1, paymentScheduleTaskDoneV1, stageDraftCommandV1, stageDraftWithdrawCommandV1]
  .map(schema => { const { $schema: _, ...json } = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>; return json as { type: "object" }; });
// A stale view, a replayed command or a stage draft in the wrong state is a conflict; anything else is a bad request.
export const scheduleConflict = (code: string) => /STALE|CONFLICT|NOT_DUE|DRAFT_LIVE|DRAFT_NOT_FOUND/u.test(code);

@ApiTags("payment-schedule")
@ApiParam({ name: "id", required: true, schema: { type: "string", format: "uuid" } })
@Controller("jobs/:id/payment-schedule")
export class PaymentScheduleController {
  constructor(private readonly pool: Pool) {}
  private async invoke<T>(run: () => Promise<T>) {
    try { return await run(); }
    catch (error) {
      if (error instanceof PracticeAccessError) throw error;
      if (error instanceof PaymentScheduleError) {
        throw new HttpException({code:error.code}, scheduleConflict(error.code) ? 409 : 400);
      }
      throw error;
    }
  }
  @Get()
  @ApiOperation({summary:"Read the builder's V2 practice payment schedule; no invoices or sends"})
  @ApiResponse({status:200,description:"The job's schedule view, its stages and any stage drafts"})
  read(@Param("id") jobId: string, @Headers("cookie") cookie?: string) {
    return this.invoke(() => new PaymentScheduleApplication(this.pool, practiceCookie(cookie)).read(jobId));
  }
  @Post()
  @ApiOperation({summary:"Set one immutable V2 practice payment schedule on an accepted quote, record a task done, or draft or withdraw a stage draft"})
  @ApiBody({schema:{oneOf:commands}})
  @ApiResponse({status:201,description:"The schedule view after the command; an exact retry returns the same result"})
  @ApiResponse({status:400,description:"SCHEDULE_* or STAGE_* code: the command is invalid"})
  @ApiResponse({status:409,description:"Stale view, command identity conflict, stage not due, live draft or missing draft"})
  set(@Param("id") jobId: string, @Body() raw: unknown, @Headers("cookie") cookie?: string) {
    return this.invoke(() => new PaymentScheduleApplication(this.pool, practiceCookie(cookie)).set(jobId, raw));
  }
}
