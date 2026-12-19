import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishLiveEvent } from "../services/live-events.js";
import { agentTaskSessions, heartbeatRuns, issueComments, issues as issuesTable } from "@paperclipai/db";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { readCanonicalFinalResponse } from "../services/plugin-session-final-response.js";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import { homedir } from "node:os";
import { setImmediate } from "node:timers/promises";

const { readSettings, resolveSecretVersion } = vi.hoisted(() => ({
  readSettings: vi.fn(async () => ({ censorUsernameInLogs: true })),
  resolveSecretVersion: vi.fn(async ({ material }: { material: { synthetic: string } }) => material.synthetic),
}));

vi.mock("../services/instance-settings.js", () => ({
  instanceSettingsService: () => ({ getGeneral: readSettings }),
}));
vi.mock("../secrets/provider-registry.js", () => ({ getSecretProvider: () => ({
  createSecret: async ({ value }: { value: string }) => ({ material: { synthetic: value } }),
  resolveVersion: resolveSecretVersion,
}) }));

const mockWakeup = vi.hoisted(() => vi.fn());
const mockHeartbeatService = vi.hoisted(() => vi.fn(() => ({ wakeup: mockWakeup })));

vi.mock("../services/heartbeat.js", () => ({
  heartbeatService: mockHeartbeatService,
}));

const mockGetIssueById = vi.hoisted(() => vi.fn());
vi.mock("../services/issues.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/issues.js")>();
  return { ...actual, issueService: (...args: Parameters<typeof actual.issueService>) =>
    ({ ...actual.issueService(...args), getById: mockGetIssueById }) };
});

import { buildHostServices } from "../services/plugin-host-services.js";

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

function createSessionLookupDb(session: {
  id: string;
  companyId: string;
  agentId: string;
  taskKey: string;
}) {
  const query = {
    from: () => query,
    where: () => query,
    then: (resolve: (rows: typeof session[]) => unknown) => Promise.resolve(resolve([session])),
  };
  return {
    select: () => query,
  } as never;
}

function createRunRedactionDb(session: Parameters<typeof createSessionLookupDb>[0]) {
  let contextSnapshot: unknown = {};
  const db = {
    select: () => ({ from: (table: unknown) => {
      const rows = () => table === heartbeatRuns ? [{ contextSnapshot }] : [session];
      const query = { where: () => query, for: () => query,
        then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows()).then(resolve) };
      return query;
    } }),
    update: () => ({ set: (value: { contextSnapshot: unknown }) => ({ where: async () => { contextSnapshot = value.contextSnapshot; } }) }),
    transaction: async (callback: (tx: unknown) => unknown) => callback(db),
  };
  return db;
}

describe("plugin agent sessions", () => {
  beforeEach(() => {
    readSettings.mockReset().mockResolvedValue({ censorUsernameInLogs: true });
    resolveSecretVersion.mockReset().mockImplementation(async ({ material }) => material.synthetic);
  });
  it("redacts registered native run secrets before notifying the plugin worker", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    const db = createRunRedactionDb(session);
    const secret = "synthetic-registered-run-secret";
    await createRunSecretRedactionRegistry(db as never).register(session.companyId, "run-1", secret);
    const notifyWorker = vi.fn();
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "synthetic" });
      const native = { runId: "run-1", seq: 1, message: `output ${secret}`, payload: {
        prpEvent: { payload: { text: `output ${secret}`, apiKey: "unregistered-credential", cwd: `${homedir()}/synthetic` } },
      } };
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: native });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledOnce());
      const delivered = notifyWorker.mock.calls[0][1];
      expect(JSON.stringify(delivered)).not.toContain(secret);
      expect(JSON.stringify(delivered)).not.toContain("unregistered-credential");
      expect(JSON.stringify(delivered)).not.toContain(`${homedir()}/synthetic`);
      expect(delivered.message).toBe(`output ${REDACTED_EVENT_VALUE}`);
      expect(native.message).toContain(secret);
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.log",
        payload: { runId: "run-1", seq: 2, chunk: `legacy ${secret}` } });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledTimes(2));
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status",
        payload: { runId: "run-1", status: "succeeded", finalText: `done ${secret}` } });
      await vi.waitFor(() => expect(notifyWorker.mock.calls.at(-1)![1].eventType).toBe("done"));
      expect(notifyWorker).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(notifyWorker.mock.calls)).not.toContain(secret);
      expect(notifyWorker.mock.calls.at(-1)![1].message).toBe(`done ${REDACTED_EVENT_VALUE}`);
    } finally { services.dispose(); }
  });

  it.each(["settings", "registered secret"])("ends plugin delivery with a safe error when final-status %s redaction fails", async source => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    const db = createRunRedactionDb(session);
    const secret = "synthetic-final-run-secret";
    await createRunSecretRedactionRegistry(db as never).register(session.companyId, "run-1", secret);
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "synthetic" });
      if (source === "settings") readSettings.mockRejectedValueOnce(new Error(`unavailable ${secret}`));
      else resolveSecretVersion.mockRejectedValueOnce(new Error(`unavailable ${secret}`));
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status",
        payload: { runId: "run-1", status: "succeeded", finalText: `done ${secret}` } });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledOnce());
      expect(notifyWorker).toHaveBeenCalledWith("agents.sessions.event", {
        sessionId: session.id, runId: "run-1", seq: 0, eventType: "error", stream: "system",
        message: "Run event delivery unavailable", payload: { reason: "delivery_unavailable" },
      });
      expect(JSON.stringify(notifyWorker.mock.calls)).not.toContain(secret);
      readSettings.mockClear();
      resolveSecretVersion.mockClear();
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event",
        payload: { runId: "run-1", seq: 2, message: `later ${secret}` } });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status",
        payload: { runId: "run-1", status: "succeeded", finalText: `later ${secret}` } });
      await setImmediate();
      expect(notifyWorker).toHaveBeenCalledOnce();
      expect(readSettings).not.toHaveBeenCalled();
      expect(resolveSecretVersion).not.toHaveBeenCalled();
    } finally { services.dispose(); }
  });

  it("finishes an expired plugin subscription with a delivery error", async () => {
    vi.useFakeTimers();
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const services = buildHostServices(createSessionLookupDb(session), "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "synthetic" });
      await vi.advanceTimersByTimeAsync(30 * 60 * 1_000);
      expect(notifyWorker).toHaveBeenCalledOnce();
      expect(notifyWorker.mock.calls[0][1]).toMatchObject({ eventType: "error", payload: { reason: "delivery_unavailable" } });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status",
        payload: { runId: "run-1", status: "succeeded", finalText: "late result" } });
      await vi.advanceTimersByTimeAsync(30 * 60 * 1_000);
      expect(notifyWorker).toHaveBeenCalledOnce();
      expect(readSettings).not.toHaveBeenCalled();
    } finally {
      services.dispose();
      vi.useRealTimers();
    }
  });

  it("cannot notify a disposed plugin when an earlier redaction read settles", async () => {
    let release!: (value: { censorUsernameInLogs: boolean }) => void;
    readSettings.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const services = buildHostServices(createSessionLookupDb(session), "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "synthetic" });
    publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: { runId: "run-1", seq: 1 } });
    await vi.waitFor(() => expect(readSettings).toHaveBeenCalledOnce());
    services.dispose();
    readSettings.mockClear();
    release({ censorUsernameInLogs: true });
    await setImmediate();
    publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status", payload: { runId: "run-1", status: "succeeded" } });
    await setImmediate();
    expect(notifyWorker).not.toHaveBeenCalled();
    expect(readSettings).not.toHaveBeenCalled();
  });
  it("delivers the message body in wake context and returns final assistant text on done", async () => {
    const companyId = "company-1";
    const agentId = "agent-1";
    const sessionId = "session-1";
    const notifyWorker = vi.fn();
    mockWakeup.mockReset();
    mockWakeup.mockResolvedValue({ id: "run-1" });

    const services = buildHostServices(
      createSessionLookupDb({
        id: sessionId,
        companyId,
        agentId,
        taskKey: "plugin:paperclip.gateway:session:session-1",
      }),
      "plugin-record-id",
      "paperclip.gateway",
      createEventBusStub(),
      notifyWorker,
    );

    await expect(
      services.agentSessions.sendMessage({
        sessionId,
        companyId,
        prompt: "hello",
        reason: "gateway_chat_message",
      }),
    ).resolves.toEqual({ runId: "run-1" });

    expect(mockWakeup).toHaveBeenCalledWith(
      agentId,
      expect.objectContaining({
        payload: { prompt: "hello" },
        contextSnapshot: {
          taskKey: "plugin:paperclip.gateway:session:session-1",
          wakeReason: "gateway_chat_message",
          wakeSource: "automation",
          wakeTriggerDetail: "system",
          paperclipAgentMessage: {
            text: "hello",
            source: "plugin_session",
            pluginKey: "paperclip.gateway",
            sessionId,
          },
        },
      }),
    );

    publishLiveEvent({
      companyId,
      type: "heartbeat.run.status",
      payload: {
        runId: "run-1",
        status: "succeeded",
        finalText: "Hello! How can I help?",
      },
    });

    await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledWith(
      "agents.sessions.event",
      expect.objectContaining({
        sessionId,
        runId: "run-1",
        eventType: "done",
        message: "Hello! How can I help?",
      }),
    ));

    services.dispose();
  });

  function createReconcileDb(
    session: { id: string; companyId: string; agentId: string; taskKey: string },
    run: Record<string, unknown> | null,
    issue: Record<string, unknown> | null = null,
    comments: Array<Record<string, unknown>> = [],
  ) {
    const state = { run, issue, comments };
    const rowsFor = (table: unknown) => table === heartbeatRuns ? (state.run ? [state.run] : [])
      : table === issuesTable ? (state.issue ? [state.issue] : [])
      : table === issueComments ? state.comments
      : [session];
    const db = {
      state,
      select: () => ({ from: (table: unknown) => {
        const query: Record<string, unknown> = { where: () => query, for: () => query, limit: () => query, orderBy: () => query,
          then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rowsFor(table)).then(resolve) };
        return query;
      } }),
    };
    return db;
  }

  it("delivers a terminal run that finished before the subscription existed", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const db = createReconcileDb(session, { id: "run-1", agentId: "agent-1", companyId: "company-1", status: "succeeded",
      invocationSource: "automation", triggerDetail: "system", error: null, errorCode: null, startedAt: null, finishedAt: null,
      contextSnapshot: {}, resultJson: { summary: "Fast canonical answer" } });
    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q" });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalled());
      expect(notifyWorker.mock.calls.at(-1)![1]).toMatchObject({ eventType: "done", runId: "run-1", sessionId: session.id });
    } finally { services.dispose(); }
  });

  it("delivers a terminal event at most once even when both live event and DB reconciliation report it", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const db = createReconcileDb(session, { id: "run-1", agentId: "agent-1", companyId: "company-1", status: "succeeded",
      invocationSource: "automation", triggerDetail: "system", error: null, errorCode: null, startedAt: null, finishedAt: null,
      contextSnapshot: {}, resultJson: { summary: "Once-only answer" } });
    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q" });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status",
        payload: { runId: "run-1", status: "succeeded", finalText: "Duplicate live answer" } });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.log",
        payload: { runId: "run-1", seq: 9, chunk: "late noise" } });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalled());
      await setImmediate();
      const doneCalls = notifyWorker.mock.calls.filter(([, payload]) => payload.eventType === "done");
      expect(doneCalls).toHaveLength(1);
    } finally { services.dispose(); }
  });

  it("delivers a failed run that finished before the subscription existed as an error with the diagnostic", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const db = createReconcileDb(session, { id: "run-1", agentId: "agent-1", companyId: "company-1", status: "failed",
      invocationSource: "automation", triggerDetail: "system", error: "boom", errorCode: "x", startedAt: null, finishedAt: null,
      contextSnapshot: {}, resultJson: null });
    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q" });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalled());
      expect(notifyWorker.mock.calls.at(-1)![1]).toMatchObject({ eventType: "error", message: "Run failed: boom" });
    } finally { services.dispose(); }
  });

  it("does not forward system lifecycle or tool diagnostic events as answer chunks", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const services = buildHostServices(createSessionLookupDb(session), "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q" });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: { runId: "run-1", seq: 1, stream: "system", message: "lifecycle noise" } });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: { runId: "run-1", seq: 2, eventType: "run.presentation.resolved", message: "presentation" } });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: { runId: "run-1", seq: 3, eventType: "semantic_tool.input", message: "tool args" } });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: { runId: "run-1", seq: 4, eventType: "semantic_tool.result", message: "tool result" } });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: { runId: "run-1", seq: 5, eventType: "harness.diagnostic", message: "diagnostic" } });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: { runId: "run-1", seq: 6, stream: "stdout", message: "real" } });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledOnce());
      await setImmediate();
      expect(notifyWorker).toHaveBeenCalledOnce();
      expect(notifyWorker.mock.calls[0][1]).toMatchObject({ eventType: "chunk", message: "real" });
    } finally { services.dispose(); }
  });

  it("waits for a native run's committed publication decision and delivers the canonical comment instead of premature text", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-native-1" });
    const notifyWorker = vi.fn();
    const db = createReconcileDb(
      session,
      {
        id: "run-native-1",
        agentId: "agent-1",
        companyId: "company-1",
        status: "running",
        runtimeMode: "native",
        nativePhase: "finalizing",
        contextSnapshot: {},
        resultJson: { summary: "premature partial text" },
      },
      null,
      [],
    );
    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q" });
      db.state.run = {
        ...db.state.run!,
        status: "succeeded",
        nativePhase: "finalizing",
        resultJson: { summary: "premature partial text" },
      };
      publishLiveEvent({
        companyId: session.companyId,
        type: "heartbeat.run.status",
        payload: { runId: "run-native-1", status: "succeeded", finalText: "premature partial text" },
      });
      // Give the poller one tick while presentation is still undecided: must not emit premature text.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(notifyWorker).not.toHaveBeenCalled();

      // Now commit the server's publication decision and comment.
      db.state.comments = [{ id: "comment-1", companyId: session.companyId, body: "Canonical committed answer" }];
      db.state.run = {
        ...db.state.run!,
        nativePhase: "committed",
        resultJson: {
          summary: "premature partial text",
          presentationDecision: {
            schema: "paperclip.run_presentation_decision.v1",
            commentAction: "create",
            commentId: "comment-1",
          },
        },
      };
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledOnce(), { timeout: 2_000 });
      expect(notifyWorker.mock.calls[0][1]).toMatchObject({
        eventType: "done",
        runId: "run-native-1",
        message: "Canonical committed answer",
        payload: expect.objectContaining({
          finalText: "Canonical committed answer",
          canonicalFinalResponse: true,
          finalResponseCommentPublished: true,
          finalResponseCommentId: "comment-1",
        }),
      });
    } finally { services.dispose(); }
  });

  it("reports an explicit error when a native run's server publication fails or never commits in time", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-native-fail" });
    const notifyWorker = vi.fn();
    const db = createReconcileDb(session, {
      id: "run-native-fail",
      agentId: "agent-1",
      companyId: "company-1",
      status: "running",
      runtimeMode: "native",
      nativePhase: "finalizing",
      contextSnapshot: {},
      resultJson: {},
    });
    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q" });
      db.state.run = {
        ...db.state.run!,
        status: "succeeded",
        nativePhase: "committed",
        resultJson: { responsePublication: { state: "failed" } },
      };
      publishLiveEvent({
        companyId: session.companyId,
        type: "heartbeat.run.status",
        payload: { runId: "run-native-fail", status: "succeeded", finalText: "should not be used" },
      });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledOnce(), { timeout: 2_000 });
      expect(notifyWorker.mock.calls[0][1]).toMatchObject({
        eventType: "error",
        message: "Run succeeded but its final response publication failed",
      });

      // Timeout boundary check directly on readCanonicalFinalResponse.
      const pendingDb = createReconcileDb(session, {
        id: "run-native-pending",
        agentId: "agent-1",
        companyId: "company-1",
        status: "succeeded",
        runtimeMode: "native",
        nativePhase: "finalizing",
        resultJson: { summary: "premature" },
      });
      await expect(readCanonicalFinalResponse(pendingDb as never, {
        runId: "run-native-pending",
        companyId: session.companyId,
        waitMs: 15,
        pollMs: 5,
      })).resolves.toEqual({ kind: "pending" });
    } finally { services.dispose(); }
  });

  it("isolates concurrent sessions by run id", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValueOnce({ id: "run-a" }).mockResolvedValueOnce({ id: "run-b" });
    const notifyWorker = vi.fn();
    const services = buildHostServices(createSessionLookupDb(session), "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "a" });
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "b" });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.status", payload: { runId: "run-b", status: "succeeded", finalText: "B" } });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledOnce());
      expect(notifyWorker.mock.calls[0][1]).toMatchObject({ runId: "run-b", message: "B" });
    } finally { services.dispose(); }
  });

  it("binds the run to an authorized plugin issue and rejects unauthorized, foreign, unassigned, or non-wakeable issues", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockReset().mockResolvedValue({ id: "run-1" });
    const validIssue = {
      id: "issue-1",
      companyId: "company-1",
      title: "t",
      status: "todo",
      assigneeAgentId: "agent-1",
      assigneeUserId: null,
      hiddenAt: null,
      originKind: "plugin:paperclip.gateway:operation:query",
    };
    const db = createReconcileDb(session, null, validIssue);
    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), vi.fn());
    try {
      mockGetIssueById.mockResolvedValue(validIssue);
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q", issueId: "issue-1" });
      expect(mockWakeup).toHaveBeenCalledWith("agent-1", expect.objectContaining({
        allowDeferredExecution: false,
        payload: { prompt: "q", issueId: "issue-1" },
        contextSnapshot: expect.objectContaining({ issueId: "issue-1", taskId: "issue-1" }),
      }));

      const rejectedCases: Array<[string, Record<string, unknown>, RegExp]> = [
        ["other company", { ...validIssue, companyId: "company-2" }, /company|not found/i],
        ["unassigned", { ...validIssue, assigneeAgentId: null }, /not assigned to this session's agent/i],
        ["different agent", { ...validIssue, assigneeAgentId: "agent-2" }, /not assigned to this session's agent/i],
        ["assigned to user", { ...validIssue, assigneeUserId: "user-1" }, /assigned to a user/i],
        ["hidden issue", { ...validIssue, hiddenAt: new Date() }, /hidden issue/i],
        ["non-plugin origin", { ...validIssue, originKind: null }, /not created by this plugin/i],
        ["other plugin origin", { ...validIssue, originKind: "plugin:other.plugin:operation:query" }, /not created by this plugin/i],
        ["done status", { ...validIssue, status: "done" }, /cannot start a run/i],
        ["cancelled status", { ...validIssue, status: "cancelled" }, /cannot start a run/i],
        ["backlog status", { ...validIssue, status: "backlog" }, /cannot start a run/i],
      ];

      for (const [_label, badIssue, pattern] of rejectedCases) {
        mockWakeup.mockClear();
        db.state.issue = badIssue;
        mockGetIssueById.mockResolvedValue(badIssue);
        await expect(
          services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q", issueId: "issue-1" }),
        ).rejects.toThrow(pattern);
        expect(mockWakeup).not.toHaveBeenCalled();
      }
    } finally { services.dispose(); }
  });

  it("initializes timeoutTimer and subscription entry before awaiting DB reconciliation so instant terminal events clean up safely (A19-R03)", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockReset().mockResolvedValue({ id: "run-instant-1" });
    const notifyWorker = vi.fn();

    let releaseReconcileSelect!: (rows: unknown[]) => void;
    let reconcileStarted!: () => void;
    const reconcileStartedPromise = new Promise<void>((resolve) => {
      reconcileStarted = resolve;
    });

    const makeQuery = (resolvePromise: () => Promise<unknown[]>) => {
      const q: Record<string, unknown> = {
        where: () => q,
        orderBy: () => q,
        limit: () => q,
        then: (resolve: (rows: unknown[]) => unknown, reject?: (err: unknown) => unknown) =>
          resolvePromise().then(resolve, reject),
      };
      return q;
    };

    let reconcilePaused = false;
    const db = {
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockImplementation((table: unknown) => {
          if (table === agentTaskSessions) return makeQuery(() => Promise.resolve([session]));
          if (table === heartbeatRuns && !reconcilePaused) {
            reconcilePaused = true;
            return makeQuery(() => {
              reconcileStarted();
              return new Promise<unknown[]>((resolve) => {
                releaseReconcileSelect = resolve;
              });
            });
          }
          return makeQuery(() => Promise.resolve([]));
        }),
      })),
    };

    const services = buildHostServices(db as never, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      const sendPromise = services.agentSessions.sendMessage({
        sessionId: session.id,
        companyId: session.companyId,
        prompt: "instant failure",
      });

      // Wait until sendMessage has registered the subscription and is suspended
      // inside `await db.select().from(heartbeatRuns)...`.
      await reconcileStartedPromise;

      // Publish a terminal failure event BEFORE the DB reconciliation query resolves.
      // Previously this triggered cleanup() before `timeoutTimer` / `entry` were initialized (TDZ ReferenceError).
      publishLiveEvent({
        companyId: session.companyId,
        type: "heartbeat.run.status",
        payload: { runId: "run-instant-1", status: "failed", error: "instant crash" },
      });

      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledOnce(), { timeout: 2_000 });
      expect(notifyWorker.mock.calls[0][1]).toMatchObject({
        sessionId: session.id,
        runId: "run-instant-1",
        eventType: "error",
        message: "Run failed: instant crash",
      });

      // Now resolve the DB reconciliation query with the same terminal row:
      // must complete sendMessage cleanly and must NOT deliver a duplicate event or leak a timer.
      releaseReconcileSelect([{
        id: "run-instant-1",
        agentId: "agent-1",
        companyId: "company-1",
        status: "failed",
        error: "instant crash",
        contextSnapshot: {},
        resultJson: {},
      }]);

      await expect(sendPromise).resolves.toEqual({ runId: "run-instant-1" });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(notifyWorker).toHaveBeenCalledOnce();
    } finally {
      services.dispose();
    }
  });
});
