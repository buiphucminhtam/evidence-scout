import assert from "node:assert/strict";
import test from "node:test";
import { createToolSession, htmlToPlainText } from "../src/tools.mjs";

test("htmlToPlainText strips unclosed style/script tags and decodes numeric/hex/named entities", () => {
  const brokenHtml =
    "<html><head><title>Pricing &ndash; Plans &#x27;26</title>" +
    "<style>body{color:red;background:url(x)}" +
    "/* truncated before closing style tag */";
  const text = htmlToPlainText(brokenHtml);
  assert.equal(text, "Pricing - Plans '26");
  assert.ok(!text.includes("color:red"));
});

test("fetch_page buffers full >32KB HTML with bounded preview and find_quote locates deep quotes and best miss passages", async () => {
  const padding = `<style>${".cls{display:block;}".repeat(2500)}</style><nav>Skip to content Menu Pricing Docs</nav>`;
  const deepBody =
    "<main><p>General intro text about workflows.</p>" +
    "<p>Actual seller commission is fifteen percent (15%) of the total sale amount on completed orders.</p></main>";
  const bigHtml = `<!doctype html><html><body>${padding}${deepBody}</body></html>`;
  assert.ok(bigHtml.length > 50000);

  const mockFetch = async () => ({
    ok: true,
    status: 200,
    text: async () => bigHtml,
  });

  const session = createToolSession({ fetchImpl: mockFetch });
  const fetched = await session.executeTool("fetch_page", {
    url: "http://127.0.0.1/big",
  });
  assert.equal(fetched.ok, true);
  assert.equal(fetched.truncated, false);
  assert.equal(fetched.page_fully_read, true);
  assert.ok(fetched.text.length <= 1200, "fetch_page preview must stay bounded");
  assert.ok(!fetched.text.includes(".cls{display:block;}"));

  // Exact quote deep past 50 KB should match cleanly.
  const exact = await session.executeTool("find_quote", {
    url: "http://127.0.0.1/big",
    quote: "fifteen percent (15%) of the total sale amount",
  });
  assert.equal(exact.found, true);
  assert.equal(exact.page_fully_read, true);

  // Mutated quote should return high term overlap and center page_excerpt on the contradicting passage.
  const miss = await session.executeTool("find_quote", {
    url: "http://127.0.0.1/big",
    quote: "fifteen percent (30%) of the total sale amount",
  });
  assert.equal(miss.found, false);
  assert.ok(miss.term_match_ratio >= 0.7);
  assert.ok(miss.page_excerpt.includes("15%"));
});

test("report_verdict rejects NOT_SUPPORTED when page was truncated before full read", async () => {
  const hugeHtml = `<html><body><p>${"word ".repeat(300)}</p></body></html>`;
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    text: async () => hugeHtml,
  });

  const session = createToolSession({ fetchImpl: mockFetch, maxBodyChars: 200 });
  const fetched = await session.executeTool("fetch_page", {
    url: "http://127.0.0.1/truncated",
  });
  assert.equal(fetched.truncated, true);
  assert.equal(fetched.page_fully_read, false);

  const rejected = await session.executeTool("report_verdict", {
    verdict: "NOT_SUPPORTED",
    matched_quote: "",
    reason: "Quote not seen",
  });
  assert.equal(rejected.recorded, false);
  assert.equal(rejected._sentryError?.type, "IncompletePageReadError");
});
