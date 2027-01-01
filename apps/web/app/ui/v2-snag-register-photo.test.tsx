import React from "react";
import { beforeAll, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { SnagCard } from "./v2-snag-register";

// CW-46 close area: snag photos are generated practice pictures, so the pilot's card offers none.
const snag = { id: "s1", title: "Grout gap by the window", owner: null, assigneeLabel: null, dueOn: null, overdue: false,
  events: [], people: {}, photos: [], agreed: null } as never;
const send = async () => true;
beforeAll(() => { (globalThis as { React?: typeof React }).React = React; });

describe("CW-46 close area snag card photos", () => {
  it("offers a practice photo only when the rehearsal passes the photo step", () => {
    expect(renderToStaticMarkup(<SnagCard snag={snag} crew={[]} busy={false} send={send} photo={async () => undefined}/>))
      .toContain("Add a practice photo");
    const pilot = renderToStaticMarkup(<SnagCard snag={snag} crew={[]} busy={false} send={send}/>);
    expect(pilot).not.toContain("practice photo");
    expect(pilot).not.toContain("No photo yet");
  });
});
