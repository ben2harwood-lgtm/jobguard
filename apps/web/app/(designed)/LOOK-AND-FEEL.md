# Look and feel: the builder app (CW-37)

Four rules every designed builder screen keeps. `tools/v2/look.browser.test.mjs` checks them at 360 px on the key
screens in CI, and compares each screen with its last screenshot from `v2/main`.

## 1. One main button, at the bottom

- A screen has **at most one main button** (`className="btn primary"`): the one thing the builder most likely does next.
  Every other action is a plain button (`btn`), a small one (`btn small`) or a link.
- The main button sits **at the bottom**: in the Next step bar (`next-step.tsx`), or as the last thing in the screen's
  form, where the thumb reaches it.
- It is **at least 48 px high**.

## 2. One card style

Every boxed section is a `Card` from `designed-ui.tsx` (class `card`): white, 1 px line, the shared radius and shadow from
`design.css`. No screen draws its own border, radius or shadow on a section.

## 3. One type scale

Text uses only these sizes (px): **14, 16, 18, 20, 23, 27, 35**. 14 is the floor (CW-14); body text is 14 or 16;
headings use 18 and up. Don't set any other size.

## 4. One money format

Money is always shown with `money()` from `designed-ui.tsx`: a pound sign, commas for thousands and two decimal places,
such as **£1,250.00** and **£0.00**. Never `£1250`, `£320` or `GBP 320.00` on a builder screen.

## When a screen changes on purpose

The screenshot comparison fails when a screen looks different from `v2/main`. If the change is meant, add the
`look-change` label to the PR: the check then lists the screens that changed instead of failing, and the new look becomes
the comparison once the PR lands on `v2/main`. Rule breaks already there when the check was added are counted in
`tools/v2/look-baseline.json`; those counts may only go down.
