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

  /*
   * The reveal is delayed: a pointer crossing a dozen rows on the way to
   * something else must not make a dozen text columns jitter. 450ms is past a
   * pass-through and short enough that stopping on a row feels intentional.
   *
   * Two exclusions, both about not moving the row out from under the pointer:
   * a hovered checkbox (aiming at the box must never slide the box away and
   * leave the dot under the click -- that would zoom the node instead of ticking
   * it) and a focused node-text (editing keeps the row compact).
   */
  .outline-row:has(> .row-body > .checkbox):hover:not(:has(> .row-body > .checkbox:hover)):not(
      :has(.node-text:focus)
    )
    > .bullet {
    opacity: 1;
    transition: opacity 0.16s ease 0.45s;
  }

  .outline-row:has(> .row-body > .checkbox):hover:not(:has(> .row-body > .checkbox:hover)):not(
      :has(.node-text:focus)
    )
    > .row-body {
    transform: none;
    transition: transform 0.2s cubic-bezier(0.2, 0, 0, 1) 0.45s;
  }

  /* important, because the reveal's :not() guards outrank these selectors. */
  @media (prefers-reduced-motion: reduce) {
    .outline-row:has(> .row-body > .checkbox) > .bullet,
    .outline-row:has(> .row-body > .checkbox) > .row-body {
      transition: none !important;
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
