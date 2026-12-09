import { describe, it, expect } from "vitest";
import {
  bridgeWaitDeadline,
  describeBridgeTimeout,
  envMs,
} from "../src/lib/bridge-core.js";

describe("bridgeWaitDeadline", () => {
  it("waits only the pickup window until the panel acks", () => {
    expect(bridgeWaitDeadline(1000, 30000, 120000, null)).toBe(31000);
  });
  it("extends to the run window from the moment of pickup", () => {
    expect(bridgeWaitDeadline(1000, 30000, 120000, 5000)).toBe(125000);
  });
  it("an ack can never shorten the wait", () => {
    expect(bridgeWaitDeadline(1000, 30000, 1000, 2000)).toBe(31000);
  });
});

describe("describeBridgeTimeout", () => {
  const base = { command: "addMarker", nowMs: 100000, waitedMs: 30000 };
  it("reports a running command when acked", () => {
    const d = describeBridgeTimeout({ ...base, acked: true, ackAtMs: 40000, heartbeat: null });
    expect(d.stage).toBe("running");
    expect(d.error).toContain("60s");
  });
  it("reports a missing/old panel when there is no heartbeat", () => {
    const d = describeBridgeTimeout({ ...base, acked: false, ackAtMs: null, heartbeat: null });
    expect(d.stage).toBe("no-heartbeat");
  });
  it("reports AE busy when the heartbeat is stale", () => {
    const d = describeBridgeTimeout({ ...base, acked: false, ackAtMs: null, heartbeat: { t: 90000, autoRun: true } });
    expect(d.stage).toBe("ae-busy-or-panel-closed");
  });
  it("reports auto-run off", () => {
    const d = describeBridgeTimeout({ ...base, acked: false, ackAtMs: null, heartbeat: { t: 99000, autoRun: false } });
    expect(d.stage).toBe("auto-run-off");
  });
  it("reports a live panel that did not read the command", () => {
    const d = describeBridgeTimeout({ ...base, acked: false, ackAtMs: null, heartbeat: { t: 99000, autoRun: true } });
    expect(d.stage).toBe("not-picked-up");
  });
});

describe("envMs", () => {
  it("reads positive numbers and falls back otherwise", () => {
    expect(envMs({ X: "5000" }, "X", 1)).toBe(5000);
    expect(envMs({ X: "nope" }, "X", 1)).toBe(1);
    expect(envMs({}, "X", 7)).toBe(7);
  });
});

describe("describeBridgeTimeout with the HTML (CEP) panel", () => {
  const base = { command: "addMarker", commandId: "c1", nowMs: 100000, waitedMs: 30000, acked: false, ackAtMs: null };
  it("reports AE refusing the script because a dialog is open", () => {
    const d = describeBridgeTimeout({ ...base, heartbeat: { t: 99000, host: "cep", lastError: { commandId: "c1", message: "refused" } } });
    expect(d.stage).toBe("ae-refused-dialog-open");
  });
  it("reports a command handed to AE but not started", () => {
    const d = describeBridgeTimeout({ ...base, heartbeat: { t: 99000, host: "cep", inFlight: { commandId: "c1", since: 80000 } } });
    expect(d.stage).toBe("waiting-on-ae");
    expect(d.error).toContain("20s");
  });
  it("reports the HTML panel closed when its heartbeat is stale", () => {
    const d = describeBridgeTimeout({ ...base, heartbeat: { t: 50000, host: "cep" } });
    expect(d.stage).toBe("html-panel-closed");
  });
  it("ignores errors that belong to another command", () => {
    const d = describeBridgeTimeout({ ...base, heartbeat: { t: 99000, host: "cep", lastError: { commandId: "other" } } });
    expect(d.stage).toBe("not-picked-up");
  });
});
