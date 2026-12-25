import crypto from "crypto";
import fs from "fs";
import path from "path";

export type BridgeJobStatus = "pending" | "claimed" | "completed" | "failed" | "cancelled";

export interface BridgeReferenceImage {
  name: string;
  kind: "character" | "environment" | "prop" | "style";
  url: string;
}

export interface GeminiBridgeJob {
  id: string;
  projectId: string;
  chapterId: string;
  panelId: string;
  panelOrder: number;
  prompt: string;
  compactPrompt?: string;
  negativePrompt?: string;
  aspectRatio?: string;
  references: BridgeReferenceImage[];
  status: BridgeJobStatus;
  createdAt: string;
  updatedAt: string;
  claimedAt?: string;
  completedAt?: string;
  claimedByLabel?: string;
  resultImageUrl?: string;
  error?: string;
}

export interface GeminiBridgePersistedState {
  pairingToken: string;
  pairingTokenCreatedAt: string;
  quotaPaused: boolean;
  quotaPausedAt?: string;
  quotaReason?: string;
  suggestedAuthUserIndex: number;
  lastExtensionHeartbeatAt?: string;
  lastExtensionLabel?: string;
  jobs: GeminiBridgeJob[];
}

export class GeminiBridgeService {
  private readonly statePath: string;
  private state: GeminiBridgePersistedState;

  constructor(dataDir: string) {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    this.statePath = path.resolve(dataDir, "gemini-bridge-state.json");
    this.state = this.loadFromDisk();
  }

  private createFreshToken(): string {
    return `sifr_br_${crypto.randomBytes(20).toString("hex")}`;
  }

  private loadFromDisk(): GeminiBridgePersistedState {
    if (fs.existsSync(this.statePath)) {
      try {
        const raw = fs.readFileSync(this.statePath, "utf-8");
        const parsed = JSON.parse(raw) as Partial<GeminiBridgePersistedState>;
        if (typeof parsed.pairingToken === "string" && parsed.pairingToken.length >= 20) {
          return {
            pairingToken: parsed.pairingToken,
            pairingTokenCreatedAt: parsed.pairingTokenCreatedAt || new Date().toISOString(),
            quotaPaused: Boolean(parsed.quotaPaused),
            quotaPausedAt: parsed.quotaPausedAt,
            quotaReason: parsed.quotaReason,
            suggestedAuthUserIndex: Number(parsed.suggestedAuthUserIndex || 0),
            lastExtensionHeartbeatAt: parsed.lastExtensionHeartbeatAt,
            lastExtensionLabel: parsed.lastExtensionLabel,
            jobs: Array.isArray(parsed.jobs) ? parsed.jobs.slice(-80) : [],
          };
        }
      } catch {
        // fallback to fresh state
      }
    }
    const fresh: GeminiBridgePersistedState = {
      pairingToken: this.createFreshToken(),
      pairingTokenCreatedAt: new Date().toISOString(),
      quotaPaused: false,
      suggestedAuthUserIndex: 0,
      jobs: [],
    };
    this.saveToDisk(fresh);
    return fresh;
  }

  private saveToDisk(nextState?: GeminiBridgePersistedState): void {
    if (nextState) this.state = nextState;
    const trimmed: GeminiBridgePersistedState = {
      ...this.state,
      jobs: this.state.jobs.slice(-80),
    };
    const tmp = `${this.statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), "utf-8");
    fs.renameSync(tmp, this.statePath);
  }

  verifyToken(candidate: string | undefined | null): boolean {
    const clean = (candidate || "").trim();
    if (!clean || !this.state.pairingToken) return false;
    const a = Buffer.from(clean, "utf-8");
    const b = Buffer.from(this.state.pairingToken, "utf-8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  getPairingToken(): string {
    return this.state.pairingToken;
  }

  rotatePairingToken(): string {
    this.state.pairingToken = this.createFreshToken();
    this.state.pairingTokenCreatedAt = new Date().toISOString();
    this.saveToDisk();
    return this.state.pairingToken;
  }

  recordHeartbeat(label?: string): void {
    this.state.lastExtensionHeartbeatAt = new Date().toISOString();
    if (label && label.trim()) {
      this.state.lastExtensionLabel = label.trim().slice(0, 64);
    }
    this.saveToDisk();
  }

  getStatusSummary(projectId?: string) {
    const jobs = projectId
      ? this.state.jobs.filter((j) => j.projectId === projectId)
      : this.state.jobs;
    const now = Date.now();
    const hbMs = this.state.lastExtensionHeartbeatAt
      ? Date.parse(this.state.lastExtensionHeartbeatAt)
      : 0;
    const extensionConnected = hbMs > 0 && now - hbMs < 45_000;
    return {
      pairingToken: this.state.pairingToken,
      pairingTokenCreatedAt: this.state.pairingTokenCreatedAt,
      extensionConnected,
      lastExtensionHeartbeatAt: this.state.lastExtensionHeartbeatAt || null,
      lastExtensionLabel: this.state.lastExtensionLabel || null,
      quotaPaused: this.state.quotaPaused,
      quotaPausedAt: this.state.quotaPausedAt || null,
      quotaReason: this.state.quotaReason || null,
      suggestedAuthUserIndex: this.state.suggestedAuthUserIndex,
      counts: {
        pending: jobs.filter((j) => j.status === "pending").length,
        claimed: jobs.filter((j) => j.status === "claimed").length,
        completed: jobs.filter((j) => j.status === "completed").length,
        failed: jobs.filter((j) => j.status === "failed").length,
      },
      recentJobs: jobs.slice(-15).reverse(),
    };
  }

  enqueueJob(input: {
    projectId: string;
    chapterId: string;
    panelId: string;
    panelOrder: number;
    prompt: string;
    compactPrompt?: string;
    negativePrompt?: string;
    aspectRatio?: string;
    references?: BridgeReferenceImage[];
  }): GeminiBridgeJob {
    // Cancel duplicate pending/claimed job for same panelId so latest prompt wins cleanly
    const nowIso = new Date().toISOString();
    for (const j of this.state.jobs) {
      if (
        j.panelId === input.panelId &&
        (j.status === "pending" || j.status === "claimed")
      ) {
        j.status = "cancelled";
        j.updatedAt = nowIso;
      }
    }
    const job: GeminiBridgeJob = {
      id: `gweb-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`,
      projectId: input.projectId,
      chapterId: input.chapterId,
      panelId: input.panelId,
      panelOrder: Number(input.panelOrder) || 1,
      prompt: input.prompt,
      compactPrompt: input.compactPrompt,
      negativePrompt: input.negativePrompt,
      aspectRatio: input.aspectRatio || "2:3",
      references: Array.isArray(input.references) ? input.references.slice(0, 6) : [],
      status: "pending",
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.state.jobs.push(job);
    this.saveToDisk();
    return job;
  }

  claimNextJob(workerLabel?: string): {
    paused: boolean;
    quotaReason?: string;
    suggestedAuthUserIndex: number;
    job: GeminiBridgeJob | null;
  } {
    this.recordHeartbeat(workerLabel);
    if (this.state.quotaPaused) {
      return {
        paused: true,
        quotaReason: this.state.quotaReason || "انتهت حصة الحساب الحالي على جمناي ويب.",
        suggestedAuthUserIndex: this.state.suggestedAuthUserIndex,
        job: null,
      };
    }
    // Re-release stale claimed jobs older than 4 minutes
    const now = Date.now();
    for (const j of this.state.jobs) {
      if (j.status === "claimed" && j.claimedAt && now - Date.parse(j.claimedAt) > 240_000) {
        j.status = "pending";
        j.claimedAt = undefined;
        j.updatedAt = new Date().toISOString();
      }
    }
    const next = this.state.jobs.find((j) => j.status === "pending") || null;
    if (next) {
      const nowIso = new Date().toISOString();
      next.status = "claimed";
      next.claimedAt = nowIso;
      next.updatedAt = nowIso;
      if (workerLabel) next.claimedByLabel = workerLabel.slice(0, 64);
      this.saveToDisk();
    }
    return {
      paused: false,
      suggestedAuthUserIndex: this.state.suggestedAuthUserIndex,
      job: next,
    };
  }

  getJobById(jobId: string): GeminiBridgeJob | undefined {
    return this.state.jobs.find((j) => j.id === jobId);
  }

  completeJob(jobId: string, resultImageUrl: string): GeminiBridgeJob | null {
    const job = this.state.jobs.find((j) => j.id === jobId);
    if (!job) return null;
    const nowIso = new Date().toISOString();
    job.status = "completed";
    job.resultImageUrl = resultImageUrl;
    job.completedAt = nowIso;
    job.updatedAt = nowIso;
    job.error = undefined;
    this.saveToDisk();
    return job;
  }

  markQuotaHit(jobId?: string, reason?: string): void {
    const nowIso = new Date().toISOString();
    if (jobId) {
      const job = this.state.jobs.find((j) => j.id === jobId);
      if (job && job.status === "claimed") {
        job.status = "pending";
        job.claimedAt = undefined;
        job.updatedAt = nowIso;
      }
    }
    this.state.quotaPaused = true;
    this.state.quotaPausedAt = nowIso;
    this.state.quotaReason =
      (reason || "").trim().slice(0, 240) ||
      "تم بلوغ الحد الأقصى لتوليد الصور على حساب جوجل الحالي في جمناي ويب.";
    this.state.suggestedAuthUserIndex = (this.state.suggestedAuthUserIndex + 1) % 6;
    this.saveToDisk();
  }

  failJob(jobId: string, errorMsg: string): GeminiBridgeJob | null {
    const job = this.state.jobs.find((j) => j.id === jobId);
    if (!job) return null;
    job.status = "failed";
    job.error = errorMsg.slice(0, 300);
    job.updatedAt = new Date().toISOString();
    this.saveToDisk();
    return job;
  }

  resumeQueue(nextAuthUserIndex?: number): void {
    this.state.quotaPaused = false;
    this.state.quotaPausedAt = undefined;
    this.state.quotaReason = undefined;
    if (typeof nextAuthUserIndex === "number" && Number.isFinite(nextAuthUserIndex)) {
      this.state.suggestedAuthUserIndex = Math.max(0, Math.floor(nextAuthUserIndex));
    }
    // Re-queue failed/claimed jobs if requested or leave failed for retry
    for (const j of this.state.jobs) {
      if (j.status === "claimed") {
        j.status = "pending";
        j.claimedAt = undefined;
      }
    }
    this.saveToDisk();
  }

  clearFinishedJobs(): void {
    this.state.jobs = this.state.jobs.filter(
      (j) => j.status === "pending" || j.status === "claimed",
    );
    this.saveToDisk();
  }
}
