import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import schema from "./schema.js";
import { modules } from "./setup.test.js";
import {
  EVENT_BATCH_SIZE,
  EVENT_CAPACITY,
  EVENT_PROCESSING_INTERVAL_SECONDS,
  storeEventsHandler as storeEvents,
} from "./events.js";
import { sendEvents } from "../sdk/EventProcessor.js";
import { internal } from "./_generated/api.js";

vi.mock("../sdk/EventProcessor.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../sdk/EventProcessor.js")>();
  return {
    ...original,
    sendEvents: vi.fn(),
  };
});

describe("events", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("should store an event", async () => {
    const t = convexTest(schema, modules);

    await t.run(async (ctx) => {
      const payload = JSON.stringify({ event: "test-event" });
      await storeEvents(ctx, { sdkKey: "test-sdk-key", payloads: [payload] });
      const storedEvent = await ctx.db.query("events").first();
      expect(storedEvent?.payload).toEqual(payload);
    });
  });

  test("should store multiple events", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      const payloads = [
        JSON.stringify({ event: "test-event-1" }),
        JSON.stringify({ event: "test-event-2" }),
      ];
      await storeEvents(ctx, { sdkKey: "test-sdk-key", payloads });
      const storedEvents = await ctx.db.query("events").collect();
      expect(storedEvents.length).toEqual(2);
      expect(storedEvents[0].payload).toEqual(payloads[0]);
      expect(storedEvents[1].payload).toEqual(payloads[1]);
    });
  });

  test("should store multiple events across multiple calls", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      const payloads = [JSON.stringify({ event: "test-event-1" })];
      await storeEvents(ctx, { sdkKey: "test-sdk-key", payloads });

      const payloads2 = [JSON.stringify({ event: "test-event-2" })];
      await storeEvents(ctx, { sdkKey: "test-sdk-key", payloads: payloads2 });

      const storedEvents = await ctx.db.query("events").collect();
      expect(storedEvents.length).toEqual(2);
      expect(storedEvents[0].payload).toEqual(payloads[0]);
      expect(storedEvents[1].payload).toEqual(payloads2[0]);
    });
  });

  test("should partially drop events if the event store is full", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      const loadsOfPayloads = Array.from(
        { length: EVENT_CAPACITY + 1 },
        (_, i) => JSON.stringify({ event: `test-event-${i}` }),
      );

      await storeEvents(ctx, {
        sdkKey: "test-sdk-key",
        payloads: loadsOfPayloads,
      });

      const storedEvents = await ctx.db.query("events").collect();
      expect(storedEvents.length).toEqual(EVENT_CAPACITY);
    });
  });

  test("should drop events if the event store is full", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      const loadsOfPayloads = Array.from({ length: EVENT_CAPACITY }, (_, i) =>
        JSON.stringify({ event: `test-event-${i}` }),
      );

      await storeEvents(ctx, {
        sdkKey: "test-sdk-key",
        payloads: loadsOfPayloads,
      });

      const storedEvents = await ctx.db.query("events").collect();
      expect(storedEvents.length).toEqual(EVENT_CAPACITY);

      const newPayloads = [JSON.stringify({ event: "new-event" })];

      await storeEvents(ctx, {
        sdkKey: "test-sdk-key",
        payloads: newPayloads,
      });

      const updatedStoredEvents = await ctx.db.query("events").collect();

      expect(updatedStoredEvents.length).toEqual(EVENT_CAPACITY);
      expect(
        updatedStoredEvents.find((event) => event.payload === newPayloads[0]),
      ).toBeUndefined();
    });
  });

  test("should schedule processing of events", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      expect(await ctx.db.query("eventSchedule").first()).toBeNull();
      const payload = JSON.stringify({ event: "test-event" });
      await storeEvents(ctx, { sdkKey: "test-sdk-key", payloads: [payload] });
      const scheduledJob = await ctx.db.query("eventSchedule").first();
      expect(scheduledJob).not.toBeNull();
      const scheduledSystemJob = await ctx.db.system.get("_scheduled_functions", scheduledJob!.jobId);
      expect(scheduledSystemJob).not.toBeNull();
      expect(scheduledSystemJob!.name).toBe("events:processEvents");
      expect(scheduledSystemJob!.args).toStrictEqual([
        { sdkKey: "test-sdk-key" },
      ]);
      expect(scheduledSystemJob!.scheduledTime).toBe(
        Date.now() + EVENT_PROCESSING_INTERVAL_SECONDS * 1000,
      );
    });
  });

  test("should not reschedule if there is already a scheduled job", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      const payload = JSON.stringify({ event: "test-event" });
      await storeEvents(ctx, { sdkKey: "test-sdk-key", payloads: [payload] });
      const scheduledJob = await ctx.db.query("eventSchedule").first();

      expect(scheduledJob).not.toBeNull();
      await storeEvents(ctx, { sdkKey: "test-sdk-key", payloads: [] });

      const updatedScheduledJob = await ctx.db.query("eventSchedule").first();
      expect(updatedScheduledJob).toEqual(scheduledJob);
    });
  });

  test("should reschedule if the arguments change", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      const payload = JSON.stringify({ event: "test-event" });
      await storeEvents(ctx, { sdkKey: "test-sdk-key", payloads: [payload] });
      const scheduledJob = await ctx.db.query("eventSchedule").first();

      expect(scheduledJob).not.toBeNull();
      await storeEvents(ctx, { sdkKey: "test-sdk-key-2", payloads: [] });

      const updatedScheduledJob = await ctx.db.query("eventSchedule").first();
      expect(updatedScheduledJob).not.toBeNull();
      expect(updatedScheduledJob).not.toEqual(scheduledJob);
      const oldScheduledSystemJob = await ctx.db.system.get(
        "_scheduled_functions", scheduledJob!.jobId,
      );
      expect(oldScheduledSystemJob).not.toBeNull();
      expect(oldScheduledSystemJob!.state.kind).toBe("canceled");

      const newScheduledSystemJob = await ctx.db.system.get(
        "_scheduled_functions", updatedScheduledJob!.jobId,
      );
      expect(newScheduledSystemJob).not.toBeNull();
      expect(newScheduledSystemJob!.args).toStrictEqual([
        { sdkKey: "test-sdk-key-2" },
      ]);
      expect(newScheduledSystemJob!.scheduledTime).toBe(
        Date.now() + EVENT_PROCESSING_INTERVAL_SECONDS * 1000,
      );
    });
  });

  test("should process a small number of events in one go", async () => {
    const payloads = [
      JSON.stringify({ event: "test-event-1" }),
      JSON.stringify({ event: "test-event-2" }),
    ];
    const t = convexTest(schema, modules);
    let events: any;
    await t.run(async (ctx) => {
      await storeEvents(ctx, { sdkKey: "test-sdk-key", payloads });
      events = await ctx.db.query("events").collect();
      expect(events.length).toEqual(2);

      expect(sendEvents).toHaveBeenCalledTimes(0);
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(sendEvents).toHaveBeenCalledOnce();
    expect(sendEvents).toBeCalledWith(events, "test-sdk-key", {});

    const processedAt = Date.now();
    await t.run(async (ctx) => {
      const newEvents = await ctx.db.query("events").collect();
      expect(newEvents.length).toEqual(0);

      const scheduledJob = await ctx.db.query("eventSchedule").first();
      expect(scheduledJob).not.toBeNull();
      const scheduledSystemJob = await ctx.db.system.get("_scheduled_functions", scheduledJob!.jobId);
      expect(scheduledSystemJob).not.toBeNull();
      expect(scheduledSystemJob!.state.kind).toBe("success");
      expect(scheduledSystemJob?.scheduledTime).toBe(processedAt);
    });
  });

  test("should process a large number of events in multiple calls", async () => {
    const t = convexTest(schema, modules);
    let events: any;
    await t.run(async (ctx) => {
      const payloads = Array.from({ length: EVENT_CAPACITY }, (_, i) =>
        JSON.stringify({ event: `test-event-${i}` }),
      );
      await storeEvents(ctx, { sdkKey: "test-sdk-key", payloads });
      events = await ctx.db.query("events").collect();
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(sendEvents).toHaveBeenCalledTimes(EVENT_CAPACITY / EVENT_BATCH_SIZE);
    for (let i = 0; i < EVENT_CAPACITY / EVENT_BATCH_SIZE; i++) {
      expect(sendEvents).toHaveBeenNthCalledWith(
        i + 1,
        events!.slice(i * EVENT_BATCH_SIZE, (i + 1) * EVENT_BATCH_SIZE),
        "test-sdk-key",
        {},
      );
    }

    const processedAt = Date.now();
    await t.run(async (ctx) => {
      const newEvents = await ctx.db.query("events").collect();
      expect(newEvents.length).toEqual(0);

      const scheduledJob = await ctx.db.query("eventSchedule").first();
      expect(scheduledJob).not.toBeNull();
      const scheduledSystemJob = await ctx.db.system.get("_scheduled_functions", scheduledJob!.jobId);
      expect(scheduledSystemJob).not.toBeNull();
      expect(scheduledSystemJob!.state.kind).toBe("success");
      expect(scheduledSystemJob?.scheduledTime).toBe(processedAt);
    });
  });

  test("does not send events if there are none to send", async () => {
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await storeEvents(ctx, {
        sdkKey: "test-sdk-key",
        payloads: [],
      });

      const scheduledJob = await ctx.db.query("eventSchedule").first();
      expect(scheduledJob).not.toBeNull();
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(sendEvents).toHaveBeenCalledTimes(0);

    await t.run(async (ctx) => {
      const scheduledJob = await ctx.db.query("eventSchedule").first();
      const scheduledSystemJob = await ctx.db.system.get("_scheduled_functions", scheduledJob!.jobId);
      expect(scheduledSystemJob).not.toBeNull();
      expect(scheduledSystemJob!.state.kind).toBe("success");
    });
  });

  test("should not delete events if there was an error sending them", async () => {
    const t = convexTest(schema, modules);
    vi.mocked(sendEvents).mockImplementationOnce(() => {
      throw new Error("Test error");
    });

    await t.run(async (ctx) => {
      const payloads = [
        JSON.stringify({ event: "test-event-1" }),
        JSON.stringify({ event: "test-event-2" }),
      ];
      await storeEvents(ctx, { sdkKey: "test-sdk-key", payloads });
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    await t.run(async (ctx) => {
      const storedEvents = await ctx.db.query("events").collect();
      expect(storedEvents.length).toEqual(2);

      const scheduledJob = await ctx.db.query("eventSchedule").first();
      const scheduledSystemJob = await ctx.db.system.get("_scheduled_functions", scheduledJob!.jobId);
      expect(scheduledSystemJob).not.toBeNull();
      expect(scheduledSystemJob!.state.kind).toBe("failed");

      // Sending a new event should attempt to reprocess by scheduling a new job.
      await storeEvents(ctx, {
        sdkKey: "test-sdk-key",
        payloads: [JSON.stringify({ event: "test-event-3" })],
      });

      const updatedStoredEvents = await ctx.db.query("events").collect();
      expect(updatedStoredEvents.length).toEqual(3);

      const updatedScheduledJob = await ctx.db.query("eventSchedule").first();
      expect(updatedScheduledJob).not.toBeNull();
      const updatedScheduledSystemJob = await ctx.db.system.get(
        "_scheduled_functions", updatedScheduledJob!.jobId,
      );
      expect(updatedScheduledSystemJob).not.toBeNull();
      expect(updatedScheduledSystemJob!.state.kind).toBe("pending");
    });
  });
});

describe("LAUNCHDARKLY_SDK_KEY component env", () => {
  const payloads = [JSON.stringify({ event: "test-event" })];
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    vi.stubEnv("LAUNCHDARKLY_SDK_KEY", "");
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function storeAndProcess(sdkKey: string | undefined) {
    const t = convexTest(schema, modules);
    await t.run((ctx) =>
      storeEvents(ctx, { ...(sdkKey ? { sdkKey } : {}), payloads }),
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    return t;
  }

  const deprecationWarning = expect.stringContaining(
    "Set LAUNCHDARKLY_SDK_KEY as component env",
  );

  test("sends events with the component env when the client sends no key", async () => {
    vi.stubEnv("LAUNCHDARKLY_SDK_KEY", "env-key");
    await storeAndProcess(undefined);
    expect(sendEvents).toBeCalledWith(expect.anything(), "env-key", {});
    expect(warn).not.toHaveBeenCalled();
  });

  test("prefers the component env over the forwarded key", async () => {
    vi.stubEnv("LAUNCHDARKLY_SDK_KEY", "env-key");
    await storeAndProcess("client-key");
    expect(sendEvents).toBeCalledWith(expect.anything(), "env-key", {});
    expect(warn).not.toHaveBeenCalled();
  });

  test("falls back to the forwarded key with a warning", async () => {
    await storeAndProcess("client-key");
    expect(sendEvents).toBeCalledWith(expect.anything(), "client-key", {});
    expect(warn).toHaveBeenCalledWith(deprecationWarning);
  });

  test("keeps events when no key is set anywhere", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await storeAndProcess(undefined);
    expect(sendEvents).not.toHaveBeenCalled();
    await t.run(async (ctx) => {
      expect(await ctx.db.query("events").collect()).toHaveLength(1);
    });
  });

  test("old scheduled jobs that carry a key still run", async () => {
    // Jobs scheduled by older versions always include `sdkKey`.
    vi.stubEnv("LAUNCHDARKLY_SDK_KEY", "env-key");
    const t = convexTest(schema, modules);
    await t.run(async (ctx) => {
      await ctx.db.insert("events", { payload: payloads[0] });
    });
    await t.action(internal.events.processEvents, { sdkKey: "old-key" });
    expect(sendEvents).toBeCalledWith(expect.anything(), "env-key", {});
  });
});
