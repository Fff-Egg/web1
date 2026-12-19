import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { FEED_ACCEPT, fetchRss, knownPlatformFeedUrl } from "../src/server/adapters/rss.js";

const RSS = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>괴짜의 블로그</title>
<link>http://blog.test/</link><description>t</description>
<item><title>지구 관측 위성 산업 분석</title><link>http://blog.test/1</link><guid>http://blog.test/1</guid>
<description>본문</description><pubDate>Sat, 19 Dec 2026 18:04:12 +0900</pubDate></item></channel></rss>`;

/** Behaves like Tistory: serves the feed as text/xml and answers 406 to `Accept: application/rss+xml` alone. */
async function tistoryLikeServer(): Promise<{ url: string; accepts: string[]; close: () => Promise<void> }> {
  const accepts: string[] = [];
  const server = http.createServer((req, res) => {
    const accept = String(req.headers.accept ?? "");
    accepts.push(accept);
    if (!/text\/xml|application\/xml|\*\/\*/.test(accept)) { res.writeHead(406); res.end(); return; }
    res.writeHead(200, { "content-type": "text/xml;charset=UTF-8" });
    res.end(RSS);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/rss`, accepts, close: () => new Promise(resolve => server.close(() => resolve())) };
}

test("a feed served as text/xml (Tistory answers 406 to rss+xml-only Accept) is collected", async () => {
  const server = await tistoryLikeServer();
  try {
    const items = await fetchRss(server.url, { maxItems: 10 });
    assert.equal(items.length, 1);
    assert.equal(items[0].title, "지구 관측 위성 산업 분석");
    assert.equal(server.accepts[0], FEED_ACCEPT);
  } finally {
    await server.close();
  }
});

test("Tistory blogs map to their fixed /rss feed even without a <link rel=alternate>", () => {
  assert.equal(knownPlatformFeedUrl("https://myview7144.tistory.com"), "https://myview7144.tistory.com/rss");
  assert.equal(knownPlatformFeedUrl("https://myview7144.tistory.com/123?category=1"), "https://myview7144.tistory.com/rss");
  assert.equal(knownPlatformFeedUrl("https://www.tistory.com/"), null);
  assert.equal(knownPlatformFeedUrl("https://example.com/"), null);
  assert.equal(knownPlatformFeedUrl("https://nottistory.com/"), null);
  assert.equal(knownPlatformFeedUrl("not a url"), null);
});
