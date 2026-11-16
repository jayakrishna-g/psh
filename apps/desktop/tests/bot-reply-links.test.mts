import assert from "node:assert/strict";
import test from "node:test";

import { safeWebUrl } from "../src/renderer/src/features/bots/safe-url.ts";

test("bot reply links accept web links and reject executable, local, and credential-bearing URLs", () => {
  for (const href of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,<script>x</script>",
    "custom-scheme://open/anything",
    "https://user:secret@example.com",
    " https://example.com",
    "https://example.com\n",
    "",
    42,
  ])
    assert.equal(safeWebUrl(href), undefined, String(href));
  assert.equal(
    safeWebUrl("https://example.com/build?job=1"),
    "https://example.com/build?job=1",
  );
});
