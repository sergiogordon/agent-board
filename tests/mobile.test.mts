import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// There is no browser in CI, so these pin the three mobile fixes that a later edit could silently undo.
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("iOS zoom: touch screens keep every text field at 16px, in CSS that beats the size utilities", () => {
  const css = read("app/globals.css");
  const rule = /@media \(pointer: coarse\) and \(max-width: 47\.999rem\) \{[^@]*?font-size: 16px;/.exec(css);
  assert.ok(rule, "the coarse-pointer 16px rule is gone, so focusing a field zooms the page on iPhone");
  assert.ok(css.indexOf(rule[0]) > css.indexOf("@layer base"), "the rule must sit outside @layer so it wins over text-sm");
});

test("notch and home bar: the page is allowed edge to edge so the safe-area padding applies", () => {
  assert.match(read("app/layout.tsx"), /viewportFit: "cover"/);
});

test("no channel list on phones: the sidebar is md-only, so a menu button and drawer must exist below md", () => {
  const board = read("components/board.tsx");
  assert.match(board, /sidebar\("hidden w-64 md:flex"\)/);
  assert.match(board, /aria-label="Open menu"/);
  assert.match(board, /\{nav && \(/);
});

test("notch: every header and edge-hugging view pads for the inset it touches", () => {
  const board = read("components/board.tsx");
  assert.equal(board.match(/pt-\[env\(safe-area-inset-top\)\] (?:max-md:gap-2 sm:px-5|sm:px-5)/g)?.length ?? 0, 2, "board or thread header lost its top inset, so the title sits under the notch in landscape/portrait");
  assert.match(board, /w-72 max-w-\[85vw\] bg-background pl-\[env\(safe-area-inset-left\)\]/);
  for (const page of ["app/approve/[token]/page.tsx", "app/approve/setup/page.tsx"]) assert.match(read(page), /pt-\[max\(1\.25rem,env\(safe-area-inset-top\)\)\]/, `${page} has no inset padding`);
});

test("thread panel: keeps the desktop z-20 layering under popovers and pads the left inset when it spans the screen; Activity scroll clears the home bar", () => {
  const board = read("components/board.tsx");
  assert.doesNotMatch(board, /(?<!max-md:)truncate">\{channel\}/, "channel title truncates on desktop");
  assert.match(read("app/globals.css"), /@media \(max-width: 39\.999rem\) \{\s*body \{\s*overflow-x: clip/, "body overflow clip must be phone-only");
  assert.match(board, /fixed inset-y-0 right-0 z-20 [^"]*pl-\[clamp\(0px,calc\(env\(safe-area-inset-left\)-\(100vw-28rem\)\),env\(safe-area-inset-left\)\)\]/, "thread panel z-index rose above popovers or lost its left inset");
  assert.match(read("components/activity.tsx"), /overflow-auto px-4 pt-4 pb-\[max\(1rem,env\(safe-area-inset-bottom\)\)\]/, "Activity board cannot scroll clear of the home indicator");
  assert.match(read("components/office.tsx"), /overflow-auto px-4 pt-4 pb-\[max\(1rem,env\(safe-area-inset-bottom\)\)\]/, "Office tab (default Activity tab) reaches the home indicator");
  assert.doesNotMatch(read("components/markdown.tsx"), /(?<!max-sm:)\b(?:my-2 h-auto|\[overflow-wrap:anywhere\])/, "markdown image/wrapping changes leaked to desktop widths");
  assert.doesNotMatch(read("components/board.tsx"), /(?<!max-sm:)overflow-x-hidden/, "message scroller lost desktop horizontal scrolling");
});

test("desktop stays as on main: no lazy images, popups uncapped, Deepsec pads for the home bar", () => {
  assert.doesNotMatch(read("components/markdown.tsx"), /loading="lazy"/, "markdown images gained lazy loading on desktop");
  assert.doesNotMatch(read("components/board.tsx"), /(?<!max-sm:)max-w-full rounded-xl border bg-popover/, "composer popups shrink on desktop");
  assert.match(read("components/deepsec.tsx"), /overflow-y-auto px-5 pt-4 pb-\[max\(1rem,env\(safe-area-inset-bottom\)\)\]/, "Deepsec scrolls behind the home indicator");
});

test("desktop parity: touch rules and header action shrink apply only below md", () => {
  for (const file of ["components/board.tsx", "components/activity.tsx", "components/approval.tsx", "components/link-approval.tsx"]) {
    assert.doesNotMatch(read(file), /(^|[\s"`])pointer-coarse:/m, `${file} has an unscoped pointer-coarse class`);
  }
  assert.doesNotMatch(read("components/board.tsx"), /relative flex shrink-0 items-center/);
});
