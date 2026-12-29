import { expect, it } from "vitest";
import { parseFeed, dedupHashFor } from "../packages/ingest/src/rss.js";
import { canonicalizeUrl, secUserAgent, textHash } from "../packages/loom/src/util.js";

it("reads titles, links and dates from RSS", () => {
  const items = parseFeed(
    `<rss><channel><item><title>Port reopens &amp; ships move</title><link>https://example.com/a</link>
     <pubDate>Mon, 05 Jan 2026 10:00:00 GMT</pubDate><description>Short text</description></item></channel></rss>`
  );
  expect(items).toHaveLength(1);
  expect(items[0]!.title).toBe("Port reopens & ships move");
});

it("treats the same story with tracking tags as one link", () => {
  const plain = canonicalizeUrl("https://Example.com/story?id=7");
  expect(canonicalizeUrl("https://example.com/story?utm_source=x&id=7#top")).toBe(plain);
});

it("refuses links that could run code", () => {
  expect(canonicalizeUrl("javascript:alert(1)")).toBeNull();
});

it("gives the same story the same fingerprint", () => {
  expect(textHash("Port  Reopens", "Ships move")).toBe(textHash("port reopens", "ships move"));
  expect(dedupHashFor("a", "b")).not.toBe(dedupHashFor("a", "c"));
});

it("never invents a contact address for SEC", () => {
  delete process.env.SEC_CONTACT;
  expect(secUserAgent()).toBe("EREBUS research");
});
