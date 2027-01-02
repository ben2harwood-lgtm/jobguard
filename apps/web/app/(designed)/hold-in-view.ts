/**
 * Scroll to a section a link named, and keep it there while the cards above it load and push it down the page. It lets
 * go as soon as the person scrolls, taps or types, so it never fights them, and after 10 seconds in any case.
 */
export function holdInView(target: Element, limitMs = 10_000): () => void {
  const show = () => target.scrollIntoView({ block: "start" });
  show();
  const takeOver = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
  const sizes = new ResizeObserver(show);
  const stop = () => {
    sizes.disconnect();
    clearTimeout(timer);
    takeOver.forEach(name => window.removeEventListener(name, stop, true));
  };
  const timer = setTimeout(stop, limitMs);
  // Any card growing changes the height of something around the section, whichever element the screen scrolls in.
  for (let around: Element | null = target.parentElement; around; around = around.parentElement) sizes.observe(around);
  takeOver.forEach(name => window.addEventListener(name, stop, { capture: true, passive: true }));
  return stop;
}
