import "server-only";
import { cookies } from "next/headers";
import { OpenFactApplication } from "@jobguard/api/workspace";
import { syntheticPool } from "./synthetic-server";

// V2-DF-7: the signed-in builder's open facts, for questions from the reviewed spoken quote.
export async function builderSpokenQuestions() {
  return new OpenFactApplication(syntheticPool(), (await cookies()).get("jg_session")?.value);
}

// Only a spoken-question confirm or set-aside comes through this route; other open-fact commands are refused.
export function spokenQuestionBody(raw: unknown):
  | { kind: "confirm"; command: Parameters<OpenFactApplication["command"]>[1] }
  | { kind: "dismiss"; command: Parameters<OpenFactApplication["dismissSpoken"]>[1] }
  | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  if (body.version === "v2-spoken-question-command.v1") return { kind: "dismiss", command: body as never };
  if (body.version === "v2-open-fact-command.v1" && body.action === "log" && body.source !== undefined) {
    return { kind: "confirm", command: body as never };
  }
  return null;
}
