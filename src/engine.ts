/**
 * Meilisearch-backed SearchEngine implementation.
 *
 * Implements Dune's `SearchEngine` interface, delegating search and suggest
 * calls to a Meilisearch instance over HTTP.
 *
 * Usage:
 * ```ts
 * import { createMeilisearchEngine } from "@dune/plugin-meilisearch/engine";
 *
 * const searchEngine = createMeilisearchEngine({
 *   url: Deno.env.get("MEILI_URL") ?? "http://127.0.0.1:7700",
 *   apiKey: Deno.env.get("MEILI_API_KEY"),
 *   index: "content",
 * });
 * ```
 *
 * @module
 */

import type {
  FacetCounts,
  InjectedSearchRecord,
  PageIndex,
  SearchChanges,
  SearchEngine,
  SearchFilter,
  SearchOptions,
  SearchResult,
} from "@dune/plugin-api";
import { MeilisearchClient } from "./client.ts";
import { classifyBuildError } from "./config-error.ts";
import { extractExcerpt } from "./excerpt.ts";
import {
  injectedRecordToDocument,
  pageToDocument,
  routeToId,
  syncDocuments,
} from "./sync.ts";
import type { MeilisearchEngineOptions } from "./types.ts";

/**
 * Runtime wiring supplied by the Dune plugin layer.
 * Lets the engine populate document bodies and index plugin-injected records.
 */
export interface MeilisearchEngineRuntime {
  /** Load a page's plain-text body (Dune's `onSearchEngineCreate` `loadText`). */
  loadText?: (page: PageIndex) => Promise<string>;
  /** Plugin-injected records (e.g. PDF text) to index alongside pages. */
  injectedRecords?: InjectedSearchRecord[];
}

// Default index settings applied on build(). "subtype" covers the common
// case of a site-declared facet field (see `system.search.facets` in
// site.yaml) — harmless to leave filterable/facetable when a site doesn't
// use it. Sites with other custom facet fields should extend this via
// `options.settings`.
// "sort" is placed first (ahead of Meilisearch's stock default position,
// which is after "attribute") so that engine.search(query, limit, {sort:
// "date"}) produces a true chronological ordering. A ranking rule only
// takes priority over the criteria listed after it — with "sort" in its
// stock position, an explicit sort:["date:desc"] request only broke ties
// *after* relevance scoring, which for any query with more than a few
// matches meant it barely reordered anything. This has no effect on plain
// relevance search: "sort" is a no-op unless the caller explicitly passes
// a sort parameter.
const DEFAULT_SETTINGS = {
  searchableAttributes: ["title", "body", "tags"],
  filterableAttributes: ["template", "language", "tags", "subtype"],
  sortableAttributes: ["date"],
  rankingRules: [
    "sort",
    "words",
    "typo",
    "proximity",
    "attribute",
    "exactness",
  ],
  typoTolerance: {
    enabled: true,
    minWordSizeForTypos: { oneTypo: 5, twoTypos: 9 },
  },
};

// Documents per request, as in syncDocuments().
const BATCH = 500;

/**
 * Create a Meilisearch-backed search engine implementing Dune's `SearchEngine`.
 */
export function createMeilisearchEngine(
  options: MeilisearchEngineOptions,
  initialPages: PageIndex[] = [],
  runtime: MeilisearchEngineRuntime = {},
): SearchEngine {
  const client = new MeilisearchClient(options);
  const excerptLength = options.excerptLength ?? 160;
  const { loadText, injectedRecords = [] } = runtime;

  let pages = initialPages;

  return {
    // ── build ────────────────────────────────────────────────────────────────

    async build(): Promise<void> {
      try {
        await client.ensureIndex();

        const settings = {
          ...DEFAULT_SETTINGS,
          ...(options.settings ?? {}),
        };
        await client.applySettings(settings);

        const published = pages.filter((p) => p.published && p.route);
        const pageDocs = await Promise.all(
          published.map(async (p) => {
            const body = loadText ? await loadText(p) : "";
            return pageToDocument({ ...p, body });
          }),
        );

        const injectedDocs = injectedRecords.map(injectedRecordToDocument);

        await syncDocuments(client, [...pageDocs, ...injectedDocs]);
      } catch (err) {
        // Dune retries a failed build in the background and falls back to its
        // built-in engine; only errors retrying cannot fix are marked as such.
        throw classifyBuildError(err);
      }
    },

    // ── update ───────────────────────────────────────────────────────────────

    /**
     * Apply a content change: delete the documents of pages that are gone and put
     * the changed ones, instead of listing, reading and uploading everything. The
     * index, its settings and the other documents are left alone.
     */
    async update(changes: SearchChanges): Promise<void> {
      pages = changes.pages;
      try {
        const indexed = (p: PageIndex) => p.published && !!p.route;
        // Ids a current page or record still needs: a removed or unpublished page that
        // shares its route with one of them (language variants do) must not take it away.
        const wanted = new Set<string>();
        for (const p of changes.pages) {
          if (indexed(p)) wanted.add(routeToId(p.route));
        }
        for (const r of changes.injected.all) wanted.add(routeToId(r.route));

        const gone = new Set<string>();
        for (const p of changes.remove) {
          if (p.route) gone.add(routeToId(p.route));
        }
        for (const p of changes.upsert) {
          if (!indexed(p) && p.route) gone.add(routeToId(p.route));
        }
        for (const r of changes.injected.remove) gone.add(routeToId(r.route));
        const stale = [...gone].filter((id) => !wanted.has(id));

        const docs = await Promise.all(
          changes.upsert.filter(indexed).map(async (p) => {
            const body = loadText ? await loadText(p) : "";
            return pageToDocument({ ...p, body });
          }),
        );
        docs.push(...changes.injected.upsert.map(injectedRecordToDocument));

        for (let i = 0; i < stale.length; i += BATCH) {
          await client.deleteDocuments(stale.slice(i, i + BATCH));
        }
        for (let i = 0; i < docs.length; i += BATCH) {
          await client.putDocuments(docs.slice(i, i + BATCH));
        }
      } catch (err) {
        // Dune rebuilds in full on its next retry; only errors retrying cannot fix are marked.
        throw classifyBuildError(err);
      }
    },

    // ── search ───────────────────────────────────────────────────────────────

    async search(
      query: string,
      limit = 20,
      options?: SearchOptions,
    ): Promise<SearchResult[]> {
      if (!query.trim()) return [];

      const response = await client.search({
        q: query,
        limit,
        offset: options?.offset,
        attributesToCrop: ["body"],
        cropLength: Math.ceil(excerptLength / 5),
        attributesToHighlight: ["title", "body"],
        highlightPreTag: "<mark>",
        highlightPostTag: "</mark>",
        sort: options?.sort === "date" ? ["date:desc"] : undefined,
        filter: options?.filter
          ? meilisearchFilterExpr(options.filter)
          : undefined,
      });

      return response.hits.map((hit) => {
        const formatted = hit._formatted ?? {};
        const excerpt = extractExcerpt(
          (formatted["body"] as string | undefined) ??
            (hit["body"] as string | undefined) ?? "",
          excerptLength,
        );

        // Reconstruct a PageIndex from stored document fields with defaults for
        // fields not stored in Meilisearch.
        const route = (hit["route"] as string | undefined) ?? "";
        const page: PageIndex = {
          sourcePath: `${route.replace(/^\//, "")}.md`,
          route,
          title: (hit["title"] as string | undefined) ?? "",
          navTitle: (hit["title"] as string | undefined) ?? "",
          date: (hit["date"] as string | null | undefined) ?? null,
          template: (hit["template"] as string | undefined) ?? "page",
          language: (hit["language"] as string | undefined) ?? "en",
          format: "md",
          published: true,
          status: "published",
          visible: true,
          routable: true,
          isModule: false,
          order: 0,
          depth: 1,
          parentPath: null,
          taxonomy: {},
          mtime: 0,
          hash: "",
        };

        // Restore taxonomy from the flat `tags` array — best-effort.
        const tags = hit["tags"];
        if (Array.isArray(tags)) {
          page.taxonomy = { tag: tags as string[] };
        }

        // Restore custom facet fields (e.g. `subtype`) so callers can treat
        // results from this engine the same way as the built-in engine's
        // PageIndex.extra.
        if (typeof hit["subtype"] === "string") {
          page.extra = { subtype: hit["subtype"] };
        }

        const highlights = extractHighlightTerms(
          formatted as Record<string, string>,
        );

        return {
          page,
          score: (hit._rankingScore as number | undefined) ?? 1,
          excerpt,
          highlights,
        };
      });
    },

    // ── facetCounts ──────────────────────────────────────────────────────────

    async facetCounts(query: string, field: string): Promise<FacetCounts> {
      if (!query.trim()) return {};
      const response = await client.search({
        q: query,
        limit: 0,
        facets: [field],
      });
      return response.facetDistribution?.[field] ?? {};
    },

    // ── rebuild ──────────────────────────────────────────────────────────────

    async rebuild(newPages: PageIndex[]): Promise<void> {
      pages = newPages;
      await this.build();
    },

    // ── suggest ──────────────────────────────────────────────────────────────

    async suggest(prefix: string, limit = 10): Promise<string[]> {
      if (!prefix || prefix.length < 2) return [];

      const response = await client.search({
        q: prefix,
        limit,
        attributesToRetrieve: ["title"],
      });

      const seen = new Set<string>();
      for (const hit of response.hits) {
        const title = hit["title"] as string | undefined;
        if (title) seen.add(title);
        if (seen.size >= limit) break;
      }
      return [...seen];
    },
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

// Field names are only ever supplied by trusted config/route code (never
// directly from a request), but validate defensively before interpolating
// into a Meilisearch filter expression.
const SAFE_FIELD_RE = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;

/** Build a Meilisearch filter expression string from a {@link SearchFilter}. */
function meilisearchFilterExpr(filter: SearchFilter): string {
  if (!SAFE_FIELD_RE.test(filter.field)) {
    throw new Error(`Invalid search filter field: ${filter.field}`);
  }
  const escapedValue = filter.value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `${filter.field} = "${escapedValue}"`;
}

/** Extract highlighted terms from Meilisearch's _formatted object. */
function extractHighlightTerms(
  formatted: Record<string, string>,
): string[] {
  const terms = new Set<string>();
  const markRe = /<mark>(.*?)<\/mark>/gi;
  for (const val of Object.values(formatted)) {
    let m: RegExpExecArray | null;
    while ((m = markRe.exec(val)) !== null) {
      terms.add(m[1].toLowerCase());
    }
  }
  return [...terms];
}
