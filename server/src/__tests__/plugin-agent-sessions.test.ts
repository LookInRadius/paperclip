import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishLiveEvent } from "../services/live-events.js";
import { heartbeatRuns, issues as issuesTable } from "@paperclipai/db";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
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

  function createReconcileDb(session: { id: string; companyId: string; agentId: string; taskKey: string },
    run: Record<string, unknown> | null, issue: Record<string, unknown> | null = null) {
    const rowsFor = (table: unknown) => table === heartbeatRuns ? (run ? [run] : [])
      : table === issuesTable ? (issue ? [issue] : []) : [session];
    return { select: () => ({ from: (table: unknown) => {
      const query: Record<string, unknown> = { where: () => query, for: () => query, limit: () => query, orderBy: () => query,
        then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rowsFor(table)).then(resolve) };
      return query;
    } }) } as never;
  }

  it("delivers a terminal run that finished before the subscription existed", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const db = createReconcileDb(session, { id: "run-1", agentId: "agent-1", companyId: "company-1", status: "succeeded",
      invocationSource: "automation", triggerDetail: "system", error: null, errorCode: null, startedAt: null, finishedAt: null,
      contextSnapshot: {}, resultJson: { summary: "Fast canonical answer" } });
    const services = buildHostServices(db, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q" });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalled());
      expect(notifyWorker.mock.calls.at(-1)![1]).toMatchObject({ eventType: "done", runId: "run-1", sessionId: session.id });
    } finally { services.dispose(); }
  });

  it("delivers a failed run that finished before the subscription existed as an error with the diagnostic", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const db = createReconcileDb(session, { id: "run-1", agentId: "agent-1", companyId: "company-1", status: "failed",
      invocationSource: "automation", triggerDetail: "system", error: "boom", errorCode: "x", startedAt: null, finishedAt: null,
      contextSnapshot: {}, resultJson: null });
    const services = buildHostServices(db, "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q" });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalled());
      expect(notifyWorker.mock.calls.at(-1)![1]).toMatchObject({ eventType: "error", message: "Run failed: boom" });
    } finally { services.dispose(); }
  });

  it("does not forward system lifecycle events as answer chunks", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockResolvedValue({ id: "run-1" });
    const notifyWorker = vi.fn();
    const services = buildHostServices(createSessionLookupDb(session), "plugin-record-id", "paperclip.gateway", createEventBusStub(), notifyWorker);
    try {
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q" });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: { runId: "run-1", seq: 1, stream: "system", message: "lifecycle noise" } });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: { runId: "run-1", seq: 2, eventType: "run.presentation.resolved", message: "presentation" } });
      publishLiveEvent({ companyId: session.companyId, type: "heartbeat.run.event", payload: { runId: "run-1", seq: 3, stream: "stdout", message: "real" } });
      await vi.waitFor(() => expect(notifyWorker).toHaveBeenCalledOnce());
      await setImmediate();
      expect(notifyWorker).toHaveBeenCalledOnce();
      expect(notifyWorker.mock.calls[0][1]).toMatchObject({ eventType: "chunk", message: "real" });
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

  it("binds the run to the requested issue and rejects issues outside the company", async () => {
    const session = { id: "session-1", companyId: "company-1", agentId: "agent-1", taskKey: "plugin:paperclip.gateway:session:session-1" };
    mockWakeup.mockReset().mockResolvedValue({ id: "run-1" });
    const issue = { id: "issue-1", companyId: "company-1", title: "t", status: "todo" };
    const services = buildHostServices(createReconcileDb(session, null, issue), "plugin-record-id", "paperclip.gateway", createEventBusStub(), vi.fn());
    const other = services;
    try {
      mockGetIssueById.mockResolvedValue(issue);
      await services.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q", issueId: "issue-1" });
      expect(mockWakeup).toHaveBeenCalledWith("agent-1", expect.objectContaining({
        payload: { prompt: "q", issueId: "issue-1" },
        contextSnapshot: expect.objectContaining({ issueId: "issue-1", taskId: "issue-1" }),
      }));
      mockWakeup.mockClear();
      mockGetIssueById.mockResolvedValue({ ...issue, companyId: "company-2" });
      await expect(other.agentSessions.sendMessage({ sessionId: session.id, companyId: session.companyId, prompt: "q", issueId: "issue-1" })).rejects.toThrow();
      expect(mockWakeup).not.toHaveBeenCalled();
    } finally { services.dispose(); }
  });
});
