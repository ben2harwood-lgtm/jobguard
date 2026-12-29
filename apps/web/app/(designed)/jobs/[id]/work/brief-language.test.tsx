import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { BriefLanguage } from "./brief-language";

// Persist hook slots across renders, as in work-plan.test.tsx.
vi.mock("./work-plan", () => ({ taskTime: String }));
const hooks = vi.hoisted(() => ({ values: [] as unknown[], slot: 0 }));
vi.mock("react", async original => ({ ...(await original<typeof import("react")>()),
  useState(initial: unknown) {
    const index = hooks.slot++;
    if (!(index in hooks.values)) hooks.values[index] = initial;
    return [hooks.values[index], (value: unknown) => { hooks.values[index] = value; }];
  },
  useRef(initial: unknown) {
    return hooks.values[hooks.slot++] ??= { current: initial };
  },
}));

const content = { version: "v2-crew-brief.v4" as const, trade: "tiler", quoteRevisionId: "quote",
  accessWindow: "Mornings", photos: [], proofNeeded: [], tasks: [] };
function render() {
  hooks.slot = 0;
  return BriefLanguage({ path: "/translation", brief: { trade: "tiler", version: 1, commandId: "c",
    actorMembershipId: "m", recordedAt: new Date(), content } });
}
type Control = { children?: React.ReactNode; value?: string; onChange(event: { target: { value: string } }): void; onClick(): void };
function control(type: string, node: React.ReactNode = render()): React.ReactElement<Control> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = control(type, child);
      if (found) return found;
    }
  } else if (React.isValidElement<Control>(node)) {
    return node.type === type ? node : control(type, node.props.children);
  }
}
const pick = (value: string) => control("select")!.props.onChange({ target: { value } });
const html = () => renderToStaticMarkup(render());
afterEach(() => { hooks.values.length = 0; vi.unstubAllGlobals(); });

it.each(["refused", "lost"])("keeps the saved language after a %s save and retries the exact request", async failure => {
  vi.stubGlobal("React", React);
  const saved = (lang: string) => Response.json({ lang, content: { ...content, trade: "[" + lang + "] tiler" } });
  const request = vi.fn<typeof fetch>().mockResolvedValueOnce(saved("pl"))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  if (failure === "lost") request.mockRejectedValueOnce(new Error("offline"));
  else request.mockResolvedValueOnce(new Response(null, { status: 403 }));
  request.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(saved("ro"));
  vi.stubGlobal("fetch", request);
  pick("pl");
  await vi.waitFor(() => expect(html()).toContain("[pl] tiler"));
  pick("ro");
  expect(control("select")!.props.value).toBe("pl");
  await vi.waitFor(() => expect(html()).toContain("not saved"));
  expect(control("select")!.props.value).toBe("pl");
  expect(html()).toContain("[pl] tiler");
  expect(html()).toContain("Romanian");
  control("button")!.props.onClick();
  await vi.waitFor(() => expect(control("select")!.props.value).toBe("ro"));
  expect(html()).toContain("[ro] tiler");
  expect(html()).not.toContain("not saved");
  const posts = request.mock.calls.filter(([, init]) => init?.method === "POST");
  expect(posts).toHaveLength(2);
  expect(JSON.parse(String(posts[0]![1]!.body))).toMatchObject({ lang: "ro", commandId: expect.any(String) });
  expect(posts[1]).toEqual(posts[0]);
});

it("returns to English without a retry when the brief is out of date", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("fetch", vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ lang: "pl", content: { ...content, trade: "[pl] tiler" } }))
    .mockResolvedValueOnce(new Response(null, { status: 409 })));
  pick("pl");
  await vi.waitFor(() => expect(html()).toContain("[pl] tiler"));
  pick("ro");
  await vi.waitFor(() => expect(html()).toContain("The brief changed"));
  expect(control("select")!.props.value).toBe("");
  expect(html()).not.toContain("[pl] tiler");
  expect(control("button")).toBeUndefined();
});
