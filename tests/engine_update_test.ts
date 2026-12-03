/**
 * `update()` sends Meilisearch only what changed: deletes for pages that are
 * gone, one put for the changed ones; no listing, settings or full upload.
 */

import { assertEquals } from "@std/assert";
import type {
  InjectedSearchRecord,
  PageIndex,
  SearchChanges,
} from "@dune/plugin-api";
import { createMeilisearchEngine } from "../src/engine.ts";

interface Call {
  method: string;
  path: string;
  body: unknown;
}

async function withMeili(
  fn: (calls: Call[], fail: (on: boolean) => void) => Promise<void>,
) {
  const real = globalThis.fetch;
  const calls: Call[] = [];
  let failing = false;
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    calls.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (failing) return Promise.resolve(new Response("down", { status: 500 }));
    return Promise.resolve(
      Response.json({ taskUid: 1, results: [], total: 0 }),
    );
  }) as typeof fetch;
  try {
    await fn(calls, (on) => failing = on);
  } finally {
    globalThis.fetch = real;
  }
}

const page = (name: string, extra: Partial<PageIndex> = {}) =>
  ({
    sourcePath: `${name}/default.md`,
    route: `/${name}`,
    title: name,
    published: true,
    template: "default",
    language: "en",
    date: null,
    taxonomy: {},
    ...extra,
  }) as unknown as PageIndex;
const rec = (route: string): InjectedSearchRecord => ({
  route,
  title: route,
  body: "text",
});

function changes(
  pages: PageIndex[],
  c: Partial<Omit<SearchChanges, "injected">> & {
    injected?: Partial<SearchChanges["injected"]>;
  },
): SearchChanges {
  return {
    pages,
    upsert: [],
    remove: [],
    ...c,
    injected: { all: [], upsert: [], remove: [], ...c.injected },
  };
}

const engine = () =>
  createMeilisearchEngine({ url: "http://meili.test", index: "content" }, [], {
    loadText: (p) => Promise.resolve(`body of ${p.route}`),
  });

Deno.test("update: one put for the changed page, nothing else", async () => {
  await withMeili(async (calls) => {
    const a = page("a"), b = page("b");
    await engine().update!(changes([a, b], { upsert: [b] }));
    assertEquals(calls.map((c) => `${c.method} ${c.path}`), [
      "PUT /indexes/content/documents",
    ]);
    const docs = calls[0].body as { id: string; body: string }[];
    assertEquals(docs.map((d) => [d.id, d.body]), [["b", "body of /b"]]);
  });
});

Deno.test("update: removed and unpublished pages are deleted, then changed ones put", async () => {
  await withMeili(async (calls) => {
    const gone = page("gone"),
      hidden = page("hidden", { published: false }),
      c = page("c");
    await engine().update!(
      changes([hidden, c], { remove: [gone], upsert: [hidden, c] }),
    );
    assertEquals(calls.map((x) => `${x.method} ${x.path}`), [
      "POST /indexes/content/documents/delete-batch",
      "PUT /indexes/content/documents",
    ]);
    assertEquals((calls[0].body as string[]).sort(), ["gone", "hidden"]);
    assertEquals((calls[1].body as { id: string }[]).map((d) => d.id), ["c"]);
  });
});

Deno.test("update: a variant taken down leaves the document of the one still published", async () => {
  await withMeili(async (calls) => {
    // /x has an English and a German page and the stored document is the German one.
    // The German page is unpublished: the document has to become the English one.
    const en = page("x", { language: "en" });
    const de = page("x", { language: "de", published: false });
    await engine().update!(changes([en, de], { upsert: [de] }));
    assertEquals(calls.map((c) => `${c.method} ${c.path}`), [
      "PUT /indexes/content/documents",
    ]);
    const docs = calls[0].body as {
      id: string;
      language: string;
      body: string;
    }[];
    assertEquals(docs.map((d) => [d.id, d.language, d.body]), [[
      "x",
      "en",
      "body of /x",
    ]]);
  });
});

Deno.test("update: one variant edited puts all of them, the last in page order shows", async () => {
  await withMeili(async (calls) => {
    const en = page("x", { language: "en" }),
      de = page("x", { language: "de" });
    await engine().update!(changes([en, de], { upsert: [en] }));
    const docs = calls[0].body as { language: string }[];
    assertEquals(docs.map((d) => d.language), ["en", "de"]);
  });
});

Deno.test("update: the only page of a route removed deletes its document", async () => {
  await withMeili(async (calls) => {
    await engine().update!(changes([], { remove: [page("x")] }));
    assertEquals(calls.map((c) => `${c.method} ${c.path}`), [
      "POST /indexes/content/documents/delete-batch",
    ]);
    assertEquals(calls[0].body, ["x"]);
  });
});

Deno.test("update: a moved page loses its old document", async () => {
  await withMeili(async (calls) => {
    const before = page("old"),
      after = page("new", { sourcePath: before.sourcePath });
    await engine().update!(
      changes([after], { remove: [before], upsert: [after] }),
    );
    assertEquals(calls[0].path, "/indexes/content/documents/delete-batch");
    assertEquals(calls[0].body, ["old"]);
    assertEquals((calls[1].body as { id: string }[]).map((d) => d.id), ["new"]);
  });
});

Deno.test("update: injected records are put, and deleted when they go", async () => {
  await withMeili(async (calls) => {
    await engine().update!(
      changes([], {
        injected: {
          all: [rec("/pdf/2")],
          upsert: [rec("/pdf/2")],
          remove: [rec("/pdf/1")],
        },
      }),
    );
    assertEquals(calls[0].body, ["pdf_1"]);
    assertEquals((calls[1].body as { id: string }[]).map((d) => d.id), [
      "pdf_2",
    ]);
  });
});

Deno.test("update: batches of 500", async () => {
  await withMeili(async (calls) => {
    const many = Array.from({ length: 1200 }, (_, n) => page(`p${n}`));
    await engine().update!(changes(many, { upsert: many }));
    assertEquals(calls.map((c) => (c.body as unknown[]).length), [
      500,
      500,
      200,
    ]);
  });
});

Deno.test("update: a failing Meilisearch makes update() throw, so Dune rebuilds in full", async () => {
  await withMeili(async (_calls, fail) => {
    fail(true);
    let thrown = false;
    await engine().update!(changes([page("a")], { upsert: [page("a")] })).catch(
      () => thrown = true,
    );
    assertEquals(thrown, true);
  });
});
