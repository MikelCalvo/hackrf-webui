import { randomUUID } from "node:crypto";
import path from "node:path";
import { expect, test } from "@playwright/test";
import Database from "better-sqlite3";
import { emptySigintFilterOptions } from "../../src/lib/sigint-filters";

const configuredLocation = {
  version: 2,
  configured: true,
  sourceMode: "catalog",
  gpsdFallbackMode: "catalog",
  catalogScope: {
    regionId: null,
    regionName: null,
    countryId: null,
    countryCode: null,
    countryName: null,
    cityId: null,
    cityName: null,
    latitude: null,
    longitude: null,
  },
  mapPin: null,
  updatedAt: "2026-08-11T00:00:00.000Z",
};

const filterOptions = emptySigintFilterOptions();
const captureSummary = {
  id: "review-layout-capture",
  activityEventId: null,
  module: "pmr",
  reason: "activity",
  status: "completed",
  mode: "scan",
  burstEventId: null,
  startedAt: "2026-08-11T00:00:00.000Z",
  endedAt: "2026-08-11T00:00:03.000Z",
  durationMs: 3000,
  freqMhz: 446.01875,
  label: "PMR446 CH2",
  locationLabel: "Bilbao, ES",
  cityName: "Bilbao",
  countryName: "Spain",
  countryCode: "ES",
  resolvedLatitude: 43.263,
  resolvedLongitude: -2.935,
  locationSource: "catalog",
  locationSourceDetail: "Catalog",
  deviceLabel: "HackRF Simulator",
  deviceSerial: "[redacted]",
  sampleRate: 2000000,
  bandwidth: 200000,
  lna: 16,
  vga: 20,
  ampEnabled: false,
  demodMode: "fm",
  audioGain: 1,
  squelch: 0.01,
  rmsAvg: 0.1,
  rmsPeak: 0.2,
  rfPeak: 0.3,
  tagCount: 0,
  transcriptCount: 0,
  rawIqCapture: null,
  audioCapture: null,
  analysisJobCount: 0,
  transcriptPreview: null,
  morseSummary: null,
  analysisSummary: {
    status: "none",
    engine: null,
    isCurrentEngine: false,
    model: null,
    classification: null,
    subclass: null,
    confidence: null,
    errorText: null,
    updatedAt: null,
    audioSeconds: null,
    rms: null,
    sceneLabel: null,
    sceneConfidence: null,
    voiceDetected: null,
    voiceConfidence: null,
    voiceRatio: null,
    voiceSeconds: null,
    voiceDetector: null,
    transcriptAccepted: null,
    transcriptConfidence: null,
    transcriptLanguage: null,
    transcriptLanguageConfidence: null,
    explanation: null,
    topLabels: [],
  },
  reviewStatus: "pending",
  reviewPriority: "normal",
  reviewNotes: "",
  reviewedAt: null,
};

test("SIGINT review decisions float over the recording queue without a submit button", async ({ page }) => {
  const patchPayloads: Array<{ status: string; priority: string; notes: string }> = [];
  let delayFirstPatch = false;
  let releaseFirstPatch: (() => void) | null = null;
  await page.addInitScript((location) => {
    window.localStorage.setItem("hackrf-webui.location.v2", JSON.stringify(location));
  }, configuredLocation);
  await page.route("**/api/sigint/captures?**", async (route) => {
    await route.fulfill({
      json: {
        items: [{ captureSessionId: captureSummary.id, ...captureSummary }],
        counts: { total: 1, pending: 1, kept: 0, discarded: 0, flagged: 0, withAudio: 0, withRawIq: 0 },
        pagination: { offset: 0, limit: 50, hasMore: false },
        filterOptions,
      },
    });
  });
  let savedReview: { status: string; priority: string; notes: string } | undefined;
  await page.route("**/api/sigint/captures/review-layout-capture", async (route) => {
    if (route.request().method() === "PATCH") {
      const update = route.request().postDataJSON() as { status: string; priority: string; notes: string };
      patchPayloads.push(update);
      if (delayFirstPatch && patchPayloads.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstPatch = resolve;
        });
      }
      savedReview = update;
      await route.fulfill({ json: {
        ...captureSummary,
        reviewStatus: update.status,
        reviewPriority: update.priority,
        reviewNotes: update.notes,
        reviewedAt: "2026-08-11T00:01:00.000Z",
        metadata: null,
        location: null,
        tags: [],
        transcripts: [],
        analysisJobs: [],
      } });
      return;
    }
    await route.fulfill({ json: {
      ...captureSummary, reviewStatus: savedReview?.status ?? captureSummary.reviewStatus,
      reviewPriority: savedReview?.priority ?? captureSummary.reviewPriority,
      reviewNotes: savedReview?.notes ?? captureSummary.reviewNotes,
      metadata: null, location: null, tags: [], transcripts: [], analysisJobs: [],
    } });
  });

  await page.goto("/sigint");
  const reviewBar = page.getByTestId("sigint-capture-queue-review-bar");
  await expect(reviewBar).toBeVisible();
  await expect(reviewBar.getByLabel("Review decision: pending")).toBeVisible();
  await expect(reviewBar.getByRole("button", { name: /save review/i })).toHaveCount(0);
  await expect(page.getByTestId("sigint-evidence-detail").getByLabel("Review decision: pending")).toHaveCount(0);

  const notes = page.getByLabel("Analyst notes");
  await notes.fill("Confirmed voice traffic");
  await expect(page.getByText("Unsaved changes")).toBeVisible();
  await page.waitForRequest((request) => request.method() === "PATCH" && request.url().endsWith("/review-layout-capture") && request.postDataJSON().notes === "Confirmed voice traffic");
  await expect(page.getByText("Notes saved")).toBeVisible();

  delayFirstPatch = true;
  patchPayloads.length = 0;
  await notes.fill("Race-safe note");
  await page.waitForRequest((request) => request.method() === "PATCH" && request.url().endsWith("/review-layout-capture") && request.postDataJSON().notes === "Race-safe note");
  await reviewBar.getByLabel("Review decision: flagged").click();
  const priorityClick = reviewBar.getByLabel("Review priority: high").click();
  const release = releaseFirstPatch as (() => void) | null;
  if (!release) throw new Error("Expected delayed note request.");
  release();
  await priorityClick;
  await expect.poll(() => patchPayloads.at(-1)).toMatchObject({ status: "flagged", priority: "high", notes: "Race-safe note" });
  await expect(page.getByLabel("Analyst notes")).toHaveValue("Race-safe note");
  delayFirstPatch = false;

  await expect(page.getByLabel("Collapse filters")).toBeVisible();
  await page.getByLabel("Collapse filters").click();
  await expect(page.getByLabel("Expand filters")).toBeVisible();
  await page.getByLabel("Expand filters").click();
  await expect(page.getByRole("button", { name: /unreviewed voice/i })).toBeVisible();
  await page.getByRole("button", { name: /unreviewed voice/i }).click();
  await page.getByRole("button", { name: "Save current" }).click();
  await page.getByLabel("Saved view name").fill("Pending PMR");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Pending PMR", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Pending PMR", exact: true }).click();
  await expect(page.getByRole("button", { name: "Pending review" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: /All AI/ }).click();

  await page.getByLabel("Collapse evidence detail").click();
  await expect(page.getByLabel("Expand evidence detail")).toBeVisible();
  await page.getByLabel("Expand evidence detail").click();
  await expect(page.getByLabel("Analyst notes")).toHaveValue("Race-safe note");

  const keptRequest = page.waitForRequest((request) => request.method() === "PATCH" && request.url().endsWith("/review-layout-capture") && request.postDataJSON().status === "kept");
  await reviewBar.getByLabel("Review decision: kept").click();
  await expect.poll(() => patchPayloads.at(-1), { timeout: 2_500 }).toMatchObject({ status: "kept", priority: "high" });
  expect((await keptRequest).postDataJSON()).toMatchObject({ status: "kept", priority: "high" });
  await expect(reviewBar.getByText("Review saved")).toBeVisible();

  const discardedRequest = page.waitForRequest((request) => request.method() === "PATCH" && request.url().endsWith("/review-layout-capture"));
  await reviewBar.getByLabel("Review decision: discarded").click();
  expect((await discardedRequest).postDataJSON()).toMatchObject({ status: "discarded", priority: "normal" });
});

test("SIGINT saves a new decision even when immediately switching captures", async ({ page }) => {
  const second = { ...captureSummary, id: "second", label: "Second recording" };
  const reviews = new Map<string, { status: string; priority: string; notes: string }>();
  await page.addInitScript((location) => {
    window.localStorage.setItem("hackrf-webui.location.v2", JSON.stringify(location));
  }, configuredLocation);
  await page.route("**/api/sigint/captures?**", (route) => route.fulfill({ json: {
    items: [captureSummary, second],
    counts: { total: 2, pending: 2, kept: 0, discarded: 0, flagged: 0, withAudio: 0, withRawIq: 0 },
    pagination: { offset: 0, limit: 50, hasMore: false },
    filterOptions,
  } }));
  await page.route(/\/api\/sigint\/captures\/(review-layout-capture|second)$/, async (route) => {
    const item = route.request().url().endsWith("/second") ? second : captureSummary;
    if (route.request().method() === "PATCH") reviews.set(item.id, route.request().postDataJSON());
    const review = reviews.get(item.id);
    await route.fulfill({ json: {
      ...item, reviewStatus: review?.status ?? item.reviewStatus,
      reviewPriority: review?.priority ?? item.reviewPriority, reviewNotes: review?.notes ?? item.reviewNotes,
      metadata: null, location: null, tags: [], transcripts: [], analysisJobs: [],
    } });
  });
  await page.goto("/sigint");
  const notes = page.getByLabel("Analyst notes");
  const review = page.getByTestId("sigint-capture-queue-review-bar");
  await notes.fill("Note belonging to the first recording");
  await review.getByLabel("Review decision: flagged").click();
  await page.getByRole("button", { name: /Second recording/ }).click();
  await expect(page.getByRole("heading", { name: "Second recording" })).toBeVisible();
  await expect(notes).toHaveValue("");
  await expect.poll(() => reviews.get(captureSummary.id), { timeout: 2_500 }).toMatchObject({
    status: "flagged", priority: "normal", notes: "Note belonging to the first recording",
  });
  expect(reviews.has(second.id)).toBe(false);
  await notes.fill("Note belonging to the second recording");
  await page.getByRole("button", { name: /PMR446 CH2/ }).click();
  await expect(notes).toHaveValue("Note belonging to the first recording");
  await expect.poll(() => reviews.get(second.id)).toMatchObject({ status: "pending", notes: "Note belonging to the second recording" });
});

test("SIGINT refreshes idle archive without losing selection, draft, or scroll", async ({ page }) => {
  let incoming = false;
  const items = [captureSummary, ...Array.from({ length: 30 }, (_, i) => ({
    ...captureSummary, id: `recording-${i}`, label: `Recording ${i}`,
  }))];
  await page.addInitScript((location) => {
    window.localStorage.setItem("hackrf-webui.location.v2", JSON.stringify(location));
  }, configuredLocation);
  await page.route("**/api/sigint/captures?**", (route) => {
    const visible = incoming ? [{ ...captureSummary, id: "incoming", label: "Incoming recording" }, ...items] : items;
    return route.fulfill({ json: {
      items: visible,
      counts: { total: visible.length, pending: visible.length, kept: 0, discarded: 0, flagged: 0, withAudio: 0, withRawIq: 0 },
      pagination: { offset: 0, limit: 50, hasMore: false },
      filterOptions,
    } });
  });
  await page.route(/\/api\/sigint\/captures\/[^/?]+$/, async (route) => {
    const item = items.find((entry) => route.request().url().endsWith(`/${entry.id}`));
    if (route.request().method() === "PATCH") {
      await route.fulfill({ status: 503, json: { message: "Temporary review failure" } });
      return;
    }
    await route.fulfill({ json: { ...item, metadata: null, location: null, tags: [], transcripts: [], analysisJobs: [] } });
  });
  await page.goto("/sigint");
  const target = page.getByRole("button", { name: /Recording 16/ });
  await target.click();
  const notes = page.getByLabel("Analyst notes");
  await notes.fill("Keep my draft after a failed save");
  await expect(page.getByText("Temporary review failure", { exact: true }).last()).toBeVisible();
  const before = await target.boundingBox();
  expect(before).not.toBeNull();
  incoming = true;
  await expect(page.getByRole("button", { name: /Incoming recording/ })).toBeVisible({ timeout: 8_000 });
  await expect(page.getByRole("heading", { name: "Recording 16" })).toBeVisible();
  await expect(notes).toHaveValue("Keep my draft after a failed save");
  await expect.poll(async () => Math.abs((await target.boundingBox())!.y - before!.y)).toBeLessThan(3);
});

test("SIGINT pages search results using the archive total", async ({ page }) => {
  const queries: Array<{ q: string | null; offset: number }> = [];
  await page.addInitScript((location) => {
    window.localStorage.setItem("hackrf-webui.location.v2", JSON.stringify(location));
  }, configuredLocation);
  await page.route("**/api/sigint/captures?**", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const offset = Number(params.get("offset") ?? 0);
    queries.push({ q: params.get("q"), offset });
    const limit = Number(params.get("limit"));
    return route.fulfill({ json: {
      items: [{ ...captureSummary, id: `page-${offset}`, label: `Archive page ${offset}` }],
      counts: { total: limit + 1, pending: limit + 1, kept: 0, discarded: 0, flagged: 0, withAudio: 0, withRawIq: 0 },
      pagination: { offset, limit, hasMore: offset === 0 },
      filterOptions,
    } });
  });
  await page.route(/\/api\/sigint\/captures\/page-(\d+)$/, (route) => {
    const id = route.request().url().split("/").at(-1);
    return route.fulfill({ json: { ...captureSummary, id, label: `Archive page ${id?.slice(5)}`, metadata: null, location: null, tags: [], transcripts: [], analysisJobs: [] } });
  });
  await page.goto("/sigint");
  const queue = page.getByTestId("sigint-capture-queue");
  await expect(queue.getByRole("button", { name: /Archive page 0/ })).toBeVisible();
  await queue.getByRole("button", { name: "Next page" }).click({ timeout: 2_500 });
  await expect.poll(() => queries.at(-1)?.offset ?? 0).toBeGreaterThan(0);
  const next = queries.at(-1)!.offset;
  await expect(queue.getByRole("button", { name: new RegExp(`Archive page ${next}`) })).toBeVisible();
  await page.getByLabel("Search all SIGINT evidence text").fill("old beacon");
  await expect.poll(() => queries.at(-1)).toEqual({ q: "old beacon", offset: 0 });
  await expect(queue.getByRole("button", { name: /Archive page 0/ })).toBeVisible();
});

test("SIGINT finds an old capture and persists Kept before setting priority", async ({ page }) => {
  const prefix = `review-${randomUUID()}`;
  const sqlite = new Database(path.join(process.cwd(), ".hermes", "e2e", "app.sqlite"), { fileMustExist: true });
  const oldId = `${prefix}-old`;
  try {
    const add = sqlite.prepare(`INSERT INTO capture_sessions
      (id, module, reason, status, started_at_ms, created_at_ms, updated_at_ms, metadata_json)
      VALUES (?, 'pmr', 'activity', 'completed', ?, 0, 0, ?)`);
    sqlite.transaction(() => {
      add.run(oldId, 1, JSON.stringify({ label: `${prefix} historic beacon` }));
      for (let i = 0; i < 810; i++) add.run(`${prefix}-${i}`, 1000 + i, null);
    })();
    await page.addInitScript((location) => {
      window.localStorage.setItem("hackrf-webui.location.v2", JSON.stringify(location));
    }, configuredLocation);
    await page.goto("/sigint");
    await page.getByLabel("Search all SIGINT evidence text").fill(`${prefix} historic beacon`);
    const review = page.getByTestId("sigint-capture-queue-review-bar");
    await expect(page.getByRole("heading", { name: `${prefix} historic beacon` })).toBeVisible();
    await review.getByLabel("Review decision: kept").click();
    await expect(review.getByText("Review saved")).toBeVisible();
    const saved = sqlite.prepare("SELECT status, priority FROM capture_reviews WHERE capture_session_id = ?");
    expect(saved.get(oldId)).toEqual({ status: "kept", priority: "normal" });

    await page.reload();
    await page.getByRole("button", { name: "Kept evidence" }).click();
    await page.getByLabel("Search all SIGINT evidence text").fill(`${prefix} historic beacon`);
    await expect(review.getByLabel("Review decision: kept")).toHaveAttribute("aria-pressed", "true");
    await review.getByLabel("Review priority: high").click();
    await expect(review.getByText("Review saved")).toBeVisible();
    expect(saved.get(oldId)).toEqual({ status: "kept", priority: "high" });
  } finally {
    sqlite.prepare("DELETE FROM capture_reviews WHERE capture_session_id = ?").run(oldId);
    sqlite.prepare("DELETE FROM capture_sessions WHERE id GLOB ?").run(`${prefix}-*`);
    sqlite.close();
  }
});

for (const viewport of [{ width: 390, height: 844 }, { width: 1024, height: 768 }, { width: 390, height: 625 }]) {
test(`SIGINT keeps drawers and review labels usable at ${viewport.width}×${viewport.height}`, async ({ page }) => {
  await page.addInitScript((location) => {
    window.localStorage.setItem("hackrf-webui.location.v2", JSON.stringify(location));
    window.localStorage.removeItem("hackrf-webui.sigint-layout.v1");
  }, configuredLocation);
  await page.route("**/api/sigint/captures?**", async (route) => {
    await route.fulfill({
      json: {
        items: [{ captureSessionId: captureSummary.id, ...captureSummary }],
        counts: { total: 1, pending: 1, kept: 0, discarded: 0, flagged: 0, withAudio: 0, withRawIq: 0 },
        pagination: { offset: 0, limit: 50, hasMore: false },
        filterOptions,
      },
    });
  });
  await page.route("**/api/sigint/captures/review-layout-capture", async (route) => {
    await route.fulfill({ json: { ...captureSummary, metadata: null, location: null, tags: [], transcripts: [], analysisJobs: [] } });
  });

  await page.setViewportSize(viewport);
  await page.goto("/sigint");

  const queue = page.getByTestId("sigint-capture-queue");
  await expect(queue).toBeVisible();
  const queueBox = await queue.boundingBox();
  expect(queueBox).not.toBeNull();
  expect(queueBox!.x).toBeLessThan(120);
  expect(queueBox!.width).toBeGreaterThan(240);
  await expect(page.getByTestId("sigint-filter-panel")).toBeHidden();
  await expect(page.getByTestId("sigint-evidence-detail")).toBeHidden();
  const review = page.getByTestId("sigint-capture-queue-review-bar");
  await expect(review).toBeVisible();
  const buttons = review.getByRole("button");
  for (const button of await buttons.all()) {
    const fits = await button.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const text = range.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return text.left >= box.left + 2 && text.right <= box.right - 2 && box.bottom <= innerHeight;
    });
    expect(fits, await button.getAttribute("aria-label") ?? "review button").toBe(true);
  }
  await expect(queue.getByRole("button", { name: /PMR446 CH2/ })).toBeInViewport({ ratio: 1 });

  await page.getByLabel("Open filters").click();
  await expect(page.getByTestId("sigint-filter-panel")).toBeVisible();
  await page.getByLabel("Close filters").click();
  await expect(page.getByTestId("sigint-filter-panel")).toBeHidden();

  await page.getByLabel("Open evidence detail").click();
  await expect(page.getByTestId("sigint-evidence-detail")).toBeVisible();
  const detailBox = await page.getByTestId("sigint-evidence-detail").boundingBox();
  expect(detailBox).not.toBeNull();
  expect(detailBox!.x).toBeGreaterThanOrEqual(0);
  expect(detailBox!.x + detailBox!.width).toBeLessThanOrEqual(viewport.width);
  expect(detailBox!.y + detailBox!.height).toBeLessThanOrEqual(viewport.height);
  await page.getByLabel("Analyst notes").fill("Visible on short screens");
});
}
