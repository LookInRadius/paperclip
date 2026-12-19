import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
  plugins,
} from "@paperclipai/db";
import { buildHostServices } from "../services/plugin-host-services.js";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryService } from "../services/recovery/service.js";
import { closeProcessRunAdmission, resetProcessRunAdmissionForTests } from "../services/heartbeat/run-admission.js";
import { publishLiveEvent } from "../services/live-events.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const describePostgres = recoveryPostgresSupport.supported ? describe : describe.skip;
if (!recoveryPostgresSupport.supported) {
  console.warn(`Skipping plugin agent session queue integration tests: ${recoveryPostgresSupport.reason}`);
}

const PLUGIN_KEY = "paperclipai.plugin-llm-wiki";

function createEventBusStub() {
  return {
    forPlugin() {
      return {
        emit: async () => {},
        subscribe: () => {},
        clear: () => {},
      };
    },
  } as any;
}

/**
 * Real PostgreSQL integration tests proving race-free interaction between:
 *  - heartbeat wakeup queue (`wakeQueue.admitIssueWake`, Postgres `FOR UPDATE` row lock),
 *  - `assigned-work-sweep` (`listSuspects` + `checkIssue`) and `reconcileStrandedAssignedIssues`,
 *  - `buildHostServices(...).agentSessions.sendMessage`.
 *
 * Uses the real `heartbeatService(db)` without mocking `heartbeat.wakeup`.
 * `closeProcessRunAdmission()` keeps admitted runs cleanly in `queued` without
 * spawning an external provider process while exercising the full DB admission path.
 */
describePostgres("plugin agent session + heartbeat queue + assigned-work-sweep integration", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let sharedPluginId: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("plugin-session-queue-");
    db = createDb(temporary.connectionString);
    sharedPluginId = randomUUID();
    await db.insert(plugins).values({
      id: sharedPluginId,
      pluginKey: PLUGIN_KEY,
      packageName: "@paperclipai/plugin-llm-wiki",
      version: "0.0.0-test",
      apiVersion: 1,
      categories: [],
      manifestJson: { id: PLUGIN_KEY, name: "LLM Wiki", version: "0.0.0-test", apiVersion: 1, capabilities: [] } as any,
      status: "ready",
    });
  }, 240_000);

  afterEach(() => {
    resetProcessRunAdmissionForTests();
  });

  afterAll(async () => {
    resetProcessRunAdmissionForTests();
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  async function seedFixture() {
    closeProcessRunAdmission();
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const userId = `user-${randomUUID().slice(0, 8)}`;
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const pluginId = sharedPluginId;
    const prefix = `W${companyId.slice(0, 6).toUpperCase()}`;

    await db.insert(companies).values([
      { id: companyId, name: "Wiki Company", issuePrefix: prefix },
      { id: otherCompanyId, name: "Other Company", issuePrefix: `O${otherCompanyId.slice(0, 6).toUpperCase()}` },
    ]);
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "Wiki Maintainer",
        adapterType: "paperclip_runner",
        status: "idle",
        adapterConfig: {},
      },
      {
        id: otherAgentId,
        companyId,
        name: "Other Agent",
        adapterType: "paperclip_runner",
        status: "idle",
        adapterConfig: {},
      },
    ]);

    const heartbeat = heartbeatService(db);
    const recovery = recoveryService(db, {
      enqueueWakeup: heartbeat.wakeup,
      scheduleRecoveryRetry: async () => null,
    });
    const notifyWorker = vi.fn();
    const services = buildHostServices(db, pluginId, PLUGIN_KEY, createEventBusStub(), notifyWorker);

    return {
      companyId,
      otherCompanyId,
      userId,
      agentId,
      otherAgentId,
      pluginId,
      heartbeat,
      recovery,
      services,
      notifyWorker,
    };
  }

  it("prevents premature sweep/stranded dispatch during launch window and admits exactly one run with zero deferred wakes", async () => {
    const f = await seedFixture();
    try {
      // 1. Plugin creates a hidden operation issue (status: todo, assigneeAgentId)
      const created = await f.services.issues.create({
        companyId: f.companyId,
        title: "Query LLM Wiki: architecture",
        status: "todo",
        assigneeAgentId: f.agentId,
        surfaceVisibility: "plugin_operation",
        originKind: `plugin:${PLUGIN_KEY}:operation:query`,
      });
      // Also create a normal fresh issue (default originKind: "manual") to verify the
      // plugin launch-grace filter does not accidentally exclude ordinary tasks from listSuspects.
      const normalIssueId = randomUUID();
      await db.insert(issues).values({
        id: normalIssueId,
        companyId: f.companyId,
        title: "Ordinary assigned task",
        status: "todo",
        assigneeAgentId: f.agentId,
        issueNumber: 999,
        identifier: `NORM-${normalIssueId.slice(0, 6)}`,
      });

      const session = await f.services.agentSessions.create({
        agentId: f.agentId,
        companyId: f.companyId,
        taskKey: `plugin:${PLUGIN_KEY}:session:query:${created.id}`,
      });

      // 2. Before sendMessage runs: sweep and stranded recovery must leave the fresh
      //    plugin operation alone, while normal tasks remain visible to listSuspects.
      const suspectsBefore = await f.recovery.assignedWork.listSuspects({ companyId: f.companyId }, null, 50);
      expect(suspectsBefore.map((row) => row.id)).not.toContain(created.id);
      expect(suspectsBefore.map((row) => row.id)).toContain(normalIssueId);

      const checkBefore = await f.recovery.assignedWork.checkIssue({ companyId: f.companyId, issueId: created.id });
      expect(checkBefore?.outcome).toBe("settling");

      const strandedBefore = await f.recovery.reconcileStrandedAssignedIssues({
        companyId: f.companyId,
        issueId: created.id,
        skipRelatedRecovery: true,
      });
      expect(strandedBefore.assignmentDispatched).toBe(0);

      const runsBeforeSend = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, f.companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${created.id}`));
      expect(runsBeforeSend).toHaveLength(0);

      // 3. Plugin starts the run via agents.sessions.sendMessage with issueId
      const { runId } = await f.services.agentSessions.sendMessage({
        sessionId: session.sessionId,
        companyId: f.companyId,
        issueId: created.id,
        prompt: "Summarize wiki architecture",
        reason: "LLM Wiki query",
      });

      // 4. After sendMessage: sweep & stranded recovery observe the live run and never enqueue a second one
      const suspectsAfter = await f.recovery.assignedWork.listSuspects({ companyId: f.companyId }, null, 50);
      expect(suspectsAfter.map((row) => row.id)).not.toContain(created.id);

      const checkAfter = await f.recovery.assignedWork.checkIssue({ companyId: f.companyId, issueId: created.id });
      expect(checkAfter).toMatchObject({ outcome: "ok", verdict: { kind: "ok", clause: "live_run", runId } });

      const strandedAfter = await f.recovery.reconcileStrandedAssignedIssues({
        companyId: f.companyId,
        issueId: created.id,
        skipRelatedRecovery: true,
      });
      expect(strandedAfter.assignmentDispatched).toBe(0);

      const allRuns = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, f.companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${created.id}`));
      expect(allRuns).toHaveLength(1);
      expect(allRuns[0]).toMatchObject({
        id: runId,
        status: "queued",
        contextSnapshot: expect.objectContaining({
          issueId: created.id,
          taskId: created.id,
          paperclipAgentMessage: expect.objectContaining({
            text: "Summarize wiki architecture",
            source: "plugin_session",
            pluginKey: PLUGIN_KEY,
            sessionId: session.sessionId,
          }),
        }),
      });

      const deferredWakes = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, f.companyId),
        eq(agentWakeupRequests.status, "deferred_issue_execution"),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${created.id}`,
      ));
      expect(deferredWakes).toHaveLength(0);
    } finally {
      f.services.dispose();
    }
  }, 60_000);

  it("coalesces a simultaneous assigned-work-sweep and sendMessage race into one run with no deferred repeat run", async () => {
    const f = await seedFixture();
    try {
      const created = await f.services.issues.create({
        companyId: f.companyId,
        title: "Query LLM Wiki: simultaneous race",
        status: "todo",
        assigneeAgentId: f.agentId,
        surfaceVisibility: "plugin_operation",
        originKind: `plugin:${PLUGIN_KEY}:operation:query`,
      });
      // Move createdAt past both PLUGIN_OPERATION_LAUNCH_GRACE_MS (60s) and SETTLING_GRACE_MS (90s)
      // so assigned-work-sweep actively attempts to admit a run at the exact same instant as sendMessage.
      const aged = new Date(Date.now() - 3 * 60_000);
      await db.update(issues).set({ createdAt: aged, updatedAt: aged }).where(eq(issues.id, created.id));

      const session = await f.services.agentSessions.create({
        agentId: f.agentId,
        companyId: f.companyId,
        taskKey: `plugin:${PLUGIN_KEY}:session:query:${created.id}`,
      });

      const [sweepResult, sendResult] = await Promise.all([
        f.recovery.assignedWork.checkIssue({ companyId: f.companyId, issueId: created.id }),
        f.services.agentSessions.sendMessage({
          sessionId: session.sessionId,
          companyId: f.companyId,
          issueId: created.id,
          prompt: "Concurrent race question",
          reason: "LLM Wiki query",
        }),
      ]);

      expect(sweepResult).not.toBeNull();
      expect(sendResult.runId).toBeTruthy();

      const allRuns = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, f.companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${created.id}`));
      expect(allRuns).toHaveLength(1);
      expect(allRuns[0]!.id).toBe(sendResult.runId);
      // Even if the sweep acquired the Postgres issue lock first, sendMessage coalesced
      // into that queued run and merged paperclipAgentMessage so the prompt is preserved.
      expect(allRuns[0]!.contextSnapshot).toMatchObject({
        issueId: created.id,
        taskId: created.id,
        paperclipAgentMessage: expect.objectContaining({
          text: "Concurrent race question",
          source: "plugin_session",
          sessionId: session.sessionId,
        }),
      });

      const deferredWakes = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, f.companyId),
        eq(agentWakeupRequests.status, "deferred_issue_execution"),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${created.id}`,
      ));
      expect(deferredWakes).toHaveLength(0);

      // A concurrent second sendMessage for the same issue attaches to the same single run.
      const [repeatA, repeatB] = await Promise.all([
        f.services.agentSessions.sendMessage({
          sessionId: session.sessionId,
          companyId: f.companyId,
          issueId: created.id,
          prompt: "Concurrent race question",
        }),
        f.services.agentSessions.sendMessage({
          sessionId: session.sessionId,
          companyId: f.companyId,
          issueId: created.id,
          prompt: "Concurrent race question",
        }),
      ]);
      expect(repeatA.runId).toBe(sendResult.runId);
      expect(repeatB.runId).toBe(sendResult.runId);

      const runsAfterRepeats = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, f.companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${created.id}`));
      expect(runsAfterRepeats).toHaveLength(1);
    } finally {
      f.services.dispose();
    }
  }, 60_000);

  it("enforces execution authority and delivers canonical native final response after server publication commit", async () => {
    const f = await seedFixture();
    try {
      const session = await f.services.agentSessions.create({
        agentId: f.agentId,
        companyId: f.companyId,
        taskKey: `plugin:${PLUGIN_KEY}:session:auth-native`,
      });

      // Unauthorized issue assigned to another agent must be rejected with 0 runs created.
      const wrongAssignee = await f.services.issues.create({
        companyId: f.companyId,
        title: "Assigned elsewhere",
        status: "todo",
        assigneeAgentId: f.otherAgentId,
        surfaceVisibility: "plugin_operation",
        originKind: `plugin:${PLUGIN_KEY}:operation:query`,
      });
      await expect(f.services.agentSessions.sendMessage({
        sessionId: session.sessionId,
        companyId: f.companyId,
        issueId: wrongAssignee.id,
        prompt: "nope",
      })).rejects.toThrow(/not assigned to this session's agent/i);

      // Ordinary non-plugin issue assigned to the same agent must also be rejected.
      const foreignIssueId = randomUUID();
      await db.insert(issues).values({
        id: foreignIssueId,
        companyId: f.companyId,
        title: "Human task",
        status: "todo",
        assigneeAgentId: f.agentId,
        issueNumber: 500,
        identifier: `HUM-${foreignIssueId.slice(0, 6)}`,
      });
      await expect(f.services.agentSessions.sendMessage({
        sessionId: session.sessionId,
        companyId: f.companyId,
        issueId: foreignIssueId,
        prompt: "nope",
      })).rejects.toThrow(/not created by this plugin/i);

      // Authorized issue: launch native run, simulate premature `succeeded` before publication commit,
      // then commit comment + presentationDecision and verify canonical delivery.
      const owned = await f.services.issues.create({
        companyId: f.companyId,
        title: "Query LLM Wiki: native canonical",
        status: "todo",
        assigneeAgentId: f.agentId,
        surfaceVisibility: "plugin_operation",
        originKind: `plugin:${PLUGIN_KEY}:operation:query`,
      });
      const { runId } = await f.services.agentSessions.sendMessage({
        sessionId: session.sessionId,
        companyId: f.companyId,
        issueId: owned.id,
        prompt: "What is canonical?",
      });

      // Mark run succeeded in native runtime while presentationDecision is still uncommitted.
      await db.update(heartbeatRuns).set({
        status: "succeeded",
        runtimeMode: "native",
        nativePhase: "finalizing",
        resultJson: { summary: "Premature incomplete summary" },
        finishedAt: new Date(),
      }).where(eq(heartbeatRuns.id, runId));

      publishLiveEvent({
        companyId: f.companyId,
        type: "heartbeat.run.status",
        payload: { runId, status: "succeeded", finalText: "Premature incomplete summary" },
      });

      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(f.notifyWorker).not.toHaveBeenCalled();

      // Commit the published issue comment and server presentationDecision.
      const [publishedComment] = await db.insert(issueComments).values({
        companyId: f.companyId,
        issueId: owned.id,
        authorAgentId: f.agentId,
        body: "Canonical published native wiki answer",
      }).returning();

      await db.update(heartbeatRuns).set({
        nativePhase: "committed",
        resultJson: {
          summary: "Premature incomplete summary",
          presentationDecision: {
            schema: "paperclip.run_presentation_decision.v1",
            commentAction: "create",
            commentId: publishedComment!.id,
          },
        },
      }).where(eq(heartbeatRuns.id, runId));

      await vi.waitFor(() => expect(f.notifyWorker).toHaveBeenCalledOnce(), { timeout: 3_000 });
      expect(f.notifyWorker.mock.calls[0][1]).toMatchObject({
        sessionId: session.sessionId,
        runId,
        eventType: "done",
        message: "Canonical published native wiki answer",
        payload: expect.objectContaining({
          finalText: "Canonical published native wiki answer",
          canonicalFinalResponse: true,
        }),
      });
    } finally {
      f.services.dispose();
    }
  }, 60_000);
});
