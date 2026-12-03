/**
 * Todo rows: the checkbox stands where the bullet would be.
 *
 * Upstream lays a task out as `[dot][gap][checkbox][text]`, so a list of todos
 * reads as a column of dots, each followed by a column of boxes. This overlay
 * moves the checkbox into the dot's slot -- `[checkbox][text]` -- so a todo sits
 * on the same left edge as every other bullet and on the same text column as
 * everything else, and brings the dot back on hover (fading in, pushing the row
 * `--todo-gutter` to the right, exactly as Workflowy's `checkmark > .name`
 * rules do).
 *
 * Geometry: `.bullet` is `size-4` (1rem) and `.outline-row` has a 6px gap, so
 * the dot occupies 1rem + 6px of the line. The checkbox is also `size-4` and
 * `.row-body > :not(.node-text)` gives it a 6px right margin -- the same 1rem +
 * 6px. Shifting `.row-body` left by exactly that puts the checkbox's box where
 * the dot's box was and leaves the text on the same column as a plain bullet's.
 *
 * The delay is not decoration. Hovering anywhere on a todo starts a
 * `--todo-reveal-delay` grace window during which the row stays compact: the
 * box is still under the pointer, so it can be ticked. When the window closes
 * the row slides right and the box moves out from under the pointer while the
 * dot takes its place -- so a click that lands a moment too late zooms into the
 * node instead of ticking it. That is the whole point of the wait: both
 * targets are reachable without moving the pointer, on a timer. Hovering the
 * box itself adds a wiggle, which is the notice that the window is running;
 * it does not extend the window (an extension would deadlock the click-through).
 *
 * Injected rather than added to `src/styles.css`: it ships without a client
 * rebuild, it is one env var away from off (`HOST_TODO_GUTTER=0`), and upstream's
 * stylesheet stays untouched. Fine pointers only -- on touch there is no hover,
 * so hiding the dot would hide the zoom target; and while the text is focused
 * the row stays compact, so the text never slides out from under the caret.
 */
const CSS = String.raw`
:root {
  /* .bullet is size-4 (1rem) and .outline-row's gap is 6px. */
  --todo-gutter: calc(1rem + 6px);
  /* Long enough to aim and tick, short enough not to feel stuck. */
  --todo-reveal-delay: 1.2s;
}

/*
 * Rotating about the bottom edge reads as the box wobbling on its base, which
 * is a nudge rather than a layout shift: nothing around it moves.
 */
@keyframes dotflowy-todo-shake {
  0%,
  100% {
    transform: rotate(0deg);
  }
  15% {
    transform: rotate(-4deg);
  }
  30% {
    transform: rotate(4deg);
  }
  45% {
    transform: rotate(-3deg);
  }
  60% {
    transform: rotate(3deg);
  }
  75% {
    transform: rotate(-1.5deg);
  }
  90% {
    transform: rotate(1deg);
  }
}

/* No hover on touch: the dot is the zoom/drag target, so it must stay visible. */
@media (hover: hover) and (pointer: fine) {
  .outline-row:has(> .row-body > .checkbox) > .bullet {
    opacity: 0;
    transition: opacity 0.16s ease;
  }

  .outline-row:has(> .row-body > .checkbox) > .row-body {
    transform: translateX(calc(-1 * var(--todo-gutter)));
    transition: transform 0.2s cubic-bezier(0.2, 0, 0, 1);
  }

  /* The wobble is the countdown, not a hover effect that holds the row still. */
  .outline-row:has(> .row-body > .checkbox) > .row-body > .checkbox:hover {
    animation: dotflowy-todo-shake 0.5s ease-in-out 2;
    transform-origin: 50% 100%;
  }

  /*
   * The reveal fires after the grace window regardless of where in the row the
   * pointer is -- including on the box, which is what turns "hovered too long"
   * into a click on the dot. Editing is the one exception: a focused node-text
   * keeps the row compact so the caret does not slide away mid-keystroke.
   */
  .outline-row:has(> .row-body > .checkbox):hover:not(:has(.node-text:focus)) > .bullet {
    opacity: 1;
    transition: opacity 0.16s ease var(--todo-reveal-delay);
  }

  .outline-row:has(> .row-body > .checkbox):hover:not(:has(.node-text:focus)) > .row-body {
    transform: none;
    transition: transform 0.2s cubic-bezier(0.2, 0, 0, 1) var(--todo-reveal-delay);
  }

  /*
   * Reduced motion keeps the timing (the grace window is behaviour) but drops
   * the movement: the row jumps to its revealed position instead of sliding.
   */
  @media (prefers-reduced-motion: reduce) {
    .outline-row:has(> .row-body > .checkbox) > .row-body > .checkbox:hover {
      animation: none !important;
    }

    .outline-row:has(> .row-body > .checkbox) > .row-body,
    .outline-row:has(> .row-body > .checkbox):hover:not(:has(.node-text:focus)) > .bullet,
    .outline-row:has(> .row-body > .checkbox):hover:not(:has(.node-text:focus)) > .row-body {
      transition-duration: 0s !important;
    }
  }
}
`;

export const TODO_GUTTER_JS = `(() => {
  if (window.__dotflowyTodoGutter) return;
  window.__dotflowyTodoGutter = true;
  const style = document.createElement("style");
  style.id = "dotflowy-todo-gutter";
  style.textContent = ${JSON.stringify(CSS)};
  document.head.append(style);
})();`;
