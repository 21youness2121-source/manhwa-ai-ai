import {
  autoBindPanelsToChapterBible,
  compileCharacterSheetPrompt,
  compileEnvironmentSheetPrompt,
  resolveImageAdapter,
} from "./chapterAutoBinder";
import {
  extractBibleLocallyFromProject,
  mergeExtractedBible,
  type ExtractedBiblePayload,
} from "./bibleExtractor";
import {
  computeChapterPresenceSummary,
  formatStructuredBeatsAsProse,
  normalizeStructuredDraftBeats,
} from "./draftBeatNormalizer";
import { assignDynamicBubbleStylesForPanel } from "./manhwaBubbleLibrary";
import { inferGraspForText } from "./precisionEngine";
import {
  compilePanelPrompt,
  prioritizePanelCharacters,
  resolveChapterSize,
  runLocalContinuityAudit,
} from "./promptCompiler";
import { resolveChapterArcContext } from "./arcChapterCausality";
import { resolveProviderCapabilities } from "./providerCapabilities";
import {
  buildSceneAnchorsForChapter,
  classifyPanelLane,
  runNarrativeGateCheck,
} from "./smartAutomationRouter";
import { resolveGuardrails } from "./contentGuardrails";
import type {
  ChapterEntry,
  ChapterPlan,
  ChapterRevision,
  ContinuityIssue,
  KnowledgeWork,
  ScreenOverlaySpec,
  ScreenOverlayTemplate,
  StoryboardPanel,
  StudioProject,
  StructuredDraftBeat,
  TimelineMode,
} from "../types/studio";
import type {
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNode,
  WorkflowNodeStatus,
  WorkflowSubStep,
} from "../types/workflow";

export interface NodeExecutionOutcome {
  output: Record<string, unknown>;
  updatedProject: StudioProject;
  activeOutputPort: string;
  status: WorkflowNodeStatus;
  subSteps: WorkflowSubStep[];
  itemCount?: number;
  durationMs: number;
  openReader?: boolean;
}

function makeChapterShell(project: StudioProject, chapterNumber: number): ChapterEntry {
  const firstEnv = project.environments[0]?.name || "الموقع الرئيسي";
  const firstChars = project.characters.slice(0, 2).map((c) => c.canonicalName);
  return {
    id: `ch-${chapterNumber}-${Date.now().toString(36)}`,
    number: chapterNumber,
    title: `الفصل ${chapterNumber}`,
    arcName: project.seasonArcs?.[0]?.name || "القوس الأول",
    status: "planning",
    standardSize: project.chapters[0]?.standardSize || "webtoon-800x1280",
    plan: {
      version: 1,
      objective: `تصعيد أحداث الفصل ${chapterNumber} وربطه بالخط الدرامي العام.`,
      arcFunction: `تمهيد وتطوير الفصل ${chapterNumber}`,
      closingHook: "نهاية مفتوحة مشوقة للفصل التالي.",
      allowedReveals: [],
      continuityRequirements: [],
      approvalStatus: "pending",
      updatedAt: new Date().toISOString(),
      scenes: [
        {
          id: `sc-${chapterNumber}-1`,
          title: "المشهد الافتتاحي",
          locationName: firstEnv,
          timeOfDay: "نهار",
          charactersInScene: firstChars,
          conflict: "تأسيس الموقف والتوتر الدرامي.",
          outcomeShift: "تحول الموقف نحو الذروة.",
        },
      ],
    },
    revisions: [],
    activeRevisionId: "",
    panels: [],
    latestSnapshot: null,
    continuityIssues: [],
    editedAfterCanon: false,
  };
}

function ensureChapter(
  project: StudioProject,
  chapterNumber: number,
): { project: StudioProject; chapter: ChapterEntry } {
  const existing = project.chapters.find((c) => c.number === chapterNumber);
  if (existing) return { project, chapter: existing };
  const created = makeChapterShell(project, chapterNumber);
  const nextChapters = [...project.chapters, created].sort((a, b) => a.number - b.number);
  return {
    project: {
      ...project,
      chapters: nextChapters,
      updatedAt: new Date().toISOString(),
    },
    chapter: created,
  };
}

function replaceChapter(project: StudioProject, nextCh: ChapterEntry): StudioProject {
  return {
    ...project,
    chapters: project.chapters.map((c) => (c.id === nextCh.id ? nextCh : c)),
    updatedAt: new Date().toISOString(),
  };
}

function getActiveDraftText(chapter: ChapterEntry): string {
  const rev =
    chapter.revisions.find((r) => r.id === chapter.activeRevisionId) ||
    chapter.revisions[chapter.revisions.length - 1];
  return rev?.text || "";
}

export function getUpstreamNodeInputs(
  workflow: WorkflowDefinition,
  nodeId: string,
): Record<string, unknown> {
  const incoming = workflow.edges.filter((e) => e.targetNodeId === nodeId);
  if (incoming.length === 0) return {};
  const merged: Record<string, unknown> = {};
  for (const edge of incoming) {
    const src = workflow.nodes.find((n) => n.id === edge.sourceNodeId);
    if (!src || src.lastOutput == null) continue;
    merged[src.title] = src.lastOutput;
    if (typeof src.lastOutput === "object" && !Array.isArray(src.lastOutput)) {
      Object.assign(merged, src.lastOutput as Record<string, unknown>);
    }
  }
  return merged;
}

function doneSteps(steps: WorkflowSubStep[] | undefined, detailMap?: Record<string, string>): WorkflowSubStep[] {
  return (steps || []).map((s) => ({
    ...s,
    status: "done",
    detail: detailMap?.[s.id] ?? s.detail,
  }));
}

async function postJson<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `فشل الطلب إلى ${url} (${res.status})`);
  }
  return data;
}

export async function executeSingleWorkflowNode(params: {
  node: WorkflowNode;
  project: StudioProject;
  upstreamInput: Record<string, unknown>;
  chapterNumberOverride?: number;
  signal?: AbortSignal;
}): Promise<NodeExecutionOutcome> {
  const startedAt = Date.now();
  const { node, upstreamInput, signal, chapterNumberOverride } = params;
  let project = params.project;
  const p = node.parameters || {};
  const chapterNumber = Math.max(
    1,
    Number(
      chapterNumberOverride ??
        upstreamInput.chapterNumber ??
        p.chapterNumber ??
        project.chapters[0]?.number ??
        1,
    ),
  );
  const textProviderId = project.selectedTextProviderId || "gemini-server";
  const textModel = project.selectedTextModel || undefined;
  const imageProviderId = project.selectedImageProviderId || "gemini-image";
  const imageModel = project.selectedImageModel || undefined;

  switch (node.type) {
    case "manual_trigger": {
      const targetPanelCount = Math.min(30, Math.max(4, Number(p.targetPanelCount) || 13));
      const goalHint = String(p.goalHint || "").trim();
      const enableRag = p.enableRagForNarrative !== false;
      const ensured = ensureChapter(project, chapterNumber);
      project = {
        ...ensured.project,
        enableRagForNarrative: enableRag,
      };
      return {
        output: {
          projectId: project.id,
          projectTitle: project.title,
          chapterNumber,
          chapterTitle: ensured.chapter.title,
          targetPanelCount,
          goalHint,
          enableRagForNarrative: enableRag,
          charactersCount: project.characters.length,
          environmentsCount: project.environments.length,
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          "load-proj": `المشروع: ${project.title}`,
          "bind-ch": `الفصل ${chapterNumber} (${targetPanelCount} لوحة)`,
        }),
        itemCount: 1,
        durationMs: Date.now() - startedAt,
      };
    }

    case "batch_trigger": {
      const batchMode = p.batchMode === "from-chapter" ? "from-chapter" : "append-next";
      const count = Math.min(12, Math.max(1, Number(p.chapterCount) || 3));
      const maxExisting = project.chapters.reduce((m, c) => Math.max(m, c.number), 0);
      const startNum =
        batchMode === "append-next"
          ? Math.max(1, maxExisting + 1)
          : Math.max(1, Number(p.startChapter) || 1);
      const chapterNumbers: number[] = [];
      for (let i = 0; i < count; i++) {
        const num = startNum + i;
        chapterNumbers.push(num);
        const ensured = ensureChapter(project, num);
        project = ensured.project;
      }
      return {
        output: {
          batchMode,
          chapterNumber: chapterNumbers[0],
          chapterNumbers,
          targetPanelCount: Math.min(30, Math.max(4, Number(p.targetPanelCount) || 13)),
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          "queue-build": `فصول الدفعة: ${chapterNumbers.join("، ")}`,
          causality: "جاهز للتسلسل",
        }),
        itemCount: chapterNumbers.length,
        durationMs: Date.now() - startedAt,
      };
    }

    case "telegram_trigger": {
      const res = await fetch("/api/telegram/bot-info", { signal });
      const data = (await res.json().catch(() => ({}))) as {
        telegram?: {
          configured?: boolean;
          allowedChatsCount?: number;
          webhookUrl?: string;
          bot?: { username?: string } | null;
          error?: string;
        };
      };
      const tg = data.telegram;
      return {
        output: {
          configured: Boolean(tg?.configured),
          botUsername: tg?.bot?.username || "غير مهيأ",
          allowedChatsCount: tg?.allowedChatsCount || 0,
          webhookUrl: tg?.webhookUrl || "",
          chapterNumber,
          error: tg?.error,
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: tg?.configured ? "done" : "warning",
        subSteps: doneSteps(node.subSteps, {
          "tg-health": tg?.configured ? `متصل (@${tg.bot?.username || "bot"})` : "البوت غير مضبوط في الأسرار",
          "tg-auth": `دردشات مصرحة: ${tg?.allowedChatsCount ?? 0}`,
        }),
        itemCount: 1,
        durationMs: Date.now() - startedAt,
      };
    }

    case "idea_season_planner": {
      const raw = await postJson<{
        data?: {
          suggestedTitle?: string;
          protagonistGoalAndFlaw?: string;
          worldTwist?: string;
          logline?: string;
          premise?: string;
          dramaticPromise?: string;
          emotionalCore?: string;
          distinctivePoints?: string[];
          openQuestions?: string[];
          endingNote?: string;
          outline?: StudioProject["outline"];
          arcs?: StudioProject["seasonArcs"];
          seasonArcs?: StudioProject["seasonArcs"];
          marketPlan?: StudioProject["marketPlan"];
          styleProfile?: StudioProject["styleProfile"];
        };
        synopsis?: StudioProject["synopsis"];
        outline?: StudioProject["outline"];
        seasonArcs?: StudioProject["seasonArcs"];
        marketPlan?: StudioProject["marketPlan"];
      }>(
        "/api/studio/plan-idea-and-seasons",
        {
          title: project.title,
          discovery: project.discovery,
          requestedSeasons: Number(p.requestedSeasons) || undefined,
          requestedSeason1Chapters: Number(p.requestedSeason1Chapters) || undefined,
          storyRuleFocus: String(p.storyRuleFocus || "").trim(),
          plannerPrompts: project.plannerPrompts,
          providerId: textProviderId,
          modelOverride: textModel,
          guardrails: resolveGuardrails(project),
        },
        signal,
      );
      const d = raw.data;
      const nextArcs = Array.isArray(d?.arcs)
        ? d.arcs
        : Array.isArray(d?.seasonArcs)
          ? d.seasonArcs
          : Array.isArray(raw.seasonArcs)
            ? raw.seasonArcs
            : project.seasonArcs;
      const nextOutline = Array.isArray(d?.outline) && d.outline.length > 0
        ? d.outline.map((b, i) => ({
            id: b.id || `beat-${Date.now()}-${i}`,
            stageLabel: b.stageLabel,
            summary: b.summary,
            turningPoint: b.turningPoint,
            status: b.status || ("pending" as const),
          }))
        : Array.isArray(raw.outline) && raw.outline.length > 0
          ? raw.outline
          : project.outline;
      const nextSynopsis = d?.logline || d?.premise
        ? {
            logline: d.logline || project.synopsis.logline,
            premise: d.premise || project.synopsis.premise,
            dramaticPromise: d.dramaticPromise || project.synopsis.dramaticPromise,
            emotionalCore: d.emotionalCore || project.synopsis.emotionalCore,
            distinctivePoints: Array.isArray(d.distinctivePoints) ? d.distinctivePoints : project.synopsis.distinctivePoints,
            openQuestions: Array.isArray(d.openQuestions) ? d.openQuestions : project.synopsis.openQuestions,
            endingNote: d.endingNote || project.synopsis.endingNote,
            status: "pending" as const,
          }
        : raw.synopsis || project.synopsis;
      const nextDiscovery = {
        ...project.discovery,
        protagonistGoalAndFlaw: project.discovery.protagonistGoalAndFlaw?.trim()
          ? project.discovery.protagonistGoalAndFlaw
          : d?.protagonistGoalAndFlaw || project.discovery.protagonistGoalAndFlaw,
        worldTwist: project.discovery.worldTwist?.trim()
          ? project.discovery.worldTwist
          : d?.worldTwist || project.discovery.worldTwist,
      };
      project = {
        ...project,
        discovery: nextDiscovery,
        synopsis: nextSynopsis,
        outline: nextOutline,
        seasonArcs: nextArcs,
        marketPlan: d?.marketPlan || raw.marketPlan || project.marketPlan,
        styleProfile: d?.styleProfile
          ? { ...project.styleProfile, ...d.styleProfile, locked: true }
          : project.styleProfile,
        updatedAt: new Date().toISOString(),
      };
      return {
        output: {
          logline: project.synopsis.logline,
          arcsCount: project.seasonArcs?.length || 0,
          outlineCount: project.outline.length,
          seasonArcs: project.seasonArcs || [],
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          brief: "تم تحديث الفرضية والملخص",
          seasons: `${project.seasonArcs?.length || 0} أقواس موسمية`,
          market: `${project.marketPlan?.season1Chapters || 24} فصل للموسم الأول`,
        }),
        itemCount: project.seasonArcs?.length || 1,
        durationMs: Date.now() - startedAt,
      };
    }

    case "rag_search": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const autoQuery =
        String(p.query || "").trim() ||
        String(upstreamInput.goalHint || "").trim() ||
        ensured.chapter.plan?.objective ||
        project.synopsis.logline ||
        project.title;
      const NARRATIVE_ONLY_COLS = new Set(["story", "literature", "series", "action"]);
      const cols = String(p.collections || "story,literature,action")
        .split(",")
        .map((x) => x.trim())
        .filter((c) => NARRATIVE_ONLY_COLS.has(c));
      const effectiveCols = cols.length > 0 ? cols : ["story", "literature", "action"];
      const data = await postJson<{
        results?: { workTitle?: string; collection?: string; excerpt?: string; score?: number }[];
        hits?: { workTitle?: string; collection?: string; text?: string; excerpt?: string; score?: number }[];
      }>(
        "/api/rag/search",
        {
          library: project.knowledgeLibrary || [],
          query: autoQuery,
          collections: effectiveCols,
          topKPerCollection: Number(p.topKPerCollection) || 3,
        },
        signal,
      );
      const hits: { workTitle?: string; collection?: string; text?: string; excerpt?: string; score?: number }[] =
        data.hits || data.results || [];
      const ragSnippets = hits
        .slice(0, 6)
        .map((h) => `[${h.collection || "rag"}] ${h.workTitle || ""}: ${h.excerpt || h.text || ""}`.trim());
      return {
        output: {
          query: autoQuery,
          totalHits: hits.length,
          ragSnippets,
          hits: hits.slice(0, 8),
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          "detect-col": `${effectiveCols.join(" · ")} (للسرد فقط)`,
          retrieve: `${hits.length} مقاطع سردية`,
          "overlap-guard": "تم التحقق من عزل الصور ومنع النسخ",
        }),
        itemCount: hits.length,
        durationMs: Date.now() - startedAt,
      };
    }

    case "rag_fusion": {
      const NARRATIVE_ONLY_COLS = new Set(["story", "literature", "series", "action"]);
      const approvedWorks = (project.knowledgeLibrary || []).filter(
        (k) =>
          k.rightsStatus === "approved" &&
          k.assetType !== "image" &&
          NARRATIVE_ONLY_COLS.has(k.collection || ""),
      );
      const maxSources = Math.min(8, Math.max(1, Number(p.maxSources) || 4));
      const textSources = approvedWorks.slice(0, maxSources).map((w) => ({
        id: w.id,
        title: w.title,
        summary: w.attributionNotice || w.title,
        collection: w.collection,
      }));
      if (textSources.length === 0) {
        return {
          output: {
            skipped: true,
            reason: "لا توجد مصادر معرفة معتمدة في المكتبة للدمج بعد.",
          },
          updatedProject: project,
          activeOutputPort: "main",
          status: "warning",
          subSteps: doneSteps(node.subSteps, {
            "collect-src": "0 مصادر معتمدة",
            synthesize: "تم التجاوز لعدم وجود مصادر",
          }),
          itemCount: 0,
          durationMs: Date.now() - startedAt,
        };
      }
      const data = await postJson<{
        title?: string;
        novelRule?: string;
        visualDirective?: string;
        narrativeHook?: string;
        savedWork?: KnowledgeWork;
      }>(
        "/api/knowledge/fuse",
        {
          textSources,
          customGoal: String(p.customGoal || "استخراج قاعدة درامية وسردية لتطوير الحوار وبناء الصراع"),
          providerId: textProviderId,
        },
        signal,
      );
      if (data.savedWork) {
        project = {
          ...project,
          knowledgeLibrary: [data.savedWork, ...(project.knowledgeLibrary || [])],
          updatedAt: new Date().toISOString(),
        };
      }
      return {
        output: {
          title: data.title,
          novelRule: data.novelRule,
          visualDirective: data.visualDirective,
          narrativeHook: data.narrativeHook,
          ragSnippets: [
            ...(Array.isArray(upstreamInput.ragSnippets) ? (upstreamInput.ragSnippets as string[]) : []),
            data.novelRule ? `قاعدة مدمجة: ${data.novelRule}` : "",
          ].filter(Boolean),
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          "collect-src": `${textSources.length} مصادر معتمدة`,
          synthesize: data.title || "تم توليد قاعدة جديدة",
        }),
        itemCount: 1,
        durationMs: Date.now() - startedAt,
      };
    }

    case "chapter_planner": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const ch = ensured.chapter;
      const targetPanelCount = Math.min(30, Math.max(4, Number(p.targetPanelCount ?? upstreamInput.targetPanelCount ?? 13)));
      const goalHint = String(p.goalHint || upstreamInput.goalHint || ch.plan?.objective || "").trim();
      const prevCh = project.chapters.find((c) => c.number === chapterNumber - 1);
      const arcCtx = resolveChapterArcContext(project, ch);
      const data = await postJson<{
        plan?: ChapterPlan;
        data?: Partial<ChapterPlan> & {
          objective?: string;
          closingHook?: string;
          arcFunction?: string;
          allowedReveals?: string[];
          continuityRequirements?: string[];
          scenes?: Array<Record<string, unknown>>;
        };
      }>(
        "/api/studio/generate-chapter-plan",
        {
          projectTitle: project.title,
          chapterNumber,
          chapterTitle: ch.title,
          goalHint,
          prevRecap: prevCh ? getActiveDraftText(prevCh).slice(0, 600) : "",
          canonFacts: (project.worldFacts || []).map((f) => f.fact),
          characters: project.characters,
          environments: project.environments,
          avoids: [],
          targetPanelCount,
          arcContext: arcCtx,
          guardrails: resolveGuardrails(project),
          enableRagForNarrative: Boolean(project.enableRagForNarrative),
          providerId: textProviderId,
          modelOverride: textModel,
        },
        signal,
      );

      const rawPlan = (data.plan || data.data || {}) as Partial<ChapterPlan>;
      const rawScenes = Array.isArray(rawPlan.scenes) && rawPlan.scenes.length > 0 ? rawPlan.scenes : [];
      const normalizedScenes = rawScenes.map((sc, idx) => ({
        id: (sc as { id?: string }).id || `sc-${chapterNumber}-${idx + 1}-${Date.now().toString(36)}`,
        title: (sc as { title?: string }).title || `مشهد ${idx + 1}`,
        locationName: (sc as { locationName?: string }).locationName || "موقع غير محدد",
        timeOfDay: (sc as { timeOfDay?: string }).timeOfDay || "ليل",
        clockTime: (sc as { clockTime?: string }).clockTime || "23:54",
        entryTransition: (sc as { entryTransition?: string }).entryTransition || "",
        requiredProps: Array.isArray((sc as { requiredProps?: unknown }).requiredProps)
          ? ((sc as { requiredProps: string[] }).requiredProps)
          : [],
        causalLink: (sc as { causalLink?: string }).causalLink || "",
        charactersInScene: Array.isArray((sc as { charactersInScene?: unknown }).charactersInScene)
          ? ((sc as { charactersInScene: string[] }).charactersInScene)
          : [],
        mentionedOffscreenCharacters: Array.isArray((sc as { mentionedOffscreenCharacters?: unknown }).mentionedOffscreenCharacters)
          ? ((sc as { mentionedOffscreenCharacters: string[] }).mentionedOffscreenCharacters)
          : [],
        conflict: (sc as { conflict?: string }).conflict || "",
        outcomeShift: (sc as { outcomeShift?: string }).outcomeShift || "",
        panelBudget: Number((sc as { panelBudget?: unknown }).panelBudget) || 4,
      }));

      const nextPlan: ChapterPlan = {
        ...ch.plan,
        objective: goalHint || rawPlan.objective || ch.plan.objective || `كشف لغز الفصل ${chapterNumber}`,
        arcFunction: rawPlan.arcFunction || ch.plan.arcFunction || "",
        closingHook: rawPlan.closingHook || ch.plan.closingHook || "",
        allowedReveals: Array.isArray(rawPlan.allowedReveals) && rawPlan.allowedReveals.length > 0
          ? rawPlan.allowedReveals
          : ch.plan.allowedReveals || [],
        continuityRequirements: Array.isArray(rawPlan.continuityRequirements) && rawPlan.continuityRequirements.length > 0
          ? rawPlan.continuityRequirements
          : ch.plan.continuityRequirements || [],
        scenes: normalizedScenes.length > 0 ? normalizedScenes : ch.plan.scenes,
        approvalStatus: p.autoApprovePlan !== false ? "approved" : "pending",
        updatedAt: new Date().toISOString(),
      };
      const nextCh: ChapterEntry = { ...ch, plan: nextPlan };
      project = replaceChapter(project, nextCh);
      return {
        output: {
          chapterNumber,
          chapterTitle: nextCh.title,
          objective: nextPlan.objective,
          closingHook: nextPlan.closingHook,
          allowedReveals: nextPlan.allowedReveals,
          continuityRequirements: nextPlan.continuityRequirements,
          planApproved: nextPlan.approvalStatus === "approved",
          scenesCount: nextPlan.scenes?.length || 0,
          plan: nextPlan,
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          "arc-bind": `ربط الفصل ${chapterNumber}`,
          "plan-scenes": `${nextPlan.scenes?.length || 0} مشاهد مخططة`,
          approve: nextPlan.approvalStatus === "approved" ? "معتمدة تلقائياً" : "بانتظار الاعتماد",
        }),
        itemCount: nextPlan.scenes?.length || 1,
        durationMs: Date.now() - startedAt,
      };
    }

    case "chapter_drafter": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const ch = ensured.chapter;
      const targetPanelCount = Math.min(30, Math.max(4, Number(p.targetPanelCount ?? upstreamInput.targetPanelCount ?? 13)));
      const ragSnippets =
        p.useRagContext !== false && Array.isArray(upstreamInput.ragSnippets)
          ? (upstreamInput.ragSnippets as string[])
          : undefined;
      const approvedPlan: ChapterPlan = {
        ...ch.plan,
        approvalStatus: "approved",
      };
      const prevCh = project.chapters.find((c) => c.number === chapterNumber - 1);
      const data = await postJson<{
        draftText?: string;
        text?: string;
        structuredBeats?: StructuredDraftBeat[];
        data?: { draftText?: string; structuredBeats?: StructuredDraftBeat[] };
      }>(
        "/api/studio/draft-chapter",
        {
          projectTitle: project.title,
          chapterNumber,
          chapterTitle: ch.title,
          plan: approvedPlan,
          planApproved: true,
          prevRecap: prevCh ? getActiveDraftText(prevCh).slice(0, 600) : "",
          canonFacts: (project.worldFacts || []).map((f) => f.fact),
          characters: project.characters,
          outfits: project.outfits,
          environments: project.environments,
          arcContext: resolveChapterArcContext(project, ch),
          guardrails: resolveGuardrails(project),
          avoids: project.discovery.avoids || "",
          tone: String(p.tone || project.discovery.tone || "درامي مشحون"),
          discovery: project.discovery,
          synopsis: project.synopsis,
          narrativeToneMode: project.narrativeToneMode || "auto",
          targetPanelCount,
          providerId: textProviderId,
          modelOverride: textModel,
          ragSnippets,
        },
        signal,
      );
      const rawBeats = data.structuredBeats || data.data?.structuredBeats;
      const normalizedBeats = normalizeStructuredDraftBeats(
        rawBeats,
        project.characters,
        approvedPlan.scenes[0]?.locationName || project.environments[0]?.name || "",
      );
      const draftText = String(
        data.draftText ||
          data.data?.draftText ||
          data.text ||
          (normalizedBeats.length > 0 ? formatStructuredBeatsAsProse(normalizedBeats) : ""),
      ).trim();
      const nextRevNum = (ch.revisions?.length || 0) + 1;
      const newRev: ChapterRevision = {
        id: `rev-${chapterNumber}-${Date.now().toString(36)}`,
        revisionNumber: nextRevNum,
        sourceLabel: `مسودة عقدة #${nextRevNum}`,
        text: draftText,
        structuredBeats: normalizedBeats.length > 0 ? normalizedBeats : undefined,
        recapAfter: draftText.slice(0, 220),
        providerRunId: null,
        note: `مولّدة عبر مسار العقد (${normalizedBeats.length} نبضة مهيكلة)`,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        approvalStatus: "approved",
      };
      const nextCh: ChapterEntry = {
        ...ch,
        plan: approvedPlan,
        revisions: [...(ch.revisions || []), newRev],
        activeRevisionId: newRev.id,
      };
      project = replaceChapter(project, nextCh);
      return {
        output: {
          chapterNumber,
          revisionId: newRev.id,
          textLength: draftText.length,
          structuredBeatsCount: normalizedBeats.length,
          structuredBeats: normalizedBeats,
          previewText: draftText.slice(0, 1200),
          draftText,
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          "gate-plan": "الخطة معتمدة",
          "draft-prose": `${normalizedBeats.length} نبضة · ${draftText.length} حرف`,
          "lock-terms": "تم حفظ المسودة المهيكلة",
        }),
        itemCount: normalizedBeats.length || nextRevNum,
        durationMs: Date.now() - startedAt,
      };
    }

    case "continuity_auditor": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      let ch = ensured.chapter;
      let draftText = String(upstreamInput.draftText || getActiveDraftText(ch) || "");
      const activeRev =
        ch.revisions.find((r) => r.id === ch.activeRevisionId) ||
        ch.revisions[ch.revisions.length - 1];
      let currentBeats = Array.isArray(upstreamInput.structuredBeats)
        ? (upstreamInput.structuredBeats as StructuredDraftBeat[])
        : activeRev?.structuredBeats || [];
      if (!draftText.trim()) {
        throw new Error("لا توجد مسودة نصية للفصل لإجراء تدقيق الاستمرارية.");
      }
      const arcContext = resolveChapterArcContext(project, ch);
      const guardrails = resolveGuardrails(project);
      const localIssues = runLocalContinuityAudit(project, ch, draftText);
      const remote = await postJson<{ data?: { summary?: string; issues?: ContinuityIssue[] }; summary?: string; issues?: ContinuityIssue[] }>(
        "/api/studio/audit-continuity",
        {
          chapterNumber,
          textToAudit: draftText,
          chapterPlan: ch.plan,
          arcContext,
          guardrails,
          canonFacts: (project.worldFacts || []).map((f) => f.fact),
          characters: project.characters,
          outfits: project.outfits,
          avoids: project.discovery.avoids || "",
          providerId: textProviderId,
          modelOverride: textModel,
        },
        signal,
      );
      const remoteIssues = remote.data?.issues || remote.issues || [];
      const remoteSummary = remote.data?.summary || remote.summary || "";
      let combined = [...localIssues, ...remoteIssues];
      let appliedFixes: string[] = [];
      let fixedSummary = "";

      // Auto-fix detected issues inside the draft + structuredBeats so downstream nodes receive a clean draft
      if (combined.length > 0 && p.autoFix !== false) {
        try {
          const fixRes = await postJson<{
            data?: {
              draftText?: string;
              structuredBeats?: StructuredDraftBeat[];
              fixedSummary?: string;
              appliedFixes?: string[];
            };
          }>(
            "/api/studio/fix-continuity-issues",
            {
              chapterNumber,
              chapterTitle: ch.title,
              draftText,
              structuredBeats: currentBeats,
              issues: combined.map((iss) => ({
                severity: iss.severity,
                category: iss.category,
                explanation: iss.explanation,
                suggestion: iss.suggestion,
              })),
              chapterPlan: ch.plan,
              arcContext,
              guardrails,
              canonFacts: project.worldFacts,
              characters: project.characters.map((c) => ({
                id: c.id,
                canonicalName: c.canonicalName,
                aliases: Array.isArray(c.aliases) ? c.aliases : [],
                name: c.canonicalName,
                role: c.role,
                injuries: c.currentInjuries,
                visualFixed: c.visualFixed,
              })),
              outfits: project.outfits,
              environments: project.environments,
              providerId: textProviderId,
              modelOverride: textModel,
            },
            signal,
          );
          if (fixRes.data?.draftText?.trim()) {
            draftText = fixRes.data.draftText.trim();
            if (Array.isArray(fixRes.data.structuredBeats) && fixRes.data.structuredBeats.length > 0) {
              currentBeats = fixRes.data.structuredBeats;
            }
            appliedFixes = Array.isArray(fixRes.data.appliedFixes) ? fixRes.data.appliedFixes : [];
            fixedSummary = fixRes.data.fixedSummary || `تم إصلاح ${combined.length} ملاحظة تلقائيًا.`;
            const nextRevNum =
              ch.revisions.length > 0
                ? Math.max(...ch.revisions.map((r) => r.revisionNumber)) + 1
                : 1;
            const nowIso = new Date().toISOString();
            const fixedRev: ChapterRevision = {
              id: `rev-fix-${chapterNumber}-${Date.now().toString(36)}`,
              revisionNumber: nextRevNum,
              sourceLabel: `إصلاح استمرارية تلقائي (عقدة n8n) #${nextRevNum}`,
              text: draftText,
              structuredBeats: currentBeats.length > 0 ? currentBeats : undefined,
              recapAfter: activeRev?.recapAfter || draftText.slice(0, 220),
              providerRunId: null,
              note: appliedFixes.length > 0 ? `${fixedSummary} — (${appliedFixes.join(" · ")})` : fixedSummary,
              createdAt: nowIso,
              updatedAt: nowIso,
              approvalStatus: "approved",
            };
            ch = {
              ...ch,
              revisions: [...(ch.revisions || []), fixedRev],
              activeRevisionId: fixedRev.id,
            };
            // Re-run local checks against the patched draft & structuredBeats
            combined = runLocalContinuityAudit(project, ch, draftText);
          }
        } catch {
          // Keep original issues if auto-fix call fails transiently
        }
      }

      const nextCh: ChapterEntry = { ...ch, continuityIssues: combined };
      project = replaceChapter(project, nextCh);
      return {
        output: {
          chapterNumber,
          summary: fixedSummary || remoteSummary || `تم فحص الاستمرارية (${combined.length} ملاحظة).`,
          issuesCount: combined.length,
          issues: combined,
          appliedFixes,
          draftText,
          structuredBeats: currentBeats,
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: combined.some((i) => i.severity === "error") ? "warning" : "done",
        subSteps: doneSteps(node.subSteps, {
          "local-audit": `${localIssues.length} فحص محلي`,
          "llm-audit": appliedFixes.length > 0 ? `تم إصلاح ${appliedFixes.length} تلقائيًا` : `${remoteIssues.length} ملاحظات درامية`,
        }),
        itemCount: appliedFixes.length || combined.length,
        durationMs: Date.now() - startedAt,
      };
    }

    case "bible_extractor": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const ch = ensured.chapter;
      const draftText = String(upstreamInput.draftText || getActiveDraftText(ch) || "");
      const localExtracted = extractBibleLocallyFromProject(project, ch.id);
      let extracted: ExtractedBiblePayload;
      try {
        const remote = await postJson<{ data?: ExtractedBiblePayload; extracted?: ExtractedBiblePayload } & ExtractedBiblePayload>(
          "/api/studio/extract-bible",
          {
            projectTitle: project.title,
            styleProfile: project.styleProfile,
            discovery: project.discovery,
            synopsis: project.synopsis,
            outline: project.outline,
            seasonArcs: project.seasonArcs,
            chapterNumber,
            chapterTitle: ch.title,
            chapterPlan: ch.plan,
            allChapterPlans: project.chapters.map((c) => c.plan),
            draftText,
            existingCharacters: project.characters,
            existingEnvironments: project.environments,
            existingPropCards: (project.propCards || []).map((pr) => pr.name),
            providerId: textProviderId,
            modelOverride: textModel,
          },
          signal,
        );
        const aiPayload = remote.data || remote.extracted || remote;
        extracted = {
          ...aiPayload,
          propCards: [
            ...(aiPayload.propCards || []),
            ...(localExtracted.propCards || []),
          ],
        };
      } catch {
        extracted = localExtracted;
      }
      if (p.mergeWithExisting !== false) {
        project = mergeExtractedBible(project, extracted, chapterNumber).project;
      }
      const updatedCh = project.chapters.find((c) => c.id === ch.id) || ch;
      const presence = computeChapterPresenceSummary(project, updatedCh);
      const lockedCh: ChapterEntry = {
        ...updatedCh,
        referenceLock: {
          lockedAt: new Date().toISOString(),
          draftRevisionId: updatedCh.activeRevisionId,
          presentCharacterIds: presence.presentCharacterIds,
          offscreenCharacterNames: presence.offscreenCharacterNames,
          usedEnvironmentIds: presence.usedEnvironmentIds,
          extractedPropsCount: presence.requiredPropNames.length,
        },
      };
      project = replaceChapter(project, lockedCh);
      return {
        output: {
          chapterNumber,
          charactersCount: project.characters.length,
          environmentsCount: project.environments.length,
          propCardsCount: (project.propCards || []).length,
          outfitsCount: project.outfits.length,
          presentCharacterIds: presence.presentCharacterIds,
          offscreenCharacterNames: presence.offscreenCharacterNames,
          usedEnvironmentIds: presence.usedEnvironmentIds,
          characters: project.characters.map((c) => ({
            id: c.id,
            name: c.canonicalName,
            role: c.role,
            portraitUrl: c.portraitUrl,
          })),
          environments: project.environments.map((e) => ({
            id: e.id,
            name: e.name,
            referenceUrl: e.referenceUrl,
          })),
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          "extract-chars": `${project.characters.length} شخصية (${presence.presentCharacterIds.length} حاضر)`,
          "extract-envs": `${project.environments.length} بيئة · ${(project.propCards || []).length} مقتنى`,
          "lock-cards": `استُبعد ${presence.offscreenCharacterNames.length} مذكور خارج الكادر`,
        }),
        itemCount: project.characters.length + project.environments.length + (project.propCards || []).length,
        durationMs: Date.now() - startedAt,
      };
    }

    case "reference_generator": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const ch = ensured.chapter;
      const hasDraft = ch.revisions.length > 0 && Boolean(getActiveDraftText(ch).trim());
      if (p.requireDraftLock !== false && !hasDraft) {
        return {
          output: {
            chapterNumber,
            skipped: true,
            reason: "يجب إنشاء مسودة الفصل والاتساق أولاً لتحديد الشخصيات الحاضرة والمواقع المستخدمة قبل توليد صور المراجع.",
          },
          updatedProject: project,
          activeOutputPort: "main",
          status: "warning",
          subSteps: doneSteps(node.subSteps, {
            "check-lock": "لا توجد مسودة بعد — تم الحجب الوقائي",
            "gen-char-refs": "تم التجاوز",
            "gen-env-refs": "تم التجاوز",
          }),
          itemCount: 0,
          durationMs: Date.now() - startedAt,
        };
      }

      const presence = computeChapterPresenceSummary(project, ch);
      const targetCharIds =
        p.onlyPresentCast !== false
          ? presence.presentCharacterIds
          : project.characters.map((c) => c.id);
      const targetEnvIds = presence.usedEnvironmentIds.length > 0
        ? presence.usedEnvironmentIds
        : project.environments.slice(0, 2).map((e) => e.id);

      const alreadyReadyChars = targetCharIds.filter((cid) => Boolean(project.characters.find((c) => c.id === cid)?.portraitUrl)).length;
      const alreadyReadyEnvs = targetEnvIds.filter((eid) => Boolean(project.environments.find((e) => e.id === eid)?.referenceUrl)).length;

      const resolvedAdapter = resolveImageAdapter(imageProviderId);
      const guardrails = resolveGuardrails(project);
      let charRefsGen = 0;
      let envRefsGen = 0;
      let splitCount = 0;

      if (p.generateCharacters !== false) {
        for (const cid of targetCharIds) {
          if (signal?.aborted) break;
          const char = project.characters.find((c) => c.id === cid);
          if (!char || char.portraitUrl) continue;
          try {
            const sheet = compileCharacterSheetPrompt(project, char, chapterNumber);
            if (imageProviderId === "gemini-web-bridge") {
              await postJson(
                "/api/bridge/jobs",
                {
                  projectId: project.id,
                  chapterId: ch.id,
                  panelId: `char-${char.id}`,
                  panelOrder: 0,
                  prompt: sheet.prompt,
                  compactPrompt: `Character reference portrait sheet for ${char.canonicalName}`,
                  negativePrompt: sheet.negativePrompt,
                  aspectRatio: sheet.aspectRatio || "1:1",
                  references: [],
                },
                signal,
              );
              charRefsGen += 1;
              continue;
            }

            const imgRes = await postJson<{ imageUrl?: string }>(
              "/api/providers/image-preview",
              {
                adapter: resolvedAdapter,
                modelOverride: imageModel,
                prompt: sheet.prompt,
                negativePrompt: sheet.negativePrompt,
                size: sheet.size,
                aspectRatio: sheet.aspectRatio,
                guardrails,
                persistTarget: {
                  projectId: project.id,
                  kind: "character-portrait",
                  entityId: char.id,
                  sheetLayout: sheet.layout,
                },
              },
              signal,
            );
            if (imgRes.imageUrl) {
              charRefsGen += 1;
              project = {
                ...project,
                characters: project.characters.map((c) =>
                  c.id === char.id
                    ? { ...c, portraitUrl: imgRes.imageUrl!, sheetLayout: sheet.layout }
                    : c,
                ),
              };
            }
          } catch {
            // Continue with next reference
          }
        }
      }

      if (p.generateEnvironments !== false) {
        for (const eid of targetEnvIds) {
          if (signal?.aborted) break;
          const env = project.environments.find((e) => e.id === eid);
          if (!env || env.referenceUrl) continue;
          try {
            const envSheet = compileEnvironmentSheetPrompt(project, env);
            if (imageProviderId === "gemini-web-bridge") {
              await postJson(
                "/api/bridge/jobs",
                {
                  projectId: project.id,
                  chapterId: ch.id,
                  panelId: `env-${env.id}`,
                  panelOrder: 0,
                  prompt: envSheet.prompt,
                  compactPrompt: `Environment concept background reference sheet for ${env.name}`,
                  negativePrompt: envSheet.negativePrompt,
                  aspectRatio: envSheet.aspectRatio || "16:9",
                  references: [],
                },
                signal,
              );
              envRefsGen += 1;
              continue;
            }

            const imgRes = await postJson<{ imageUrl?: string }>(
              "/api/providers/image-preview",
              {
                adapter: resolvedAdapter,
                modelOverride: imageModel,
                prompt: envSheet.prompt,
                negativePrompt: envSheet.negativePrompt,
                size: envSheet.size,
                aspectRatio: envSheet.aspectRatio,
                guardrails,
                persistTarget: {
                  projectId: project.id,
                  kind: "environment-ref",
                  entityId: env.id,
                },
              },
              signal,
            );
            if (imgRes.imageUrl) {
              envRefsGen += 1;
              let nextAngles = env.referenceAngles;
              if (env.sheetMode === "multi-angle-sheet") {
                try {
                  const splitRes = await postJson<{
                    angles?: { establishing: string; reverse: string; depth: string; splitAt: string };
                  }>(
                    "/api/environments/split-angles",
                    {
                      referenceUrl: imgRes.imageUrl,
                      projectId: project.id,
                      environmentId: env.id,
                    },
                    signal,
                  );
                  if (splitRes.angles) {
                    nextAngles = splitRes.angles;
                    splitCount += 1;
                  }
                } catch {
                  // Non-fatal
                }
              }
              project = {
                ...project,
                environments: project.environments.map((e) =>
                  e.id === env.id
                    ? { ...e, referenceUrl: imgRes.imageUrl!, referenceAngles: nextAngles }
                    : e,
                ),
              };
            }
          } catch {
            // Continue with next env
          }
        }
      }

      const freshCh = project.chapters.find((c) => c.id === ch.id) || ch;
      project = replaceChapter(project, {
        ...freshCh,
        referenceLock: {
          lockedAt: new Date().toISOString(),
          draftRevisionId: freshCh.activeRevisionId,
          presentCharacterIds: presence.presentCharacterIds,
          offscreenCharacterNames: presence.offscreenCharacterNames,
          usedEnvironmentIds: presence.usedEnvironmentIds,
          extractedPropsCount: presence.requiredPropNames.length,
        },
      });

      return {
        output: {
          chapterNumber,
          source: presence.source,
          presentCharacterCount: presence.presentCharacterIds.length,
          offscreenExcluded: presence.offscreenCharacterNames,
          usedEnvironmentCount: targetEnvIds.length,
          generatedCharacterRefs: charRefsGen,
          generatedEnvironmentRefs: envRefsGen,
          splitAngleSheets: splitCount,
          note: charRefsGen === 0 && envRefsGen === 0
            ? "جميع صور الشخصيات والمواقع المطلوبة جاهزة بالفعل — تم التمرير للوحات مباشرة."
            : imageProviderId === "gemini-web-bridge"
              ? "تم إرسال أوراق الشخصيات والبيئات الناقصة إلى طابور جمناي ويب بنجاح."
              : "تم توليد وتحديث صور الشخصيات والمواقع الناقصة بنجاح.",
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          "check-lock": `حاضرون: ${presence.presentCharacterIds.length} · مستبعدون: ${presence.offscreenCharacterNames.length}`,
          "gen-char-refs": charRefsGen > 0
            ? (imageProviderId === "gemini-web-bridge" ? `أُرسلت ${charRefsGen} ورقة شخصية إلى جمناي ويب` : `تم توليد ${charRefsGen} ورقة شخصية`)
            : `كل أوراق الشخصيات الحاضرة جاهزة (${alreadyReadyChars})`,
          "gen-env-refs": envRefsGen > 0
            ? (imageProviderId === "gemini-web-bridge" ? `أُرسلت ${envRefsGen} ورقة بيئة إلى جمناي ويب` : `تم توليد ${envRefsGen} ورقة بيئة`)
            : `كل أوراق المواقع جاهزة (${alreadyReadyEnvs})`,
        }),
        itemCount: charRefsGen + envRefsGen,
        durationMs: Date.now() - startedAt,
      };
    }

    case "pose_bank_generator": {
      const char =
        project.characters.find((c) => c.id === String(p.characterId || "").trim()) ||
        project.characters.find((c) => Boolean(c.portraitUrl)) ||
        project.characters[0];
      if (!char) {
        throw new Error("أضف أو استخرج شخصية واحدة على الأقل قبل توليد بنك الوضعيات.");
      }
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const data = await postJson<{
        asset?: NonNullable<StudioProject["poseAssets"]>[number];
      }>(
        "/api/studio/generate-pose-bank",
        {
          projectId: project.id,
          characterId: char.id,
          chapterId: ensured.chapter.id,
          graspType: String(p.graspType || "rest"),
          poseCount: Math.min(6, Math.max(4, Number(p.poseCount) || 4)),
          modelOverride: imageModel,
        },
        signal,
      );
      if (data.asset) {
        project = {
          ...project,
          poseAssets: [data.asset, ...(project.poseAssets || []).filter((a) => a.id !== data.asset!.id)],
          updatedAt: new Date().toISOString(),
        };
      }
      return {
        output: {
          characterName: char.canonicalName,
          assetId: data.asset?.id,
          sheetUrl: data.asset?.sheetUrl,
          itemsCount: data.asset?.poses?.length || 0,
          items: data.asset?.poses || [],
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          "select-char": char.canonicalName,
          "gen-sheet": "تم توليد شبكة الوضعيات",
          cutouts: `${data.asset?.poses?.length || 0} شرائح مقصوصة`,
        }),
        itemCount: data.asset?.poses?.length || 0,
        durationMs: Date.now() - startedAt,
      };
    }

    case "env_angle_splitter": {
      const env =
        project.environments.find((e) => e.id === String(p.environmentId || "").trim()) ||
        project.environments.find((e) => Boolean(e.referenceUrl)) ||
        project.environments[0];
      if (!env || !env.referenceUrl) {
        return {
          output: {
            skipped: true,
            reason: "لا توجد بيئة تحتوي على صورة مرجعية لتقسيم زواياها بعد.",
          },
          updatedProject: project,
          activeOutputPort: "main",
          status: "warning",
          subSteps: doneSteps(node.subSteps, {
            "pick-env": env?.name || "بدون صورة مرجعية",
            "split-3": "تم التجاوز",
          }),
          itemCount: 0,
          durationMs: Date.now() - startedAt,
        };
      }
      const data = await postJson<{
        angles?: { establishing: string; reverse: string; depth: string; splitAt: string };
      }>(
        "/api/environments/split-angles",
        { referenceUrl: env.referenceUrl },
        signal,
      );
      if (data.angles) {
        project = {
          ...project,
          environments: project.environments.map((e) =>
            e.id === env.id ? { ...e, referenceAngles: data.angles } : e,
          ),
          updatedAt: new Date().toISOString(),
        };
      }
      return {
        output: {
          environmentName: env.name,
          angles: data.angles,
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          "pick-env": env.name,
          "split-3": "Establishing · Reverse · Depth",
        }),
        itemCount: 3,
        durationMs: Date.now() - startedAt,
      };
    }

    case "storyboard_splitter": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const ch = ensured.chapter;
      const activeRev =
        ch.revisions.find((r) => r.id === ch.activeRevisionId) ||
        ch.revisions[ch.revisions.length - 1];
      const structuredBeats =
        Array.isArray(upstreamInput.structuredBeats) && upstreamInput.structuredBeats.length > 0
          ? (upstreamInput.structuredBeats as StructuredDraftBeat[])
          : activeRev?.structuredBeats;
      const draftText = String(upstreamInput.draftText || getActiveDraftText(ch) || "");
      if (!draftText.trim() && (!structuredBeats || structuredBeats.length === 0)) {
        throw new Error("يلزم وجود مسودة نصية أو نبضات مهيكلة للفصل قبل تقسيم اللوحات.");
      }
      const targetPanelCount = Math.min(30, Math.max(4, Number(p.targetPanelCount ?? upstreamInput.targetPanelCount ?? 13)));
      const data = await postJson<{
        panels?: Array<
          StoryboardPanel & {
            handsOnlyCharacterNames?: string[];
            activePropName?: string;
            screenOverlays?: ScreenOverlaySpec[];
          }
        >;
        data?: {
          panels?: Array<
            StoryboardPanel & {
              handsOnlyCharacterNames?: string[];
              activePropName?: string;
              screenOverlays?: ScreenOverlaySpec[];
            }
          >;
        };
      }>(
        "/api/studio/generate-storyboard",
        {
          chapterNumber,
          chapterPlan: ch.plan,
          structuredBeats,
          draftText,
          propCards: project.propCards || [],
          characters: project.characters,
          outfits: project.outfits,
          environments: project.environments,
          motionRules: project.motionRules,
          styleProfile: project.styleProfile,
          providerId: textProviderId,
          modelOverride: textModel,
          targetPanelCount,
        },
        signal,
      );
      const ALLOWED_OV = new Set<ScreenOverlayTemplate>([
        "chat",
        "call",
        "notification",
        "document",
        "map",
        "clock",
        "cctv",
      ]);
      const rawReturned = data.panels || data.data?.panels || [];
      const rawPanels: StoryboardPanel[] = (Array.isArray(rawReturned) ? rawReturned : []).map((pan, idx) => {
        const handsIds = Array.isArray(pan.handsOnlyCharacterNames)
          ? pan.handsOnlyCharacterNames
              .map((nm) =>
                project.characters.find(
                  (c) =>
                    c.canonicalName.toLowerCase() === nm.trim().toLowerCase() ||
                    c.canonicalName.toLowerCase().includes(nm.trim().toLowerCase()),
                )?.id,
              )
              .filter((id): id is string => Boolean(id))
          : pan.handsOnlyCharacterIds;
        const matchedProp = (project.propCards || []).find((pr) =>
          pan.activePropName && pr.name.toLowerCase().includes(pan.activePropName.trim().toLowerCase()),
        );
        const timelineMode: TimelineMode =
          pan.timelineMode === "flashback" || pan.timelineMode === "future" || pan.timelineMode === "parallel"
            ? pan.timelineMode
            : "present";
        const overlays: ScreenOverlaySpec[] | undefined =
          Array.isArray(pan.screenOverlays) && pan.screenOverlays.length > 0
            ? pan.screenOverlays.slice(0, 2).map((ov, oIdx) => ({
                id: ov.id || `ov-wf-${Date.now()}-${idx}-${oIdx}`,
                template: ov.template && ALLOWED_OV.has(ov.template) ? ov.template : "chat",
                title: ov.title || undefined,
                bodyAr: ov.bodyAr || "",
                timestampText: ov.timestampText || undefined,
                xPercent: ov.xPercent ?? 56,
                yPercent: ov.yPercent ?? 12 + oIdx * 28,
                widthPercent: ov.widthPercent ?? 34,
                theme: ov.theme || "dark",
              }))
            : undefined;
        return {
          ...pan,
          id: pan.id || `pan-wf-${Date.now()}-${idx}`,
          orderIndex: pan.orderIndex || idx + 1,
          handsOnlyCharacterIds: handsIds && handsIds.length > 0 ? handsIds : undefined,
          offscreenCharacterNames: Array.isArray(pan.offscreenCharacterNames)
            ? pan.offscreenCharacterNames.filter(Boolean)
            : undefined,
          activePropId: pan.activePropId || matchedProp?.id,
          graspType: pan.graspType || (matchedProp ? inferGraspForText(pan.action || "") : undefined),
          timelineMode,
          screenOverlays: overlays,
        };
      });
      const bound = autoBindPanelsToChapterBible(project, chapterNumber, ch.plan, rawPanels);
      const promptMap = new Map<string, string>();
      const styledPanels: StoryboardPanel[] = bound.panels.map((pan) => {
        const nextBubbles =
          p.autoAssignBubbles !== false
            ? assignDynamicBubbleStylesForPanel({
                bubbles: pan.bubbles || [],
                action: pan.action,
                colorMood: pan.colorMood,
                lighting: pan.lighting,
                shotType: pan.shotType,
                timelineMode: pan.timelineMode,
                genre: project.discovery?.primaryGenre,
              })
            : pan.bubbles;
        const compiled = compilePanelPrompt(project, { ...pan, bubbles: nextBubbles }, ch);
        promptMap.set(pan.id, compiled.precisionPrompt || compiled.compactImagePrompt);
        return {
          ...pan,
          bubbles: nextBubbles,
        };
      });
      const nextCh: ChapterEntry = { ...ch, panels: styledPanels };
      project = replaceChapter(project, nextCh);
      return {
        output: {
          chapterNumber,
          panelsCount: styledPanels.length,
          boundCharactersCount: bound.boundCharactersCount,
          strippedGhostCount: bound.strippedGhostCount,
          panels: styledPanels.map((pan) => ({
            id: pan.id,
            orderIndex: pan.orderIndex,
            shotType: pan.shotType,
            action: pan.action,
            offscreenCharacterNames: pan.offscreenCharacterNames || [],
            bubblesCount: pan.bubbles?.length || 0,
            promptPreview: (promptMap.get(pan.id) || "").slice(0, 240),
          })),
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          "split-beats": `${styledPanels.length} لوحة`,
          "bind-refs": `ربط ${bound.boundCharactersCount} شخصية · استُبعد ${bound.strippedGhostCount} شبح`,
          "compile-prompts": "تم تجميع البرومبت والفقاعات والشاشات",
        }),
        itemCount: styledPanels.length,
        durationMs: Date.now() - startedAt,
      };
    }

    case "narrative_gate": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const ch = ensured.chapter;
      if (ch.panels.length === 0) {
        throw new Error("لا توجد لوحات في الفصل لفحص بوابة السرد.");
      }
      const anchors = buildSceneAnchorsForChapter(project, ch);
      const report = runNarrativeGateCheck(project, ch);
      if (report.status === "blocked" && p.overrideNarrativeGate) {
        report.status = "override";
        report.summaryAr = "تم تجاوز بوابة السرد يدوياً من إعدادات العقدة.";
      }
      const laneCounts = { reuse: 0, guided: 0, hero: 0 };
      const nextPanels = ch.panels.map((pan, idx) => {
        const lane = classifyPanelLane(pan, ch, idx);
        laneCounts[lane.lane] += 1;
        return {
          ...pan,
          renderLane: lane.lane,
          laneReasonAr: lane.reasonAr,
        };
      });
      const nextCh: ChapterEntry = {
        ...ch,
        sceneAnchors: anchors,
        narrativeGate: report,
        panels: nextPanels,
      };
      project = replaceChapter(project, nextCh);
      const blocked = p.enableNarrativeGate !== false && report.status === "blocked";
      return {
        output: {
          chapterNumber,
          gateStatus: report.status,
          summaryAr: report.summaryAr,
          anchorsCount: anchors.length,
          laneCounts,
          issues: report.issues,
        },
        updatedProject: project,
        activeOutputPort: blocked ? "blocked" : "pass",
        status: blocked ? "blocked" : "done",
        subSteps: doneSteps(node.subSteps, {
          "scene-anchors": `${anchors.length} مرساة مشهد`,
          "lane-classify": `Reuse:${laneCounts.reuse} · Guided:${laneCounts.guided} · Hero:${laneCounts.hero}`,
          "gate-verdict": blocked ? "محجوب: يحتاج مراجعة" : "تم التمرير بنجاح",
        }),
        itemCount: nextPanels.length,
        durationMs: Date.now() - startedAt,
      };
    }

    case "panel_image_renderer": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const ch = ensured.chapter;
      if (ch.panels.length === 0) {
        throw new Error("قسم الفصل إلى لوحات أولاً قبل توليد الصور.");
      }
      const maxRender = Math.min(20, Math.max(1, Number(p.maxPanelsToRender) || 3));
      const filterMode = String(p.panelFilter || "missing-only");
      const targets = ch.panels
        .filter((pan) => {
          if (filterMode === "missing-only") return !pan.imageUrl;
          if (filterMode === "hero-only") return pan.renderLane === "hero" || pan.panelFormat === "splash";
          return true;
        })
        .slice(0, maxRender);

      const imageProviderId = String(p.imageProviderId || project.selectedImageProviderId || "gemini-image");
      const resolvedAdapter = resolveImageAdapter(imageProviderId);
      const imageModel = String(p.imageModel || project.selectedImageModel || "");
      const caps = resolveProviderCapabilities(resolvedAdapter, imageModel);
      let currentPanels = [...ch.panels];
      let renderedCount = 0;
      let failedCount = 0;
      const renderedPanels: Array<{ id: string; orderIndex: number; imageUrl?: string; error?: string }> = [];

      if (imageProviderId === "gemini-web-bridge") {
        for (const pan of targets) {
          if (signal?.aborted) break;
          const compiled = compilePanelPrompt(project, pan, ch);
          const prioritizedChars = prioritizePanelCharacters(project, pan).slice(0, 3);
          const references: Array<{ name: string; kind: "character" | "environment" | "prop"; url: string }> =
            prioritizedChars.map((c) => ({
              name: c.canonicalName,
              kind: "character" as const,
              url: c.portraitUrl || getFallbackReferenceDataUrl(c.canonicalName, "character"),
            }));
          const env = project.environments.find((e) => e.id === pan.environmentId);
          if (env) {
            references.push({
              name: env.name,
              kind: "environment",
              url: env.referenceUrl || getFallbackReferenceDataUrl(env.name, "environment"),
            });
          }
          if (pan.activePropId) {
            const prop = (project.propCards || []).find((pr) => pr.id === pan.activePropId);
            if (prop) {
              references.push({
                name: prop.name,
                kind: "prop",
                url: prop.heroImageUrl || getFallbackReferenceDataUrl(prop.name, "prop"),
              });
            }
          }
          await postJson(
            "/api/bridge/jobs",
            {
              projectId: project.id,
              chapterId: ch.id,
              panelId: pan.id,
              panelOrder: pan.orderIndex,
              prompt: compiled.precisionPrompt || compiled.structuredText,
              compactPrompt: compiled.compactImagePrompt,
              negativePrompt: compiled.precisionNegative || compiled.negativePrompt,
              aspectRatio: pan.panelFormat === "wide" ? "16:9" : pan.panelFormat === "square" ? "1:1" : "2:3",
              references,
            },
            signal,
          );
          renderedCount += 1;
        }
        return {
          output: {
            chapterNumber,
            renderedCount,
            mode: "gemini-web-bridge",
            note: `أُرسلت ${renderedCount} لوحة إلى طابور جمناي ويب بنجاح.`,
          },
          updatedProject: project,
          activeOutputPort: "main",
          status: "done",
          subSteps: doneSteps(node.subSteps, {
            "prep-batches": `${renderedCount} لوحة مستهدفة`,
            "render-pass": `أُرسلت ${renderedCount} لوحة إلى طابور جمناي ويب`,
            "check-quality": "جاهزة للتنفيذ التلقائي عبر الإضافة",
          }),
          itemCount: renderedCount,
          durationMs: Date.now() - startedAt,
        };
      }

      for (const pan of targets) {
        if (signal?.aborted) break;
        const compiled = compilePanelPrompt(project, pan, ch);
        const prioritizedChars = prioritizePanelCharacters(project, pan).slice(0, Math.max(1, caps.maxImageRefs));
        const characterReferences = prioritizedChars
          .filter((c) => Boolean(c.portraitUrl))
          .map((c) => ({ id: c.id, name: c.canonicalName, url: c.portraitUrl! }));
        const env = project.environments.find((e) => e.id === pan.environmentId);
        const environmentReference = env?.referenceUrl
          ? { id: env.id, name: env.name, url: env.referenceUrl }
          : null;
        const aspectRatio =
          pan.panelFormat === "wide"
            ? "16:9"
            : pan.panelFormat === "square"
              ? "1:1"
              : pan.panelFormat === "tall" || pan.panelFormat === "splash"
                ? "9:16"
                : "2:3";
        try {
          const imgRes = await postJson<{ imageUrl?: string; model?: string }>(
            "/api/providers/image-preview",
            {
              adapter: resolvedAdapter,
              modelOverride: imageModel,
              promptMode: "precision",
              prompt: compiled.precisionPrompt || compiled.structuredText,
              compactPrompt: compiled.precisionPrompt || compiled.compactImagePrompt,
              negativePrompt: compiled.precisionNegative || compiled.negativePrompt,
              size: resolveChapterSize(ch.standardSize).openaiSize,
              aspectRatio,
              shotType: pan.shotType || "",
              cameraAngle: pan.cameraAngle || "",
              seed: pan.seed,
              strictReferenceLock: project.strictReferenceLock ?? true,
              characterReferences,
              environmentReference,
              guardrails: resolveGuardrails(project),
              persistTarget: {
                projectId: project.id,
                kind: "panel-image",
                chapterId: ch.id,
                entityId: pan.id,
              },
            },
            signal,
          );
          if (imgRes.imageUrl) {
            renderedCount += 1;
            const now = new Date().toISOString();
            currentPanels = currentPanels.map((item) =>
              item.id === pan.id
                ? {
                    ...item,
                    imageUrl: imgRes.imageUrl!,
                    imageUpdatedAt: now,
                    modelUsed: imgRes.model || imageModel || item.modelUsed,
                    gateStatus: "generated" as const,
                  }
                : item,
            );
            renderedPanels.push({ id: pan.id, orderIndex: pan.orderIndex, imageUrl: imgRes.imageUrl });
          } else {
            failedCount += 1;
            renderedPanels.push({ id: pan.id, orderIndex: pan.orderIndex, error: "لم تُرجع صورة" });
          }
        } catch (err) {
          failedCount += 1;
          renderedPanels.push({
            id: pan.id,
            orderIndex: pan.orderIndex,
            error: err instanceof Error ? err.message : "فشل التوليد",
          });
        }
      }

      const nextCh: ChapterEntry = { ...ch, panels: currentPanels };
      project = replaceChapter(project, nextCh);
      return {
        output: {
          chapterNumber,
          targetsCount: targets.length,
          renderedCount,
          failedCount,
          renderedPanels,
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: failedCount > 0 && renderedCount === 0 ? "error" : failedCount > 0 ? "warning" : "done",
        subSteps: doneSteps(node.subSteps, {
          "select-panels": `${targets.length} لوحة مستهدفة`,
          "alloc-refs": `مزود الرسم: ${resolvedAdapter}`,
          "render-exec": `تم توليد ${renderedCount} صورة`,
        }),
        itemCount: renderedCount,
        durationMs: Date.now() - startedAt,
      };
    }

    case "gemini_web_bridge": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const ch = ensured.chapter;
      if (ch.panels.length === 0) {
        throw new Error("قسم الفصل إلى لوحات أولاً قبل إرسالها لجسر جمناي ويب.");
      }
      const maxPanels = Math.min(30, Math.max(1, Number(p.maxPanelsToQueue) || 6));
      const filterMode = String(p.panelFilter || "missing-only");
      const targets = ch.panels
        .filter((pan) => {
          if (filterMode === "missing-only") return !pan.imageUrl;
          if (filterMode === "hero-only") return pan.renderLane === "hero" || pan.panelFormat === "splash";
          return true;
        })
        .slice(0, maxPanels);

      if (targets.length === 0) {
        return {
          output: {
            chapterNumber,
            queuedCount: 0,
            completedCount: 0,
            note: "جميع اللوحات المستهدفة في هذا الفصل تحتوي على صور بالفعل.",
          },
          updatedProject: project,
          activeOutputPort: "main",
          status: "done",
          subSteps: doneSteps(node.subSteps, {
            "pack-refs": "0 لوحات ناقصة",
            "push-queue": "تم التخطي",
            "wait-bridge": "مكتمل مسبقًا",
          }),
          itemCount: 0,
          durationMs: Date.now() - startedAt,
        };
      }

      const queuedJobs: { jobId: string; panelId: string; orderIndex: number }[] = [];
      for (const pan of targets) {
        if (signal?.aborted) break;
        const compiled = compilePanelPrompt(project, pan, ch);
        const prioritizedChars = prioritizePanelCharacters(project, pan).slice(0, 3);
        const references: Array<{ name: string; kind: "character" | "environment" | "prop"; url: string }> = [];
        for (const c of prioritizedChars) {
          references.push({
            name: c.canonicalName,
            kind: "character",
            url: c.portraitUrl || getFallbackReferenceDataUrl(c.canonicalName, "character"),
          });
        }
        const env = project.environments.find((e) => e.id === pan.environmentId);
        if (env) {
          references.push({
            name: env.name,
            kind: "environment",
            url: env.referenceUrl || getFallbackReferenceDataUrl(env.name, "environment"),
          });
        }
        if (pan.activePropId) {
          const prop = (project.propCards || []).find((pr) => pr.id === pan.activePropId);
          if (prop) {
            references.push({
              name: prop.name,
              kind: "prop",
              url: prop.heroImageUrl || getFallbackReferenceDataUrl(prop.name, "prop"),
            });
          }
        }
        const aspectRatio =
          pan.panelFormat === "wide"
            ? "16:9"
            : pan.panelFormat === "square"
              ? "1:1"
              : pan.panelFormat === "tall" || pan.panelFormat === "splash"
                ? "9:16"
                : "2:3";
        const enq = await postJson<{ ok?: boolean; job?: { id: string } }>(
          "/api/bridge/jobs",
          {
            projectId: project.id,
            chapterId: ch.id,
            panelId: pan.id,
            panelOrder: pan.orderIndex,
            prompt: compiled.precisionPrompt || compiled.structuredText,
            compactPrompt: compiled.compactImagePrompt,
            negativePrompt: compiled.precisionNegative || compiled.negativePrompt,
            aspectRatio,
            references,
          },
          signal,
        );
        if (enq.job?.id) {
          queuedJobs.push({ jobId: enq.job.id, panelId: pan.id, orderIndex: pan.orderIndex });
        }
      }

      const waitForCompletion = p.waitForCompletion !== false;
      if (!waitForCompletion) {
        return {
          output: {
            chapterNumber,
            queuedCount: queuedJobs.length,
            completedCount: 0,
            queuedJobIds: queuedJobs.map((q) => q.jobId),
          },
          updatedProject: project,
          activeOutputPort: "main",
          status: "done",
          subSteps: doneSteps(node.subSteps, {
            "pack-refs": `${queuedJobs.length} لوحة بالمراجع`,
            "push-queue": `أُرسلت ${queuedJobs.length} مهمة لطابور الجسر`,
            "wait-bridge": "التوليد مستمر في الخلفية عبر الإضافة",
          }),
          itemCount: queuedJobs.length,
          durationMs: Date.now() - startedAt,
        };
      }

      const timeoutMs = Math.min(900, Math.max(30, Number(p.pollTimeoutSec) || 240)) * 1000;
      const pollDeadline = Date.now() + timeoutMs;
      const queuedIdSet = new Set(queuedJobs.map((q) => q.jobId));
      let quotaPaused = false;
      let quotaReason = "";
      let suggestedAuthUserIndex = 0;
      let latestJobs: Array<{
        id: string;
        panelId: string;
        status: string;
        resultImageUrl?: string;
        error?: string;
      }> = [];

      while (Date.now() < pollDeadline && !signal?.aborted) {
        const res = await fetch(`/api/bridge/status?projectId=${encodeURIComponent(project.id)}`, { signal });
        if (res.ok) {
          const st = (await res.json()) as {
            quotaPaused?: boolean;
            quotaReason?: string;
            suggestedAuthUserIndex?: number;
            recentJobs?: Array<{
              id: string;
              panelId: string;
              status: string;
              resultImageUrl?: string;
              error?: string;
            }>;
          };
          latestJobs = Array.isArray(st.recentJobs) ? st.recentJobs : [];
          if (st.quotaPaused) {
            quotaPaused = true;
            quotaReason = st.quotaReason || "نفدت حصة الحساب الحالي على جمناي ويب.";
            suggestedAuthUserIndex = Number(st.suggestedAuthUserIndex || 0);
            break;
          }
          const tracked = latestJobs.filter((j) => queuedIdSet.has(j.id));
          const allFinished =
            tracked.length >= queuedJobs.length &&
            tracked.every((j) => j.status !== "pending" && j.status !== "claimed");
          if (allFinished) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }

      // Apply any completed images from the bridge directly into the chapter panels
      const completedByPanel = new Map<string, string>();
      const renderedPanels: { id: string; orderIndex: number; imageUrl?: string; error?: string }[] = [];
      for (const q of queuedJobs) {
        const job = latestJobs.find((j) => j.id === q.jobId);
        if (job?.status === "completed" && job.resultImageUrl) {
          completedByPanel.set(q.panelId, job.resultImageUrl);
          renderedPanels.push({ id: q.panelId, orderIndex: q.orderIndex, imageUrl: job.resultImageUrl });
        } else if (job?.status === "failed") {
          renderedPanels.push({ id: q.panelId, orderIndex: q.orderIndex, error: job.error || "فشل التوليد" });
        }
      }

      if (completedByPanel.size > 0) {
        const nowIso = new Date().toISOString();
        const nextPanels = ch.panels.map((pan) => {
          const url = completedByPanel.get(pan.id);
          if (!url) return pan;
          return {
            ...pan,
            imageUrl: url,
            imageUpdatedAt: nowIso,
            modelUsed: "gemini-web-nano-banana-3",
            gateStatus: "generated" as const,
          };
        });
        project = replaceChapter(project, { ...ch, panels: nextPanels });
      }

      if (quotaPaused) {
        return {
          output: {
            chapterNumber,
            quotaPaused: true,
            quotaReason,
            suggestedAuthUserIndex,
            queuedCount: queuedJobs.length,
            completedCount: completedByPanel.size,
            renderedPanels,
          },
          updatedProject: project,
          activeOutputPort: "blocked",
          status: "blocked",
          subSteps: doneSteps(node.subSteps, {
            "pack-refs": `${queuedJobs.length} لوحة بالمراجع`,
            "push-queue": "مُرسل للطابور",
            "wait-bridge": `توقف: انتهت الحصة (${completedByPanel.size}/${queuedJobs.length})`,
          }),
          itemCount: completedByPanel.size,
          durationMs: Date.now() - startedAt,
        };
      }

      return {
        output: {
          chapterNumber,
          queuedCount: queuedJobs.length,
          completedCount: completedByPanel.size,
          renderedPanels,
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: completedByPanel.size === 0 ? "warning" : "done",
        subSteps: doneSteps(node.subSteps, {
          "pack-refs": `${queuedJobs.length} لوحة بالمراجع`,
          "push-queue": "تم التنفيذ عبر gemini.google.com",
          "wait-bridge": `استُلمت ${completedByPanel.size}/${queuedJobs.length} صورة`,
        }),
        itemCount: completedByPanel.size,
        durationMs: Date.now() - startedAt,
      };
    }

    case "vision_qc_gate": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const ch = ensured.chapter;
      const rendered = ch.panels
        .filter((pan) => Boolean(pan.imageUrl))
        .slice(0, Math.min(15, Math.max(1, Number(p.maxPanelsToInspect) || 3)));
      if (rendered.length === 0) {
        return {
          output: {
            chapterNumber,
            inspectedCount: 0,
            reviewCount: 0,
            note: "لا توجد صور مولدة بعد للفحص البصري.",
          },
          updatedProject: project,
          activeOutputPort: "pass",
          status: "warning",
          subSteps: doneSteps(node.subSteps, {
            "inspect-vision": "0 صور مولدة",
            "surface-detect": "تم التجاوز",
            "gate-route": "تمرير مبدئي",
          }),
          itemCount: 0,
          durationMs: Date.now() - startedAt,
        };
      }
      let reviewCount = 0;
      let currentPanels = [...ch.panels];
      const reports: { panelId: string; orderIndex: number; verdict: string; summary?: string }[] = [];
      for (const pan of rendered) {
        if (signal?.aborted) break;
        const qc = await postJson<{
          qualityAudit?: StoryboardPanel["qualityAudit"];
        }>(
          "/api/studio/inspect-panel",
          {
            projectId: project.id,
            chapterId: ch.id,
            panelId: pan.id,
            imageUrl: pan.imageUrl,
            panel: pan,
            characters: project.characters,
          },
          signal,
        );
        if (qc.qualityAudit) {
          if (qc.qualityAudit.verdict !== "pass") reviewCount += 1;
          currentPanels = currentPanels.map((item) =>
            item.id === pan.id ? { ...item, qualityAudit: qc.qualityAudit } : item,
          );
          reports.push({
            panelId: pan.id,
            orderIndex: pan.orderIndex,
            verdict: qc.qualityAudit.verdict,
            summary: qc.qualityAudit.summaryAr,
          });
        }
      }
      project = replaceChapter(project, { ...ch, panels: currentPanels });
      return {
        output: {
          chapterNumber,
          inspectedCount: reports.length,
          reviewCount,
          reports,
        },
        updatedProject: project,
        activeOutputPort: reviewCount > 0 ? "review" : "pass",
        status: reviewCount > 0 ? "warning" : "done",
        subSteps: doneSteps(node.subSteps, {
          "inspect-vision": `تم فحص ${reports.length} لوحة`,
          "surface-detect": p.detectSurfaces ? "كشف الشاشات مفعّل" : "متخطى",
          "gate-route": reviewCount > 0 ? `${reviewCount} تحتاج مراجعة` : "جميع اللوحات سليمة",
        }),
        itemCount: reports.length,
        durationMs: Date.now() - startedAt,
      };
    }

    case "layer_compositor_bubbles": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const ch = ensured.chapter;
      let bubblesTotal = 0;
      const nextPanels = ch.panels.map((pan) => {
        const nextBubbles =
          p.applyMoodStyles !== false
            ? assignDynamicBubbleStylesForPanel({
                bubbles: pan.bubbles || [],
                action: pan.action,
                colorMood: pan.colorMood,
                lighting: pan.lighting,
                shotType: pan.shotType,
                timelineMode: pan.timelineMode,
                genre: project.discovery?.primaryGenre,
                forceReassign: true,
              })
            : pan.bubbles || [];
        bubblesTotal += nextBubbles.length;
        return { ...pan, bubbles: nextBubbles };
      });
      const grain = Math.min(1, Math.max(0, Number(p.paperGrainOpacity ?? 0.12)));
      project = {
        ...replaceChapter(project, { ...ch, panels: nextPanels }),
        paperGrainGlobal: grain,
      };
      return {
        output: {
          chapterNumber,
          panelsStyled: nextPanels.length,
          bubblesTotal,
          paperGrainOpacity: grain,
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        subSteps: doneSteps(node.subSteps, {
          "mood-map": `${bubblesTotal} فقاعة مهيأة`,
          "layer-sync": `تخشين الورق ${Math.round(grain * 100)}%`,
        }),
        itemCount: nextPanels.length,
        durationMs: Date.now() - startedAt,
      };
    }

    case "reader_export": {
      const ensured = ensureChapter(project, chapterNumber);
      project = ensured.project;
      const ch = ensured.chapter;
      const renderedCount = ch.panels.filter((pan) => Boolean(pan.imageUrl)).length;
      return {
        output: {
          chapterNumber,
          chapterTitle: ch.title,
          totalPanels: ch.panels.length,
          renderedImages: renderedCount,
          exportFormat: String(p.exportFormat || "webtoon-strip"),
          panels: ch.panels.map((pan) => ({
            id: pan.id,
            orderIndex: pan.orderIndex,
            imageUrl: pan.imageUrl,
            bubblesCount: pan.bubbles?.length || 0,
          })),
        },
        updatedProject: project,
        activeOutputPort: "main",
        status: "done",
        openReader: p.openReaderOnComplete !== false,
        subSteps: doneSteps(node.subSteps, {
          "sync-reader": `${renderedCount}/${ch.panels.length} لوحة جاهزة بالقارئ`,
          "pack-ready": `صيغة: ${String(p.exportFormat || "webtoon-strip")}`,
        }),
        itemCount: ch.panels.length,
        durationMs: Date.now() - startedAt,
      };
    }
  }
}

export async function executeWorkflowDAG(params: {
  workflow: WorkflowDefinition;
  project: StudioProject;
  startNodeId?: string;
  onlySingleNode?: boolean;
  resetAll?: boolean;
  onProgress: (nextWorkflow: WorkflowDefinition, nextProject: StudioProject) => void;
  onOpenReader?: () => void;
  signal?: AbortSignal;
}): Promise<{ workflow: WorkflowDefinition; project: StudioProject }> {
  let currentWorkflow: WorkflowDefinition = {
    ...params.workflow,
    nodes: params.workflow.nodes.map((n) => {
      if (params.onlySingleNode && n.id !== params.startNodeId) return n;
      if (params.startNodeId) {
        if (n.id === params.startNodeId) {
          return { ...n, status: n.disabled ? "skipped" : "idle", error: undefined };
        }
        return n;
      }
      if (params.resetAll) {
        return { ...n, status: n.disabled ? "skipped" : "idle", error: undefined };
      }
      // Default: Resume from last successful node (preserve "done" nodes)
      if (n.status === "done" && n.lastOutput !== undefined) {
        return n;
      }
      return {
        ...n,
        status: n.disabled ? "skipped" : "idle",
        error: undefined,
      };
    }),
  };
  let currentProject = params.project;
  params.onProgress(currentWorkflow, currentProject);

  // Build reachable node list from startNodeId (or triggers)
  const visited = new Set<string>();
  const queue: string[] = [];

  if (params.startNodeId) {
    queue.push(params.startNodeId);
  } else if (params.resetAll) {
    const incomingCount = new Map<string, number>();
    for (const n of currentWorkflow.nodes) incomingCount.set(n.id, 0);
    for (const e of currentWorkflow.edges) {
      incomingCount.set(e.targetNodeId, (incomingCount.get(e.targetNodeId) || 0) + 1);
    }
    const roots = currentWorkflow.nodes.filter((n) => (incomingCount.get(n.id) || 0) === 0);
    if (roots.length > 0) {
      roots.forEach((r) => queue.push(r.id));
    } else if (currentWorkflow.nodes[0]) {
      queue.push(currentWorkflow.nodes[0].id);
    }
  } else {
    // Resume mode queue: Find nodes not yet done whose parents are done/skipped
    const readyToResume = currentWorkflow.nodes.filter((n) => {
      if (n.status === "done" || n.status === "skipped") return false;
      const parents = currentWorkflow.edges
        .filter((e) => e.targetNodeId === n.id)
        .map((e) => currentWorkflow.nodes.find((nd) => nd.id === e.sourceNodeId))
        .filter(Boolean);
      const allParentsDone = parents.every((p) => p?.status === "done" || p?.status === "skipped");
      return allParentsDone || parents.length === 0;
    });

    if (readyToResume.length > 0) {
      readyToResume.forEach((r) => queue.push(r.id));
    } else {
      const incomingCount = new Map<string, number>();
      for (const n of currentWorkflow.nodes) incomingCount.set(n.id, 0);
      for (const e of currentWorkflow.edges) {
        incomingCount.set(e.targetNodeId, (incomingCount.get(e.targetNodeId) || 0) + 1);
      }
      const roots = currentWorkflow.nodes.filter((n) => (incomingCount.get(n.id) || 0) === 0);
      roots.forEach((r) => queue.push(r.id));
    }
  }

  // BFS-style topological wave ensuring upstream dependencies in reachable subgraph complete first
  const reachable = new Set<string>();
  const discover = [...queue];
  while (discover.length > 0) {
    const id = discover.shift()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    if (!params.onlySingleNode) {
      for (const e of currentWorkflow.edges) {
        if (e.sourceNodeId === id && !reachable.has(e.targetNodeId)) {
          discover.push(e.targetNodeId);
        }
      }
    }
  }

  // Detect sequential multi-chapter batch mode (batch_trigger root with > 1 chapters when running full DAG)
  const batchRoot = !params.onlySingleNode && !params.startNodeId
    ? currentWorkflow.nodes.find((n) => n.type === "batch_trigger" && !n.disabled && reachable.has(n.id))
    : undefined;

  const runSinglePass = async (opts: {
    waveQueue: string[];
    waveReachable: Set<string>;
    chapterNumberOverride?: number;
  }): Promise<{ stoppedReason?: "aborted" | "blocked" | "error" }> => {
    const visited = new Set<string>();
    const readyQueue = [...opts.waveQueue];
    let stoppedReason: "aborted" | "blocked" | "error" | undefined;

    while (readyQueue.length > 0) {
      if (params.signal?.aborted) {
        stoppedReason = "aborted";
        break;
      }
      const nodeId = readyQueue.shift()!;
      if (visited.has(nodeId)) continue;

      if (!params.onlySingleNode) {
        const pendingParent = currentWorkflow.edges.some((e) => {
          if (e.targetNodeId !== nodeId) return false;
          if (!opts.waveReachable.has(e.sourceNodeId)) return false;
          if (visited.has(e.sourceNodeId)) return false;
          const parentNode = currentWorkflow.nodes.find((n) => n.id === e.sourceNodeId);
          if (parentNode?.status === "done" || parentNode?.status === "skipped") return false;
          return true;
        });
        if (pendingParent) {
          readyQueue.push(nodeId);
          if (readyQueue.every((id) => visited.has(id))) break;
          const allRemainingPending = readyQueue.every((candId) =>
            currentWorkflow.edges.some((e) => {
              if (e.targetNodeId !== candId) return false;
              if (!opts.waveReachable.has(e.sourceNodeId)) return false;
              if (visited.has(e.sourceNodeId)) return false;
              const parentNode = currentWorkflow.nodes.find((n) => n.id === e.sourceNodeId);
              if (parentNode?.status === "done" || parentNode?.status === "skipped") return false;
              return true;
            }),
          );
          if (!allRemainingPending) continue;
        }
      }

      visited.add(nodeId);
      const node = currentWorkflow.nodes.find((n) => n.id === nodeId);
      if (!node) continue;

      const upstreamInput = getUpstreamNodeInputs(currentWorkflow, nodeId);

      if (node.disabled) {
        currentWorkflow = {
          ...currentWorkflow,
          nodes: currentWorkflow.nodes.map((n) =>
            n.id === nodeId
              ? {
                  ...n,
                  status: "skipped",
                  lastInput: upstreamInput,
                  lastOutput: upstreamInput,
                }
              : n,
          ),
        };
        params.onProgress(currentWorkflow, currentProject);
        if (!params.onlySingleNode) {
          for (const e of currentWorkflow.edges) {
            if (e.sourceNodeId === nodeId && !visited.has(e.targetNodeId)) {
              readyQueue.push(e.targetNodeId);
            }
          }
        }
        continue;
      }

      currentWorkflow = {
        ...currentWorkflow,
        nodes: currentWorkflow.nodes.map((n) =>
          n.id === nodeId
            ? {
                ...n,
                status: "running",
                lastInput: upstreamInput,
                error: undefined,
                subSteps: (n.subSteps || []).map((s, idx) => ({
                  ...s,
                  status: idx === 0 ? "running" : "pending",
                })),
              }
            : n,
        ),
      };
      params.onProgress(currentWorkflow, currentProject);

      try {
        const outcome = await executeSingleWorkflowNode({
          node,
          project: currentProject,
          upstreamInput,
          chapterNumberOverride: opts.chapterNumberOverride,
          signal: params.signal,
        });
        currentProject = outcome.updatedProject;
        currentWorkflow = {
          ...currentWorkflow,
          lastRunAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          nodes: currentWorkflow.nodes.map((n) =>
            n.id === nodeId
              ? {
                  ...n,
                  status: outcome.status,
                  lastInput: upstreamInput,
                  lastOutput: outcome.output,
                  subSteps: outcome.subSteps,
                  itemCount: outcome.itemCount,
                  durationMs: outcome.durationMs,
                  lastRunAt: new Date().toISOString(),
                }
              : n,
          ),
        };
        params.onProgress(currentWorkflow, currentProject);
        if (outcome.openReader && params.onOpenReader) {
          params.onOpenReader();
        }
        if (outcome.status === "blocked") {
          stoppedReason = "blocked";
        }
        if (!params.onlySingleNode) {
          const nextEdges = currentWorkflow.edges.filter(
            (e) =>
              e.sourceNodeId === nodeId &&
              (e.sourcePort === outcome.activeOutputPort ||
                (outcome.activeOutputPort === "main" && !e.sourcePort)),
          );
          for (const e of nextEdges) {
            if (!visited.has(e.targetNodeId)) {
              readyQueue.push(e.targetNodeId);
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "فشل تنفيذ العقدة.";
        stoppedReason = "error";
        currentWorkflow = {
          ...currentWorkflow,
          nodes: currentWorkflow.nodes.map((n) =>
            n.id === nodeId
              ? {
                  ...n,
                  status: "error",
                  error: msg,
                  subSteps: (n.subSteps || []).map((s) =>
                    s.status === "running" ? { ...s, status: "failed", detail: msg } : s,
                  ),
                }
              : n,
          ),
        };
        params.onProgress(currentWorkflow, currentProject);
      }
    }

    return { stoppedReason };
  };

  if (batchRoot) {
    // 1. Run batch_trigger once to establish the sequential queue of chapters
    await runSinglePass({
      waveQueue: [batchRoot.id],
      waveReachable: new Set([batchRoot.id]),
    });
    const updatedTrigger = currentWorkflow.nodes.find((n) => n.id === batchRoot.id);
    const batchOut = (updatedTrigger?.lastOutput || {}) as Record<string, unknown>;
    const chapterNumbers = Array.isArray(batchOut.chapterNumbers)
      ? (batchOut.chapterNumbers as number[])
      : [];

    if (chapterNumbers.length > 0 && !params.signal?.aborted) {
      const downstreamRoots = currentWorkflow.edges
        .filter((e) => e.sourceNodeId === batchRoot.id)
        .map((e) => e.targetNodeId);
      const downstreamReachable = new Set<string>();
      const disc = [...downstreamRoots];
      while (disc.length > 0) {
        const id = disc.shift()!;
        if (downstreamReachable.has(id)) continue;
        downstreamReachable.add(id);
        for (const e of currentWorkflow.edges) {
          if (e.sourceNodeId === id && !downstreamReachable.has(e.targetNodeId)) {
            disc.push(e.targetNodeId);
          }
        }
      }

      const completedChapters: number[] = [];
      const failedChapters: number[] = [];
      for (let idx = 0; idx < chapterNumbers.length; idx++) {
        if (params.signal?.aborted) break;
        const chNum = chapterNumbers[idx];
        const pendingChapters = chapterNumbers.slice(idx + 1);
        // Reset downstream nodes before each chapter iteration and publish queue progress on batchRoot
        currentWorkflow = {
          ...currentWorkflow,
          nodes: currentWorkflow.nodes.map((n) => {
            if (n.id === batchRoot.id) {
              return {
                ...n,
                lastOutput: {
                  ...batchOut,
                  chapterNumber: chNum,
                  chapterQueue: {
                    total: chapterNumbers.length,
                    currentChapter: chNum,
                    completedChapters: [...completedChapters],
                    pendingChapters,
                    failedChapters: [...failedChapters],
                  },
                },
              };
            }
            if (downstreamReachable.has(n.id)) {
              return {
                ...n,
                status: n.disabled ? "skipped" : "idle",
                error: undefined,
                subSteps: (n.subSteps || []).map((s) => ({ ...s, status: "pending", detail: undefined })),
              };
            }
            return n;
          }),
        };
        params.onProgress(currentWorkflow, currentProject);

        const passRes = await runSinglePass({
          waveQueue: downstreamRoots,
          waveReachable: downstreamReachable,
          chapterNumberOverride: chNum,
        });
        if (passRes.stoppedReason === "error" || passRes.stoppedReason === "blocked" || passRes.stoppedReason === "aborted") {
          failedChapters.push(chNum);
          currentWorkflow = {
            ...currentWorkflow,
            nodes: currentWorkflow.nodes.map((n) =>
              n.id === batchRoot.id
                ? {
                    ...n,
                    status: passRes.stoppedReason === "blocked" ? "blocked" : "warning",
                    lastOutput: {
                      ...batchOut,
                      chapterQueue: {
                        total: chapterNumbers.length,
                        currentChapter: null,
                        completedChapters: [...completedChapters],
                        pendingChapters,
                        failedChapters: [...failedChapters],
                      },
                    },
                  }
                : n,
            ),
          };
          params.onProgress(currentWorkflow, currentProject);
          break;
        }
        completedChapters.push(chNum);
      }

      if (completedChapters.length === chapterNumbers.length) {
        currentWorkflow = {
          ...currentWorkflow,
          nodes: currentWorkflow.nodes.map((n) =>
            n.id === batchRoot.id
              ? {
                  ...n,
                  status: "done",
                  lastOutput: {
                    ...batchOut,
                    chapterQueue: {
                      total: chapterNumbers.length,
                      currentChapter: null,
                      completedChapters,
                      pendingChapters: [],
                      failedChapters,
                    },
                  },
                }
              : n,
          ),
        };
        params.onProgress(currentWorkflow, currentProject);
      }
      return { workflow: currentWorkflow, project: currentProject };
    }
  }

  await runSinglePass({
    waveQueue: queue,
    waveReachable: reachable,
  });

  return { workflow: currentWorkflow, project: currentProject };
}

function getFallbackReferenceDataUrl(name: string, kind: "character" | "environment" | "prop"): string {
  const bg = kind === "character" ? "#1e1b4b" : kind === "environment" ? "#064e3b" : "#78350f";
  const fg = kind === "character" ? "#818cf8" : kind === "environment" ? "#34d399" : "#fbbf24";
  const label = kind === "character" ? "شخصية" : kind === "environment" ? "مكان" : "عنصر";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
    <rect width="512" height="512" fill="${bg}" />
    <circle cx="256" cy="200" r="90" fill="${fg}" opacity="0.2" />
    <text x="256" y="220" font-family="sans-serif" font-size="72" fill="${fg}" font-weight="bold" text-anchor="middle">${(name || "Sifr").slice(0, 2).toUpperCase()}</text>
    <text x="256" y="340" font-family="sans-serif" font-size="32" fill="#ffffff" text-anchor="middle">${name || "مرجع"}</text>
    <text x="256" y="390" font-family="sans-serif" font-size="20" fill="${fg}" text-anchor="middle">${label} — استوديو سِفر</text>
  </svg>`;
  return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;
}

