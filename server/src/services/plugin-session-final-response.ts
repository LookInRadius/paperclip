import { and, eq } from "drizzle-orm";
import { heartbeatRuns, issueComments, type Db } from "@paperclipai/db";
import { buildHeartbeatRunIssueComment } from "./heartbeat-run-summary.js";

export const NATIVE_PRESENTATION_WAIT_MS = 30_000;
const POLL_INTERVAL_MS = 250;

export type CanonicalFinalResponse =
  | { kind: "text"; text: string | null; commentPublished: boolean; commentId: string | null }
  | { kind: "not_native"; commentPublished: boolean; commentId: string | null }
  | { kind: "pending" }
  | { kind: "failed" };

type RunRow = Pick<typeof heartbeatRuns.$inferSelect,
  "id" | "companyId" | "status" | "runtimeMode" | "nativePhase" | "resultJson">;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * A native run's `succeeded` status is committed before its presentation: the
 * server's publication decision lands later (`nativePhase = committed` plus a
 * `presentationDecision`). Until then neither the status event's resultJson nor
 * any streamed chunk is the answer. This is the same "undecided, not failed"
 * rule the chat response state uses (`nativePresentationPending`).
 */
export function nativePresentationDecided(run: Pick<RunRow, "runtimeMode" | "nativePhase" | "resultJson" | "status">): boolean {
  if (run.runtimeMode !== "native" || run.status !== "succeeded") return true;
  const result = record(run.resultJson);
  if (record(result.responsePublication).state === "failed") return true;
  const decision = record(result.presentationDecision);
  return run.nativePhase === "committed"
    && decision.schema === "paperclip.run_presentation_decision.v1"
    && ["none", "create", "reuse"].includes(String(decision.commentAction));
}

/**
 * Read the canonical final answer of a finished run. Legacy runs resolve from
 * their result. Native runs wait for the committed server publication decision
 * and use the exact comment it published; no decision in time is `pending`, so
 * the caller reports an explicit error instead of an early or partial text.
 */
export async function readCanonicalFinalResponse(
  db: Db,
  input: {
    runId: string;
    companyId: string;
    waitMs?: number;
    pollMs?: number;
    sleep?: (ms: number) => Promise<void>;
    isActive?: () => boolean;
  },
): Promise<CanonicalFinalResponse> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const pollMs = input.pollMs ?? POLL_INTERVAL_MS;
  const deadline = Date.now() + (input.waitMs ?? NATIVE_PRESENTATION_WAIT_MS);
  for (;;) {
    if (input.isActive && !input.isActive()) return { kind: "pending" };
    const [run] = await db.select({
      id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, status: heartbeatRuns.status,
      runtimeMode: heartbeatRuns.runtimeMode, nativePhase: heartbeatRuns.nativePhase, resultJson: heartbeatRuns.resultJson,
    }).from(heartbeatRuns).where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
    if (!run || run.runtimeMode !== "native") {
      const legacyDecision = record(record(run?.resultJson).presentationDecision);
      const legacyCommentId = typeof legacyDecision.commentId === "string" ? legacyDecision.commentId : null;
      const legacyPublished = Boolean(
        legacyCommentId &&
        ["create", "reuse"].includes(String(legacyDecision.commentAction)),
      );
      return { kind: "not_native", commentPublished: legacyPublished, commentId: legacyPublished ? legacyCommentId : null };
    }
    if (nativePresentationDecided(run)) {
      const result = record(run.resultJson);
      if (run.status !== "succeeded") return { kind: "text", text: null, commentPublished: false, commentId: null };
      if (record(result.responsePublication).state === "failed") return { kind: "failed" };
      const decision = record(result.presentationDecision);
      if (decision.commentAction === "none") return { kind: "text", text: null, commentPublished: false, commentId: null };
      if (typeof decision.commentId === "string") {
        const [comment] = await db.select({ body: issueComments.body }).from(issueComments)
          .where(and(eq(issueComments.id, decision.commentId), eq(issueComments.companyId, input.companyId)));
        const published = ["create", "reuse"].includes(String(decision.commentAction));
        if (comment?.body?.trim()) {
          return { kind: "text", text: comment.body, commentPublished: published, commentId: decision.commentId };
        }
        return { kind: "text", text: buildHeartbeatRunIssueComment(result), commentPublished: published, commentId: decision.commentId };
      }
      return { kind: "text", text: buildHeartbeatRunIssueComment(result), commentPublished: false, commentId: null };
    }
    if (Date.now() >= deadline) return { kind: "pending" };
    await sleep(pollMs);
  }
}
