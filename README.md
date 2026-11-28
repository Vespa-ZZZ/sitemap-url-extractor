# Sitemap URL Extractor

Turn public sitemaps into a URL inventory for SEO audits, crawl planning, content migrations, or RAG pipelines. Use monitoring mode to find newly listed URLs on scheduled runs. Use this Actor only for sites you may access automatically under their terms and robots.txt rules. Use public sitemaps that do not list personal information.

## Examples

Discover sitemaps for a website and keep recently modified pages in one section.

```json
{
    "startUrls": ["example.com"],
    "includeGlobs": ["/docs/**"],
    "excludeGlobs": ["/docs/drafts/**"],
    "lastmodSince": "2026-01-01",
    "requireLastmod": true
}
```

Read a gzip sitemap directly and save only URLs that have yet to be saved with this monitoring key.

```json
{
    "startUrls": ["https://example.org/sitemap.xml.gz"],
    "onlyNew": true,
    "stateKey": "docs-watch",
    "includeExtensions": true,
    "maxUrls": 5000
}
```

## Discovery and filters

Provide 1–100 website addresses or direct `.xml`, `.xml.gz` or `.txt` sitemap URLs. A bare domain uses HTTPS. For website inputs the Actor reads the `Sitemap:` directives in `/robots.txt`. With no directives, it tries `/sitemap.xml` and then `/sitemap_index.xml`, stopping at the first sitemap that parses. The Actor checks robots.txt for every sitemap host and redirect. For sitemaps listed in indexes, the target and its redirects must share the start host's registrable domain. The Actor retrieves sitemap files and returns their listed URLs without visiting the listed pages.

- `includeGlobs` and `excludeGlobs` accept up to 20 patterns each, with up to 200 characters and 10 wildcards per pattern. `*` matches zero or more characters other than `/`, and `**` can cross slashes. Patterns are case-sensitive and match the entire target. A leading `/` targets the path and query. Other patterns target the full URL. Exclusions take precedence. Listed URLs over 2,048 characters are skipped.
- `lastmodSince` keeps dates at or after the specified date or timestamp. Date-only values start at midnight UTC. Use `requireLastmod` to exclude missing or invalid dates.
- `includeExtensions` adds `images` (image URLs), `videos` (video titles), `news` (objects with `title` and `publicationDate`), and `alternates` (objects with `href` and `hreflang`).

## Results and monitoring

The default dataset contains one row per saved URL with `url`, `lastmod`, `changefreq`, `priority`, `sitemap`, and `site`. `sitemap` is the final sitemap URL after redirects and `site` is the input host. The Actor masks email addresses in saved URLs, including sitemap, image, and alternate URLs. Unavailable metadata is `null`. The `RUN_SUMMARY` record in the default key-value store gives the per-site counts of sitemaps read, skipped, and failed, URLs found before filters and duplicate removal, URLs saved, the stop reason, and up to 200 failure details.

Set `onlyNew` to `true` and reuse the same `stateKey` (default `default`) on successive runs. The named key-value store `sitemap-url-extractor-state` keeps up to 1,000,000 recent URL hashes per start host and state key. Older groups of hashes rotate out at capacity. Saved monitoring rows have `isNew: true`. URLs excluded by filters or a spending limit remain eligible for a later run. A run interrupted between a dataset write and its monitoring checkpoint may return those URLs again.

## Limits and pricing

- `maxUrls` limits saved URLs across the run (1–1,000,000, default 10,000). `maxSitemaps` limits distinct sitemap candidates attempted across the run (1–1,000, default 200).
- Each sitemap is limited to 50 MiB after decompression and 50,000 entries. The Actor follows up to four nested index levels below a root sitemap, fetches each sitemap URL at most once, and enforces at least two seconds between requests to the same host.
- Gzip files have a 51 MiB compressed limit. An XML document can nest up to 32 elements. The Actor caps the number of parsed XML fields per entry at 100,000 and skips dataset rows over 8 MiB.
- Pricing is $0.0002 per saved URL plus the start fee per GB of allocated memory. Failed fetches and parsing failures incur no result fee. The start fee always applies. The Actor stops saving when the remaining spending limit cannot cover another result.

## 日本語概要

公開サイトの robots.txt からサイトマップを見つけ、XML・gzip・テキスト形式に掲載された URL を抽出します。URL パターンや更新日で絞り込み、監視モードでは前回までに保存した URL を除外できます。対象は規約と robots.txt で自動取得が許可されたサイトに限ります。保存した URL 1 件につき $0.0002 がかかり、割り当てメモリに応じた起動料金は常に発生します。
