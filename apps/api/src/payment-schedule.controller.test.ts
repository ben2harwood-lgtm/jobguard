import "reflect-metadata";
import { afterEach, expect, it, vi } from "vitest";
import { HttpException } from "@nestjs/common";
import type { Pool } from "pg";
import { PaymentScheduleError } from "@jobguard/db";
import { PaymentScheduleApplication } from "./workspace/payment-schedule.application.js";
import { PaymentScheduleController } from "./payment-schedule.controller.js";

const job = "18000000-0000-4000-8000-000000000002";
afterEach(() => vi.restoreAllMocks());

it("V2-G6: a stage draft asked for after the final account locks is HTTP 409 FINAL_ACCOUNT_LOCKED", async () => {
  vi.spyOn(PaymentScheduleApplication.prototype, "set").mockRejectedValue(new PaymentScheduleError("FINAL_ACCOUNT_LOCKED"));
  try {
    await new PaymentScheduleController({} as Pool).set(job, {}, "jg_session=synthetic");
    throw new Error("unexpected success");
  } catch (error) {
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(409);
    expect((error as HttpException).getResponse()).toEqual({ code: "FINAL_ACCOUNT_LOCKED" });
  }
});
