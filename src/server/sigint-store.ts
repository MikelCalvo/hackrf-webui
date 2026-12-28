import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";

import type {
  SigintAnalysisSummary,
  SigintCaptureDetail,
  SigintCaptureListFilters,
  SigintCaptureListResponse,
  SigintCaptureSummary,
  SigintMorseSummary,
  SigintReviewPriority,
  SigintReviewStatus,
  SigintReviewUpdateInput,
  SigintTranscriptPreview,
  SigintTrackKind,
  SigintTrackSummaryResponse,
} from "@/lib/sigint";
import { emptySigintFilterOptions } from "@/lib/sigint-filters";
import { AUDIO_ANALYSIS_ENGINE } from "@/server/analysis-worker";
import { appDb, sqliteDb } from "@/server/db/client";
import {
  activityEvents,
  burstEvents,
  analysisFindings,
  analysisJobs,
  captureFiles,
  captureReviews,
  captureSessions,
  captureTags,
  captureTranscripts,
} from "@/server/db/schema";
import { captureAbsolutePath } from "@/server/storage";

type JsonRecord = Record<string, unknown>;

function parseJsonRecord(value: string | null): JsonRecord | null {
  if (!value) {
    return null;
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonRecord)
      : null;
  } catch {
    return null;
  }
}

function toIso(value: number | null | undefined): string | null {
  return typeof value === "number" && Number.isFinite(value)
    ? new Date(value).toISOString()
    : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function integerOrZero(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function nestedRecord(record: JsonRecord | null, key: string): JsonRecord | null {
  const value = record?.[key];
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
}

function parseTranscriptPreview(row: typeof captureTranscripts.$inferSelect | null): SigintTranscriptPreview | null {
  if (!row) return null;
  const segments = parseJsonRecord(row.segmentsJson);
  return {
    engine: row.engine,
    language: row.language,
    text: row.text,
    rawMorse: stringOrNull(segments?.rawMorse),
    confidence: numberOrNull(segments?.confidence),
  };
}

function parseMorseSummary(
  jobs: Array<typeof analysisJobs.$inferSelect>,
  findingsByJobId: Map<string, Array<typeof analysisFindings.$inferSelect>>,
): SigintMorseSummary | null {
  const candidates = jobs.flatMap((job) =>
    (findingsByJobId.get(job.id) ?? [])
      .filter((finding) => finding.kind === "morse_decode")
      .map((finding) => ({ job, finding })),
  ).sort((left, right) => right.job.createdAtMs - left.job.createdAtMs);
  const active = candidates[0];
  if (!active) return null;

  const data = parseJsonRecord(active.finding.dataJson);
  const frequency = nestedRecord(data, "frequency");
  const timing = nestedRecord(data, "timing");
  const signal = nestedRecord(data, "signal");
  const confidence = nestedRecord(data, "confidence");
  const identifier = nestedRecord(data, "identifier");
  const catalogData = nestedRecord(data, "catalog");
  const frontEnd = stringOrNull(data?.frontEnd);

  return {
    engine: active.job.engine,
    status: active.job.status,
    decodedText: stringOrNull(data?.decodedText) ?? "",
    rawMorse: typeof data?.rawMorse === "string" ? data.rawMorse : "",
    confidence: active.finding.score ?? numberOrNull(confidence?.overall),
    unresolvedCount: integerOrZero(confidence?.unresolvedCount),
    frontEnd: frontEnd === "cw_carrier" || frontEnd === "am_tone" || frontEnd === "audio_tone"
      ? frontEnd
      : null,
    toneHz: numberOrNull(data?.toneHz),
    wordsPerMinute: numberOrNull(timing?.wordsPerMinute),
    dotMs: numberOrNull(timing?.dotMs),
    snrDb: numberOrNull(signal?.snrDb),
    noiseFloorDb: numberOrNull(signal?.noiseFloorDb),
    tunedFrequencyHz: numberOrNull(frequency?.tunedHz),
    detectedFrequencyHz: numberOrNull(frequency?.detectedHz),
    frequencyOffsetHz: numberOrNull(frequency?.offsetHz),
    expectedIdentifier: stringOrNull(identifier?.expected),
    identifierMatch: booleanOrNull(identifier?.match),
    catalog: catalogData ? {
      source: stringOrNull(catalogData.source) ?? "unknown",
      recordId: stringOrNull(catalogData.recordId),
      version: stringOrNull(catalogData.version),
    } : null,
    updatedAt: toIso(active.job.endedAtMs ?? active.job.startedAtMs ?? active.job.createdAtMs),
  };
}

function normalizeReviewStatus(value: string | null | undefined): SigintReviewStatus {
  return value === "kept" || value === "discarded" || value === "flagged" ? value : "pending";
}

function normalizeReviewPriority(value: string | null | undefined): SigintReviewPriority {
  return value === "high" ? "high" : "normal";
}

function normalizeAnalysisStatus(value: string | null | undefined): SigintAnalysisSummary["status"] {
  return value === "queued" || value === "running" || value === "completed" || value === "failed"
    ? value
    : "none";
}

function emptyAnalysisSummary(): SigintAnalysisSummary {
  return {
    status: "none",
    engine: null,
    isCurrentEngine: null,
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
  };
}

function parseAnalysisSummary(
  jobs: Array<typeof analysisJobs.$inferSelect>,
  findingsByJobId: Map<string, Array<typeof analysisFindings.$inferSelect>>,
): SigintAnalysisSummary {
  const audioJobs = jobs.filter((row) =>
    row.engine === AUDIO_ANALYSIS_ENGINE || row.engine === "yamnet-litert" || row.engine === "yamnet-vad",
  );
  if (audioJobs.length === 0) {
    return emptyAnalysisSummary();
  }

  const latestJob = [...audioJobs].sort((left, right) => right.createdAtMs - left.createdAtMs)[0];
  const summary: SigintAnalysisSummary = {
    ...emptyAnalysisSummary(),
    status: "none",
    engine: null,
    isCurrentEngine: null,
  };

  const preferredJob = [...audioJobs]
    .filter((row) => row.engine === AUDIO_ANALYSIS_ENGINE)
    .sort((left, right) => right.createdAtMs - left.createdAtMs)[0];
  const activeJob = preferredJob ?? latestJob;

  summary.status = normalizeAnalysisStatus(activeJob.status);
  summary.engine = activeJob.engine;
  summary.isCurrentEngine = activeJob.engine === AUDIO_ANALYSIS_ENGINE;
  summary.errorText = activeJob.errorText ?? null;
  summary.updatedAt = toIso(activeJob.endedAtMs ?? activeJob.startedAtMs ?? activeJob.createdAtMs);

  if (summary.status !== "completed") {
    return summary;
  }

  const findings = findingsByJobId.get(activeJob.id) ?? [];
  const classification = findings.find((row) => row.kind === "classification") ?? null;
  const classificationData = classification ? parseJsonRecord(classification.dataJson) : null;
  const broadClass = stringOrNull(classificationData?.class);

  summary.classification =
    broadClass === "speech" || broadClass === "noise" || broadClass === "unknown"
      ? broadClass
      : null;
  summary.subclass = stringOrNull(classificationData?.subclass);
  summary.confidence = classification?.score ?? numberOrNull(classificationData?.confidence);
  summary.model = stringOrNull(classificationData?.model);
  summary.audioSeconds = numberOrNull(classificationData?.audioSeconds);
  summary.rms = numberOrNull(classificationData?.rms);
  summary.sceneLabel = stringOrNull(classificationData?.sceneLabel);
  summary.sceneConfidence = numberOrNull(classificationData?.sceneConfidence);
  summary.voiceDetected = booleanOrNull(classificationData?.voiceDetected);
  summary.voiceConfidence = numberOrNull(classificationData?.voiceConfidence);
  summary.voiceRatio = numberOrNull(classificationData?.voiceRatio);
  summary.voiceSeconds = numberOrNull(classificationData?.voiceSeconds);
  summary.voiceDetector = stringOrNull(classificationData?.voiceDetector);
  summary.transcriptAccepted = booleanOrNull(classificationData?.transcriptAccepted);
  summary.transcriptConfidence = numberOrNull(classificationData?.transcriptConfidence);
  summary.transcriptLanguage = stringOrNull(classificationData?.transcriptLanguage);
  summary.transcriptLanguageConfidence = numberOrNull(classificationData?.transcriptLanguageConfidence);
  summary.explanation = stringOrNull(classificationData?.explanation);
  summary.topLabels = findings
    .filter((row) => row.kind === "top_label")
    .map((row) => ({
      label: stringOrNull(parseJsonRecord(row.dataJson)?.label) ?? "Unknown",
      score: row.score ?? 0,
    }))
    .sort((left, right) => right.score - left.score)
    .slice(0, 5);

  return summary;
}

function buildLocationSummary(
  locationRecord: JsonRecord | null,
  fallbackEvent: typeof activityEvents.$inferSelect | null,
): {
  label: string;
  source: string | null;
  sourceDetail: string | null;
  cityName: string | null;
  countryName: string | null;
  countryCode: string | null;
  latitude: number | null;
  longitude: number | null;
} {
  const catalogScope =
    locationRecord && typeof locationRecord.catalogScope === "object" && locationRecord.catalogScope
      ? (locationRecord.catalogScope as JsonRecord)
      : null;
  const resolvedPosition =
    locationRecord && typeof locationRecord.resolvedPosition === "object" && locationRecord.resolvedPosition
      ? (locationRecord.resolvedPosition as JsonRecord)
      : null;

  const cityName = stringOrNull(catalogScope?.cityName);
  const countryName = stringOrNull(catalogScope?.countryName);
  const countryCode = stringOrNull(catalogScope?.countryCode);
  const source = stringOrNull(locationRecord?.sourceMode)
    ?? stringOrNull(fallbackEvent?.locationSource ?? null);
  const sourceDetail = stringOrNull(locationRecord?.sourceDetail);
  const latitude = numberOrNull(resolvedPosition?.latitude)
    ?? numberOrNull(locationRecord?.locationLatitude)
    ?? fallbackEvent?.locationLatitude
    ?? null;
  const longitude = numberOrNull(resolvedPosition?.longitude)
    ?? numberOrNull(locationRecord?.locationLongitude)
    ?? fallbackEvent?.locationLongitude
    ?? null;

  let label = "No location context";
  if (cityName) {
    label = countryCode ? `${cityName}, ${countryCode}` : cityName;
  } else if (countryName) {
    label = countryName;
  } else if (latitude !== null && longitude !== null) {
    label = `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
  } else if (sourceDetail) {
    label = sourceDetail;
  }

  return {
    label,
    source,
    sourceDetail,
    cityName,
    countryName,
    countryCode,
    latitude,
    longitude,
  };
}

function buildCaptureFileSummary(row: typeof captureFiles.$inferSelect | null) {
  if (!row || !captureAbsolutePath(row.relativePath)) {
    return null;
  }

  return {
    id: row.id,
    kind: row.kind === "raw_iq" ? "raw_iq" : "audio",
    format: row.format,
    relativePath: row.relativePath,
    url: `/api/capture-files/${row.id}`,
  } as const;
}

function buildCaptureSummary(
  session: typeof captureSessions.$inferSelect,
  options: {
    burst: typeof burstEvents.$inferSelect | null;
    event: typeof activityEvents.$inferSelect | null;
    review: typeof captureReviews.$inferSelect | null;
    audioFile: typeof captureFiles.$inferSelect | null;
    rawIqFile: typeof captureFiles.$inferSelect | null;
    tagCount: number;
    transcriptCount: number;
    analysisJobCount: number;
    analysisSummary: SigintAnalysisSummary;
    transcriptPreview: SigintTranscriptPreview | null;
    morseSummary: SigintMorseSummary | null;
  },
): SigintCaptureSummary {
  const sessionMetadata = parseJsonRecord(session.metadataJson);
  const burstMetadata = options.burst ? parseJsonRecord(options.burst.metadataJson) : null;
  const locationRecord = parseJsonRecord(session.locationJson)
    ?? (options.burst ? parseJsonRecord(options.burst.locationJson) : null);
  const location = buildLocationSummary(locationRecord, options.event);
  const rf =
    sessionMetadata && typeof sessionMetadata.rf === "object" && sessionMetadata.rf
      ? (sessionMetadata.rf as JsonRecord)
      : null;

  return {
    id: session.id,
    activityEventId: session.activityEventId ?? null,
    burstEventId: session.burstEventId ?? null,
    module: session.module as SigintCaptureSummary["module"],
    mode:
      options.burst?.mode === "scan" || options.burst?.mode === "manual"
        ? options.burst.mode
        : options.event?.mode === "scan" || options.event?.mode === "manual"
          ? options.event.mode
        : session.reason === "scan-hit"
          ? "scan"
          : "manual",
    reason: session.reason,
    label:
      options.burst?.label
      ?? options.event?.label
      ?? stringOrNull((burstMetadata?.channel as JsonRecord | undefined)?.label)
      ?? stringOrNull(sessionMetadata?.label)
      ?? `${session.module.toUpperCase()} capture`,
    freqMhz:
      (options.burst?.freqHz ?? session.freqHz) === null
        ? null
        : (options.burst?.freqHz ?? session.freqHz ?? 0) / 1_000_000,
    demodMode:
      ((options.burst?.demodMode ?? session.demodMode) as SigintCaptureSummary["demodMode"]) ?? null,
    startedAt: new Date(session.startedAtMs).toISOString(),
    savedAtMs: session.createdAtMs,
    endedAt: toIso(session.endedAtMs),
    durationMs:
      session.endedAtMs !== null
        ? Math.max(0, session.endedAtMs - session.startedAtMs)
        : options.burst?.durationMs ?? options.event?.durationMs ?? null,
    reviewStatus: normalizeReviewStatus(options.review?.status),
    reviewPriority: normalizeReviewPriority(options.review?.priority),
    reviewNotes: options.review?.notes ?? "",
    reviewedAt: toIso(options.review?.reviewedAtMs),
    locationLabel: location.label,
    locationSource: location.source,
    locationSourceDetail: location.sourceDetail,
    cityName: location.cityName,
    countryName: location.countryName,
    countryCode: location.countryCode,
    resolvedLatitude: location.latitude,
    resolvedLongitude: location.longitude,
    deviceLabel:
      session.deviceLabel
      ?? options.burst?.deviceLabel
      ?? stringOrNull((sessionMetadata?.device as JsonRecord | undefined)?.label)
      ?? null,
    deviceSerial:
      session.deviceSerial
      ?? options.burst?.deviceSerial
      ?? stringOrNull((sessionMetadata?.device as JsonRecord | undefined)?.serial)
      ?? null,
    rmsAvg: options.burst?.rmsAvg ?? options.event?.rmsAvg ?? null,
    rmsPeak: options.burst?.rmsPeak ?? options.event?.rmsPeak ?? null,
    rfPeak: options.burst?.rfPeak ?? options.event?.rfPeak ?? null,
    squelch: numberOrNull(rf?.squelch) ?? options.burst?.squelch ?? options.event?.squelch ?? null,
    lna: numberOrNull(rf?.lna),
    vga: numberOrNull(rf?.vga),
    audioGain: numberOrNull(rf?.audioGain),
    audioCapture: buildCaptureFileSummary(options.audioFile),
    rawIqCapture: buildCaptureFileSummary(options.rawIqFile),
    tagCount: options.tagCount,
    transcriptCount: options.transcriptCount,
    analysisJobCount: options.analysisJobCount,
    analysisSummary: options.analysisSummary,
    transcriptPreview: options.transcriptPreview,
    morseSummary: options.morseSummary,
  };
}

function buildCaptureSearchText(item: SigintCaptureSummary): string {
  return [
    item.id,
    item.label,
    item.reviewNotes,
    item.module,
    item.reason,
    item.locationLabel,
    item.cityName,
    item.countryName,
    item.countryCode,
    item.deviceLabel,
    item.deviceSerial,
    item.freqMhz === null ? null : item.freqMhz.toFixed(5),
    item.transcriptPreview?.text,
    item.transcriptPreview?.rawMorse,
    item.transcriptPreview?.engine,
    item.morseSummary?.decodedText,
    item.morseSummary?.rawMorse,
    item.morseSummary?.expectedIdentifier,
    item.morseSummary?.catalog?.source,
    item.morseSummary?.catalog?.recordId,
    item.morseSummary?.catalog?.version,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function loadCaptureContext(
  sessions: Array<typeof captureSessions.$inferSelect>,
  query = "",
): {
  burstsById: Map<string, typeof burstEvents.$inferSelect>;
  eventsById: Map<string, typeof activityEvents.$inferSelect>;
  reviewBySessionId: Map<string, typeof captureReviews.$inferSelect>;
  audioBySessionId: Map<string, typeof captureFiles.$inferSelect>;
  rawIqBySessionId: Map<string, typeof captureFiles.$inferSelect>;
  tagCountBySessionId: Map<string, number>;
  transcriptCountBySessionId: Map<string, number>;
  transcriptPreviewBySessionId: Map<string, SigintTranscriptPreview>;
  matchingTranscriptIds: Set<string>;
  analysisJobCountBySessionId: Map<string, number>;
  analysisSummaryBySessionId: Map<string, SigintAnalysisSummary>;
  morseSummaryBySessionId: Map<string, SigintMorseSummary>;
} {
  const sessionIds = sessions.map((session) => session.id);
  const burstIds = sessions
    .map((session) => session.burstEventId)
    .filter((value): value is string => Boolean(value));
  const eventIds = sessions
    .map((session) => session.activityEventId)
    .filter((value): value is string => Boolean(value));

  const bursts = burstIds.length > 0
    ? appDb.select().from(burstEvents).where(inArray(burstEvents.id, burstIds)).all()
    : [];
  const events = eventIds.length > 0
    ? appDb.select().from(activityEvents).where(inArray(activityEvents.id, eventIds)).all()
    : [];
  const reviews = appDb
    .select()
    .from(captureReviews)
    .where(inArray(captureReviews.captureSessionId, sessionIds))
    .all();
  const files = appDb
    .select()
    .from(captureFiles)
    .where(inArray(captureFiles.captureSessionId, sessionIds))
    .all();
  const tags = appDb
    .select()
    .from(captureTags)
    .where(inArray(captureTags.captureSessionId, sessionIds))
    .all();
  const transcripts = appDb
    .select()
    .from(captureTranscripts)
    .where(inArray(captureTranscripts.captureSessionId, sessionIds))
    .all();
  const jobs = appDb
    .select()
    .from(analysisJobs)
    .where(inArray(analysisJobs.captureSessionId, sessionIds))
    .all();
  const findings = jobs.length > 0
    ? appDb
      .select({ finding: analysisFindings })
      .from(analysisJobs)
      .innerJoin(analysisFindings, eq(analysisFindings.analysisJobId, analysisJobs.id))
      .where(inArray(analysisJobs.captureSessionId, sessionIds))
      .all()
    : [];

  const burstsById = new Map(bursts.map((row) => [row.id, row]));
  const eventsById = new Map(events.map((row) => [row.id, row]));
  const reviewBySessionId = new Map(reviews.map((row) => [row.captureSessionId, row]));
  const audioBySessionId = new Map<string, typeof captureFiles.$inferSelect>();
  const rawIqBySessionId = new Map<string, typeof captureFiles.$inferSelect>();
  for (const file of files) {
    if (file.kind === "audio" && !audioBySessionId.has(file.captureSessionId)) {
      audioBySessionId.set(file.captureSessionId, file);
    }
    if (file.kind === "raw_iq" && !rawIqBySessionId.has(file.captureSessionId)) {
      rawIqBySessionId.set(file.captureSessionId, file);
    }
  }

  const tagCountBySessionId = new Map<string, number>();
  for (const tag of tags) {
    tagCountBySessionId.set(tag.captureSessionId, (tagCountBySessionId.get(tag.captureSessionId) ?? 0) + 1);
  }

  const transcriptCountBySessionId = new Map<string, number>();
  const transcriptPreviewBySessionId = new Map<string, SigintTranscriptPreview>();
  const matchingTranscriptIds = new Set<string>();
  for (const transcript of transcripts) {
    if (query && !matchingTranscriptIds.has(transcript.captureSessionId)
      && [transcript.text, transcript.engine].some((value) => value.toLowerCase().includes(query))) {
      matchingTranscriptIds.add(transcript.captureSessionId);
    } else if (query && !matchingTranscriptIds.has(transcript.captureSessionId)) {
      const rawMorse = stringOrNull(parseJsonRecord(transcript.segmentsJson)?.rawMorse);
      if (rawMorse?.toLowerCase().includes(query)) matchingTranscriptIds.add(transcript.captureSessionId);
    }
    transcriptCountBySessionId.set(
      transcript.captureSessionId,
      (transcriptCountBySessionId.get(transcript.captureSessionId) ?? 0) + 1,
    );
    if (!transcriptPreviewBySessionId.has(transcript.captureSessionId)) {
      const preview = parseTranscriptPreview(transcript);
      if (preview) transcriptPreviewBySessionId.set(transcript.captureSessionId, preview);
    }
  }

  const analysisJobCountBySessionId = new Map<string, number>();
  const jobsBySessionId = new Map<string, Array<typeof analysisJobs.$inferSelect>>();
  for (const job of jobs) {
    analysisJobCountBySessionId.set(
      job.captureSessionId,
      (analysisJobCountBySessionId.get(job.captureSessionId) ?? 0) + 1,
    );
    const current = jobsBySessionId.get(job.captureSessionId) ?? [];
    current.push(job);
    jobsBySessionId.set(job.captureSessionId, current);
  }

  const findingsByJobId = new Map<string, Array<typeof analysisFindings.$inferSelect>>();
  for (const { finding } of findings) {
    const current = findingsByJobId.get(finding.analysisJobId) ?? [];
    current.push(finding);
    findingsByJobId.set(finding.analysisJobId, current);
  }

  const analysisSummaryBySessionId = new Map<string, SigintAnalysisSummary>();
  const morseSummaryBySessionId = new Map<string, SigintMorseSummary>();
  for (const [sessionId, sessionJobs] of jobsBySessionId) {
    analysisSummaryBySessionId.set(sessionId, parseAnalysisSummary(sessionJobs, findingsByJobId));
    const morseSummary = parseMorseSummary(sessionJobs, findingsByJobId);
    if (morseSummary) morseSummaryBySessionId.set(sessionId, morseSummary);
  }

  return {
    burstsById,
    eventsById,
    reviewBySessionId,
    audioBySessionId,
    rawIqBySessionId,
    tagCountBySessionId,
    transcriptCountBySessionId,
    transcriptPreviewBySessionId,
    matchingTranscriptIds,
    analysisJobCountBySessionId,
    analysisSummaryBySessionId,
    morseSummaryBySessionId,
  };
}

const CAPTURE_SCAN_BATCH = 128;

export function listSigintCaptureSummaries(
  filters: SigintCaptureListFilters,
): SigintCaptureListResponse {
  const limit = Number.isFinite(filters.limit) ? Math.max(1, Math.min(Math.trunc(filters.limit), 500)) : 200;
  const offset = Number.isSafeInteger(filters.offset) ? Math.max(0, filters.offset ?? 0) : 0;
  const query = filters.q.trim().toLowerCase();
  const counts = { total: 0, pending: 0, kept: 0, discarded: 0, flagged: 0, withAudio: 0, withRawIq: 0 };
  const filterOptions = emptySigintFilterOptions();
  const items: SigintCaptureSummary[] = [];
  const moduleFilter = filters.module === "all" ? undefined : eq(captureSessions.module, filters.module);

  // Keep the result and facet counts on the same read snapshot. Scan in keyset
  // batches so only the requested page and one batch of context stay in memory.
  return sqliteDb.transaction(() => {
    let cursor: { startedAtMs: number; id: string } | undefined;
    while (true) {
      const sessions = appDb
        .select()
        .from(captureSessions)
        .where(and(
          moduleFilter,
          filters.captureId ? eq(captureSessions.id, filters.captureId) : undefined,
          filters.savedWindow ? gte(captureSessions.createdAtMs, filters.savedWindow.fromMs) : undefined,
          filters.savedWindow ? lt(captureSessions.createdAtMs, filters.savedWindow.toMs) : undefined,
          cursor && sql`(${captureSessions.startedAtMs}, ${captureSessions.id}) < (${cursor.startedAtMs}, ${cursor.id})`,
        ))
        .orderBy(desc(captureSessions.startedAtMs), desc(captureSessions.id))
        .limit(CAPTURE_SCAN_BATCH)
        .all();
      if (sessions.length === 0) break;
      const context = loadCaptureContext(sessions, query);
      for (const session of sessions) {
        const item = buildCaptureSummary(session, {
          burst: session.burstEventId ? (context.burstsById.get(session.burstEventId) ?? null) : null,
          event: session.activityEventId ? (context.eventsById.get(session.activityEventId) ?? null) : null,
          review: context.reviewBySessionId.get(session.id) ?? null,
          audioFile: context.audioBySessionId.get(session.id) ?? null,
          rawIqFile: context.rawIqBySessionId.get(session.id) ?? null,
          tagCount: context.tagCountBySessionId.get(session.id) ?? 0,
          transcriptCount: context.transcriptCountBySessionId.get(session.id) ?? 0,
          analysisJobCount: context.analysisJobCountBySessionId.get(session.id) ?? 0,
          analysisSummary: context.analysisSummaryBySessionId.get(session.id) ?? emptyAnalysisSummary(),
          transcriptPreview: context.transcriptPreviewBySessionId.get(session.id) ?? null,
          morseSummary: context.morseSummaryBySessionId.get(session.id) ?? null,
        });
        if (query && !context.matchingTranscriptIds.has(item.id) && !buildCaptureSearchText(item).includes(query)) continue;

        const review = filters.reviewStatus === "all" || filters.reviewStatus === item.reviewStatus;
        const { status, classification, voiceDetected } = item.analysisSummary;
        const analysisKind = status === "completed" ? classification : status;
        const voice = status === "completed" && voiceDetected === true;
        const analysis = filters.analysis === "all" || (filters.analysis === "voice" ? voice : filters.analysis === analysisKind);
        const audio = !filters.hasAudio || !!item.audioCapture;
        const iq = !filters.hasRawIq || !!item.rawIqCapture;
        if (analysis && audio && iq) {
          filterOptions.reviewStatus.all++;
          filterOptions.reviewStatus[item.reviewStatus]++;
        }
        if (review && audio && iq) {
          filterOptions.analysis.all++;
          if (voice) filterOptions.analysis.voice++;
          if (analysisKind && analysisKind !== "none") filterOptions.analysis[analysisKind]++;
        }
        if (review && analysis && iq && item.audioCapture) filterOptions.media.audio++;
        if (review && analysis && audio && item.rawIqCapture) filterOptions.media.rawIq++;
        if (!review || !analysis || !audio || !iq) continue;
        if (counts.total >= offset && items.length < limit) items.push(item);
        counts.total++;
        counts[item.reviewStatus]++;
        if (item.audioCapture) counts.withAudio++;
        if (item.rawIqCapture) counts.withRawIq++;
      }
      if (sessions.length < CAPTURE_SCAN_BATCH) break;
      cursor = sessions.at(-1);
    }
    return { items, counts, pagination: { offset, limit, hasMore: items.length > 0 && offset + items.length < counts.total }, filterOptions };
  })();
}

export function getSigintCaptureDetail(captureSessionId: string): SigintCaptureDetail | null {
  const session = appDb
    .select()
    .from(captureSessions)
    .where(eq(captureSessions.id, captureSessionId))
    .limit(1)
    .get();

  if (!session) {
    return null;
  }

  const context = loadCaptureContext([session]);
  const review = context.reviewBySessionId.get(session.id) ?? null;
  const detail = buildCaptureSummary(session, {
    burst: session.burstEventId ? (context.burstsById.get(session.burstEventId) ?? null) : null,
    event: session.activityEventId ? (context.eventsById.get(session.activityEventId) ?? null) : null,
    review,
    audioFile: context.audioBySessionId.get(session.id) ?? null,
    rawIqFile: context.rawIqBySessionId.get(session.id) ?? null,
    tagCount: context.tagCountBySessionId.get(session.id) ?? 0,
    transcriptCount: context.transcriptCountBySessionId.get(session.id) ?? 0,
    analysisJobCount: context.analysisJobCountBySessionId.get(session.id) ?? 0,
    analysisSummary: context.analysisSummaryBySessionId.get(session.id) ?? emptyAnalysisSummary(),
    transcriptPreview: context.transcriptPreviewBySessionId.get(session.id) ?? null,
    morseSummary: context.morseSummaryBySessionId.get(session.id) ?? null,
  });

  const tags = appDb
    .select()
    .from(captureTags)
    .where(eq(captureTags.captureSessionId, session.id))
    .orderBy(desc(captureTags.createdAtMs))
    .all()
    .map((row) => ({
      id: row.id,
      tag: row.tag,
      source: row.source,
      score: row.score,
      createdAt: new Date(row.createdAtMs).toISOString(),
    }));

  const transcripts = appDb
    .select()
    .from(captureTranscripts)
    .where(eq(captureTranscripts.captureSessionId, session.id))
    .orderBy(desc(captureTranscripts.createdAtMs))
    .all()
    .map((row) => {
      const segments = parseJsonRecord(row.segmentsJson);
      return {
        id: row.id,
        engine: row.engine,
        language: row.language,
        text: row.text,
        rawMorse: stringOrNull(segments?.rawMorse),
        confidence: numberOrNull(segments?.confidence),
        unresolvedCount: numberOrNull(segments?.unresolvedCount),
        createdAt: new Date(row.createdAtMs).toISOString(),
      };
    });

  const jobs = appDb
    .select()
    .from(analysisJobs)
    .where(eq(analysisJobs.captureSessionId, session.id))
    .orderBy(desc(analysisJobs.createdAtMs))
    .all()
    .map((row) => ({
      id: row.id,
      burstEventId: row.burstEventId ?? null,
      engine: row.engine,
      status: row.status,
      errorText: row.errorText,
      createdAt: new Date(row.createdAtMs).toISOString(),
      startedAt: toIso(row.startedAtMs),
      endedAt: toIso(row.endedAtMs),
    }));

  return {
    ...detail,
    metadata: parseJsonRecord(session.metadataJson),
    location: parseJsonRecord(session.locationJson),
    tags,
    transcripts,
    analysisJobs: jobs,
  };
}

export function updateSigintCaptureReview(
  captureSessionId: string,
  input: SigintReviewUpdateInput,
): SigintCaptureDetail | null {
  const session = appDb
    .select({ id: captureSessions.id })
    .from(captureSessions)
    .where(eq(captureSessions.id, captureSessionId))
    .limit(1)
    .get();

  if (!session) {
    return null;
  }

  const nowMs = Date.now();
  appDb
    .insert(captureReviews)
    .values({
      captureSessionId,
      status: input.status,
      priority: input.priority,
      notes: input.notes.trim() || null,
      reviewedAtMs: nowMs,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    })
    .onConflictDoUpdate({
      target: captureReviews.captureSessionId,
      set: {
        status: input.status,
        priority: input.priority,
        notes: input.notes.trim() || null,
        reviewedAtMs: nowMs,
        updatedAtMs: nowMs,
      },
    })
    .run();

  return getSigintCaptureDetail(captureSessionId);
}

export function listSigintTrackSummaries(
  kind: SigintTrackKind,
  limit = 120,
): SigintTrackSummaryResponse {
  if (kind === "adsb") {
    const rows = sqliteDb
      .prepare(`
        WITH latest AS (
          SELECT
            hex,
            flight,
            type,
            source_label AS sourceLabel,
            latitude,
            longitude,
            COALESCE(seen_pos_at_ms, seen_at_ms) AS activityMs,
            ROW_NUMBER() OVER (
              PARTITION BY hex
              ORDER BY COALESCE(seen_pos_at_ms, seen_at_ms) DESC, created_at_ms DESC
            ) AS row_num
          FROM adsb_track_points
        ),
        counts AS (
          SELECT
            hex,
            COUNT(*) AS pointCount,
            MIN(seen_at_ms) AS firstSeenAtMs,
            MAX(COALESCE(seen_pos_at_ms, seen_at_ms)) AS lastSeenAtMs
          FROM adsb_track_points
          GROUP BY hex
        )
        SELECT
          latest.hex,
          latest.flight,
          latest.type,
          latest.sourceLabel,
          latest.latitude,
          latest.longitude,
          counts.pointCount,
          counts.firstSeenAtMs,
          counts.lastSeenAtMs
        FROM latest
        JOIN counts USING (hex)
        WHERE latest.row_num = 1
        ORDER BY counts.lastSeenAtMs DESC
        LIMIT ?
      `)
      .all(Math.max(1, Math.min(limit, 500))) as Array<{
        hex: string;
        flight: string | null;
        type: string | null;
        sourceLabel: string | null;
        latitude: number | null;
        longitude: number | null;
        pointCount: number;
        firstSeenAtMs: number | null;
        lastSeenAtMs: number | null;
      }>;

    return {
      kind,
      items: rows.map((row) => ({
        kind,
        key: row.hex,
        label: stringOrNull(row.flight) ?? row.hex,
        secondaryLabel: [stringOrNull(row.type), row.hex].filter(Boolean).join(" · "),
        sourceLabel: row.sourceLabel ?? "ADS-B",
        pointCount: row.pointCount,
        firstSeenAt: toIso(row.firstSeenAtMs),
        lastSeenAt: toIso(row.lastSeenAtMs),
        latitude: row.latitude,
        longitude: row.longitude,
      })),
    };
  }

  const rows = sqliteDb
    .prepare(`
      WITH latest AS (
        SELECT
          mmsi,
          name,
          callsign,
          ship_type AS shipType,
          source_label AS sourceLabel,
          latitude,
          longitude,
          ROW_NUMBER() OVER (
            PARTITION BY mmsi
            ORDER BY last_position_at_ms DESC, created_at_ms DESC
          ) AS row_num
        FROM ais_track_points
      ),
      counts AS (
        SELECT
          mmsi,
          COUNT(*) AS pointCount,
          MIN(last_position_at_ms) AS firstSeenAtMs,
          MAX(last_position_at_ms) AS lastSeenAtMs
        FROM ais_track_points
        GROUP BY mmsi
      )
      SELECT
        latest.mmsi,
        latest.name,
        latest.callsign,
        latest.shipType,
        latest.sourceLabel,
        latest.latitude,
        latest.longitude,
        counts.pointCount,
        counts.firstSeenAtMs,
        counts.lastSeenAtMs
      FROM latest
      JOIN counts USING (mmsi)
      WHERE latest.row_num = 1
      ORDER BY counts.lastSeenAtMs DESC
      LIMIT ?
    `)
    .all(Math.max(1, Math.min(limit, 500))) as Array<{
      mmsi: string;
      name: string | null;
      callsign: string | null;
      shipType: string | null;
      sourceLabel: string | null;
      latitude: number | null;
      longitude: number | null;
      pointCount: number;
      firstSeenAtMs: number | null;
      lastSeenAtMs: number | null;
    }>;

  return {
    kind,
    items: rows.map((row) => ({
      kind,
      key: row.mmsi,
      label: stringOrNull(row.name) ?? stringOrNull(row.callsign) ?? row.mmsi,
      secondaryLabel: [stringOrNull(row.shipType), row.mmsi].filter(Boolean).join(" · "),
      sourceLabel: row.sourceLabel ?? "AIS",
      pointCount: row.pointCount,
      firstSeenAt: toIso(row.firstSeenAtMs),
      lastSeenAt: toIso(row.lastSeenAtMs),
      latitude: row.latitude,
      longitude: row.longitude,
    })),
  };
}
