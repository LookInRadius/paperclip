import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  budgetPolicies,
  companies,
  companyMemberships,
  costEvents,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRelations,
  issues,
  plugins,
} from "@paperclipai/db";
import { buildHostServices } from "../services/plugin-host-services.js";
import { heartbeatService } from "../services/heartbeat.js";
import { recoveryService } from "../services/recovery/service.js";
import { closeProcessRunAdmission, resetProcessRunAdmissionForTests } from "../services/heartbeat/run-admission.js";
import { publishLiveEvent } from "../services/live-events.js";
import { registerServerAdapter, unregisterServerAdapter, type ServerAdapterModule } from "../adapters/index.js";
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
    await db.insert(authUsers).values({
      id: userId,
      name: "Wiki Owner",
      email: `${userId}@example.test`,
      createdAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoNothing();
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
          finalResponseCommentPublished: true,
          finalResponseCommentId: publishedComment!.id,
        }),
      });
      // A19-R02: Server already published the single canonical comment; plugin
      // suppresses its own comment when `finalResponseCommentPublished: true`.
      const issueCommentRows = await db.select().from(issueComments).where(and(
        eq(issueComments.companyId, f.companyId),
        eq(issueComments.issueId, owned.id),
      ));
      expect(issueCommentRows).toHaveLength(1);
    } finally {
      f.services.dispose();
    }
  }, 60_000);

  it("proves DB-atomic admission across real queued->running agent execution, initial prompt delivery, and irrelevant-run/late-repeat rejection (A19-R01)", async () => {
    const adapterType = `a19_test_runner_${randomUUID().slice(0, 8)}`;
    const executedContexts: Array<{ runId: string; context: Record<string, unknown> }> = [];
    const barrierState: { releaseCurrentRun: (() => void) | null; runStartedSignal: (() => void) | null } = {
      releaseCurrentRun: null,
      runStartedSignal: null,
    };
    const armRunBarrier = () => {
      let startedResolve!: () => void;
      const started = new Promise<void>((resolve) => { startedResolve = resolve; });
      barrierState.runStartedSignal = startedResolve;
      const gate = new Promise<void>((resolve) => { barrierState.releaseCurrentRun = resolve; });
      return { started, gate };
    };
    let activeGate: Promise<void> = Promise.resolve();

    const controlledAdapter: ServerAdapterModule = {
      type: adapterType,
      execute: async (ctx) => {
        executedContexts.push({ runId: ctx.runId, context: { ...ctx.context } });
        barrierState.runStartedSignal?.();
        await activeGate;
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          summary: "Controlled agent completed",
        };
      },
      testEnvironment: async () => ({
        adapterType,
        status: "pass",
        checks: [],
        testedAt: new Date(0).toISOString(),
      }),
      models: [{ id: "controlled-model", label: "Controlled Model" }],
      supportsLocalAgentJwt: false,
    };

    registerServerAdapter(controlledAdapter);
    const f = await seedFixture();
    try {
      // Configure the agent to use our controlled real in-process adapter.
      await db.update(agents).set({ adapterType }).where(eq(agents.id, f.agentId));

      // --- Scenario A: sweep queues run first while admission is paused, then sendMessage
      //     atomically merges its initial prompt before queued -> running executes the agent. ---
      const issueA = await f.services.issues.create({
        companyId: f.companyId,
        title: "Query LLM Wiki: queued->running prompt delivery",
        status: "todo",
        assigneeAgentId: f.agentId,
        surfaceVisibility: "plugin_operation",
        originKind: `plugin:${PLUGIN_KEY}:operation:query`,
      });
      const aged = new Date(Date.now() - 3 * 60_000);
      await db.update(issues).set({ createdAt: aged, updatedAt: aged }).where(eq(issues.id, issueA.id));

      const sessionA = await f.services.agentSessions.create({
        agentId: f.agentId,
        companyId: f.companyId,
        taskKey: `plugin:${PLUGIN_KEY}:session:query:${issueA.id}`,
      });

      const sweepCheck = await f.recovery.assignedWork.checkIssue({ companyId: f.companyId, issueId: issueA.id });
      expect(sweepCheck?.outcome).toBe("repaired");

      // sendMessage coalesces into the queued sweep run and merges paperclipAgentMessage.
      const sendA = await f.services.agentSessions.sendMessage({
        sessionId: sessionA.sessionId,
        companyId: f.companyId,
        issueId: issueA.id,
        prompt: "Exact initial wiki prompt A",
        reason: "LLM Wiki query",
      });

      // Open admission and let the real heartbeat queue claim queued -> running!
      const barrierA = armRunBarrier();
      activeGate = barrierA.gate;
      resetProcessRunAdmissionForTests();
      await f.heartbeat.resumeQueuedRunsForAgent(f.companyId, f.agentId);
      await barrierA.started;

      // Verify the running row transitioned to `running` and received the exact initial prompt.
      const [runningRowA] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, sendA.runId));
      expect(runningRowA?.status).toBe("running");
      expect(executedContexts).toHaveLength(1);
      expect(executedContexts[0]).toMatchObject({
        runId: sendA.runId,
        context: expect.objectContaining({
          issueId: issueA.id,
          paperclipAgentMessage: expect.objectContaining({
            text: "Exact initial wiki prompt A",
            source: "plugin_session",
            sessionId: sessionA.sessionId,
          }),
        }),
      });

      // While run A is genuinely RUNNING:
      // 1) A different session MUST be rejected (no attachment to irrelevant run, no deferred wake).
      const otherSession = await f.services.agentSessions.create({
        agentId: f.agentId,
        companyId: f.companyId,
        taskKey: `plugin:${PLUGIN_KEY}:session:query:other-${issueA.id}`,
      });
      await expect(f.services.agentSessions.sendMessage({
        sessionId: otherSession.sessionId,
        companyId: f.companyId,
        issueId: issueA.id,
        prompt: "Foreign session prompt",
      })).rejects.toThrow(/already has an active run/i);

      // 2) Same session with a different prompt MUST also be rejected (never overwrite/attach).
      await expect(f.services.agentSessions.sendMessage({
        sessionId: sessionA.sessionId,
        companyId: f.companyId,
        issueId: issueA.id,
        prompt: "Different prompt while running",
      })).rejects.toThrow(/already has an active run/i);

      // 3) Exact duplicate (same session + same prompt) attaches idempotently to run A.
      const duplicateA = await f.services.agentSessions.sendMessage({
        sessionId: sessionA.sessionId,
        companyId: f.companyId,
        issueId: issueA.id,
        prompt: "Exact initial wiki prompt A",
      });
      expect(duplicateA.runId).toBe(sendA.runId);

      // Zero deferred wakes exist, so finishing run A triggers ZERO late repeat runs.
      const deferredBeforeFinishA = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, f.companyId),
        eq(agentWakeupRequests.status, "deferred_issue_execution"),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${issueA.id}`,
      ));
      expect(deferredBeforeFinishA).toHaveLength(0);

      barrierState.releaseCurrentRun?.();
      await vi.waitFor(async () => {
        const [doneRow] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, sendA.runId));
        expect(doneRow?.status).toBe("succeeded");
      }, { timeout: 5_000 });

      const allRunsA = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, f.companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueA.id}`));
      expect(allRunsA).toHaveLength(1);

      // --- Scenario B: an assignment run ALREADY transitioned `queued -> running` WITHOUT
      //     `paperclipAgentMessage`. sendMessage MUST refuse to attach AND create 0 deferred wakes
      //     (no silent attachment without prompt, no late repeat run after it finishes). ---
      const issueB = await f.services.issues.create({
        companyId: f.companyId,
        title: "Query LLM Wiki: already running without prompt",
        status: "todo",
        assigneeAgentId: f.agentId,
        surfaceVisibility: "plugin_operation",
        originKind: `plugin:${PLUGIN_KEY}:operation:query`,
      });
      await db.update(issues).set({ createdAt: aged, updatedAt: aged }).where(eq(issues.id, issueB.id));
      const sessionB = await f.services.agentSessions.create({
        agentId: f.agentId,
        companyId: f.companyId,
        taskKey: `plugin:${PLUGIN_KEY}:session:query:${issueB.id}`,
      });

      const barrierB = armRunBarrier();
      activeGate = barrierB.gate;
      const sweepB = await f.recovery.assignedWork.checkIssue({ companyId: f.companyId, issueId: issueB.id });
      expect(sweepB?.outcome).toBe("repaired");
      await barrierB.started;

      // Now the assignment run is genuinely `running` without `paperclipAgentMessage`.
      await expect(f.services.agentSessions.sendMessage({
        sessionId: sessionB.sessionId,
        companyId: f.companyId,
        issueId: issueB.id,
        prompt: "Must not attach to running assignment run",
      })).rejects.toThrow(/already has an active run/i);

      const deferredB = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, f.companyId),
        eq(agentWakeupRequests.status, "deferred_issue_execution"),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${issueB.id}`,
      ));
      expect(deferredB).toHaveLength(0);

      barrierState.releaseCurrentRun?.();
      await vi.waitFor(async () => {
        const runsB = await db.select().from(heartbeatRuns)
          .where(and(eq(heartbeatRuns.companyId, f.companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueB.id}`));
        expect(runsB).toHaveLength(1);
        expect(runsB[0]?.status).toBe("succeeded");
      }, { timeout: 5_000 });

      // Confirm no late repeat run spawned after the irrelevant run completed.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const runsAfterB = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, f.companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueB.id}`));
      expect(runsAfterB).toHaveLength(1);
    } finally {
      barrierState.releaseCurrentRun?.();
      f.services.dispose();
      unregisterServerAdapter(adapterType);
    }
  }, 60_000);

  it("enforces blockedBy task dependencies, budget hard-stop limits, and preserves other plugins' recovery dispatch", async () => {
    const f = await seedFixture();
    try {
      const session = await f.services.agentSessions.create({
        agentId: f.agentId,
        companyId: f.companyId,
        taskKey: `plugin:${PLUGIN_KEY}:session:constraints`,
      });

      // 1. Open `blockedBy` dependency must prevent sendMessage from starting any run.
      const blockerId = randomUUID();
      await db.insert(issues).values({
        id: blockerId,
        companyId: f.companyId,
        title: "Open prerequisite blocker",
        status: "in_progress",
        issueNumber: 701,
        identifier: `BLK-${blockerId.slice(0, 6)}`,
      });
      const dependentIssue = await f.services.issues.create({
        companyId: f.companyId,
        title: "Query LLM Wiki: blocked by dependency",
        status: "todo",
        assigneeAgentId: f.agentId,
        surfaceVisibility: "plugin_operation",
        originKind: `plugin:${PLUGIN_KEY}:operation:query`,
      });
      await db.insert(issueRelations).values({
        companyId: f.companyId,
        issueId: blockerId,
        relatedIssueId: dependentIssue.id,
        type: "blocks",
      });

      await expect(f.services.agentSessions.sendMessage({
        sessionId: session.sessionId,
        companyId: f.companyId,
        issueId: dependentIssue.id,
        prompt: "Blocked by dependency",
      })).rejects.toThrow(/skipped by heartbeat policy/i);

      const blockedRuns = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, f.companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${dependentIssue.id}`));
      expect(blockedRuns).toHaveLength(0);

      // 2. Budget hard-stop must block sendMessage from starting any run.
      const budgetIssue = await f.services.issues.create({
        companyId: f.companyId,
        title: "Query LLM Wiki: budget hard-stop",
        status: "todo",
        assigneeAgentId: f.agentId,
        surfaceVisibility: "plugin_operation",
        originKind: `plugin:${PLUGIN_KEY}:operation:query`,
      });
      await db.insert(budgetPolicies).values({
        companyId: f.companyId,
        scopeType: "company",
        scopeId: f.companyId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        amount: 100,
        hardStopEnabled: true,
        notifyEnabled: false,
      });
      await db.insert(costEvents).values({
        companyId: f.companyId,
        agentId: f.agentId,
        provider: "openai",
        biller: "openai",
        model: "gpt-test",
        inputTokens: 1000,
        outputTokens: 500,
        costCents: 250,
        occurredAt: new Date(),
      });

      await expect(f.services.agentSessions.sendMessage({
        sessionId: session.sessionId,
        companyId: f.companyId,
        issueId: budgetIssue.id,
        prompt: "Over budget",
      })).rejects.toThrow(/budget|hard stop|exceeded/i);

      const budgetRuns = await db.select().from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, f.companyId), sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${budgetIssue.id}`));
      expect(budgetRuns).toHaveLength(0);

      // Clear budget policy so we can verify other plugins' recovery dispatch cleanly.
      await db.delete(budgetPolicies).where(eq(budgetPolicies.companyId, f.companyId));

      // 3. Other plugins' operation issues: explicit wakeup works immediately and
      //    recovery dispatches abandoned ones after the launch grace window.
      const otherPluginIssueId = randomUUID();
      const aged = new Date(Date.now() - 3 * 60_000);
      await db.insert(issues).values({
        id: otherPluginIssueId,
        companyId: f.companyId,
        title: "Other plugin operation",
        status: "todo",
        assigneeAgentId: f.agentId,
        originKind: "plugin:paperclip.missions:operation",
        issueNumber: 702,
        identifier: `MIS-${otherPluginIssueId.slice(0, 6)}`,
        createdAt: aged,
        updatedAt: aged,
      });
      const recovered = await f.recovery.reconcileStrandedAssignedIssues({
        companyId: f.companyId,
        issueId: otherPluginIssueId,
        skipRelatedRecovery: true,
      });
      expect(recovered.assignmentDispatched).toBe(1);
    } finally {
      f.services.dispose();
    }
  }, 60_000);
});
