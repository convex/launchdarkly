import { type Infer, v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  type MutationCtx,
  env,
} from "./_generated/server.js";
import { internal } from "./_generated/api.js";
import {
  type EventProcessorOptions,
  sendEvents,
  validateEventProcessorOptions,
} from "../sdk/EventProcessor.js";
import { isEqual, pick } from "lodash-es";

export const EVENT_CAPACITY = 1000;
export const EVENT_BATCH_SIZE = 100;
export const EVENT_PROCESSING_INTERVAL_SECONDS = 5;

const eventsOptions = v.optional(
  v.object({
    allAttributesPrivate: v.optional(v.boolean()),
    privateAttributes: v.optional(v.array(v.string())),
    eventsUri: v.optional(v.string()),
    eventCapacity: v.optional(v.number()),
    eventBatchSize: v.optional(v.number()),
    eventProcessingIntervalSeconds: v.optional(v.number()),
  }),
);

const storeEventsArgs = v.object({
  // Deprecated: use LAUNCHDARKLY_SDK_KEY env var.
  sdkKey: v.optional(v.string()),
  payloads: v.array(v.string()),
  options: eventsOptions,
});
export const storeEvents = mutation({
  args: storeEventsArgs,
  returns: v.null(),
  handler: storeEventsHandler,
});

export async function storeEventsHandler(
  ctx: MutationCtx,
  { sdkKey, payloads, options }: Infer<typeof storeEventsArgs>,
): Promise<void> {
  validateEventProcessorOptions(options);
  await handleScheduleProcessing(ctx, {
    sdkKey,
    options,
  });

  const eventCapacity = options?.eventCapacity ?? EVENT_CAPACITY;

  const numEvents = (await ctx.db.query("events").take(eventCapacity + 1))
    .length;

  if (numEvents >= eventCapacity) {
    console.warn("Event store is full, dropping events.");
    return;
  }

  const payloadsToStore = payloads.slice(0, eventCapacity - numEvents);
  if (payloadsToStore.length !== payloads.length) {
    console.warn(
      `${payloads.length - payloadsToStore.length} events were dropped due to capacity limits.`,
    );
  }

  await Promise.all(
    payloadsToStore.map(async (payload) => {
      await ctx.db.insert("events", { payload });
    }),
  );
}

const handleScheduleProcessing = async (
  ctx: MutationCtx,
  {
    sdkKey,
    options,
    runImmediately = false,
  }: {
    sdkKey?: string;
    runImmediately?: boolean;
    options?: EventProcessorOptions;
  },
) => {
  validateEventProcessorOptions(options);
  const existingScheduledJob = await ctx.db.query("eventSchedule").first();
  if (existingScheduledJob !== null) {
    const existingSystemJob = await ctx.db.system.get(
      "_scheduled_functions", existingScheduledJob.jobId,
    );

    const didScheduledJobsArgsChange = existingSystemJob
      ? !isEqual(existingSystemJob.args[0].sdkKey, sdkKey) ||
        !isEqual(existingSystemJob.args[0].options, options)
      : false;

    const jobIsStuck = existingSystemJob
      ? ["canceled", "failed", "success"].some(
          (k) => k === existingSystemJob.state.kind,
        )
      : false;

    // If we are not rescheduling a job, and the job exists and has the same args as the scheduled jobs, we can return early
    // because the correct job is already scheduled.
    if (
      !runImmediately &&
      existingSystemJob &&
      !jobIsStuck &&
      !didScheduledJobsArgsChange
    ) {
      return;
    }

    if (didScheduledJobsArgsChange) {
      console.info("Rescheduling event processing job due to changed args.");
    }

    // We want to scheduled a new job immediately, so delete the old one.
    await ctx.db.delete("eventSchedule", existingScheduledJob._id);
    if (existingSystemJob?.state.kind !== "inProgress") {
      await ctx.scheduler.cancel(existingScheduledJob.jobId);
    }
  }

  const runAfterSeconds = runImmediately
    ? 0
    : EVENT_PROCESSING_INTERVAL_SECONDS;
  const jobId = await ctx.scheduler.runAfter(
    runAfterSeconds * 1000,
    internal.events.processEvents,
    { ...(sdkKey ? { sdkKey } : {}), options },
  );

  await ctx.db.insert("eventSchedule", { jobId });
};

export const processEvents = internalAction({
  args: {
    // Deprecated: use LAUNCHDARKLY_SDK_KEY env var.
    sdkKey: v.optional(v.string()),
    options: eventsOptions,
  },
  handler: async (ctx, { sdkKey, options }) => {
    validateEventProcessorOptions(options);
    const eventBatchSize = options?.eventBatchSize ?? EVENT_BATCH_SIZE;
    const events = await ctx.runQuery(internal.events.getOldestEvents, {
      count: eventBatchSize,
    });

    if (events.length === 0) {
      return;
    }

    await sendEvents(
      events,
      resolveSdkKey(sdkKey),
      pick(options, ["allAttributesPrivate", "privateAttributes", "eventsUri"]),
    );

    // If we fail to send events, we won't end up deleting them.
    // Next time an event is stored, we will try to send them again.
    await ctx.runMutation(internal.events.deleteEvents, {
      ids: events.map((event) => event._id),
    });

    await ctx.runMutation(internal.events.rescheduleProcessing, {
      ...(sdkKey ? { sdkKey } : {}),
      options,
    });
  },
});

export const rescheduleProcessing = internalMutation({
  args: {
    // Deprecated: use LAUNCHDARKLY_SDK_KEY env var.
    sdkKey: v.optional(v.string()),
    options: eventsOptions,
  },
  handler: async (ctx, args) => {
    const areThereMoreEvents =
      (await ctx.db.query("events").take(1)).length > 0;

    // We do not need to reschedule if there are no more events.
    if (!areThereMoreEvents) {
      return;
    }
    return handleScheduleProcessing(ctx, { ...args, runImmediately: true });
  },
});

const ENV_HINT =
  "app.use(launchdarkly, { env: { LAUNCHDARKLY_SDK_KEY: app.env.LAUNCHDARKLY_SDK_KEY } }) in convex/convex.config.ts";

// Prefer the component's LAUNCHDARKLY_SDK_KEY env var. Fall back to the
// deprecated key forwarded by the client.
function resolveSdkKey(forwarded: string | undefined): string {
  if (env.LAUNCHDARKLY_SDK_KEY) {
    return env.LAUNCHDARKLY_SDK_KEY;
  }
  if (forwarded) {
    console.warn(
      `[launchdarkly] Using the SDK key passed by the LaunchDarkly client, which is deprecated. Set LAUNCHDARKLY_SDK_KEY as component env instead: ${ENV_HINT}`,
    );
    return forwarded;
  }
  throw new Error(
    `LAUNCHDARKLY_SDK_KEY is not set. Pass it as component env: ${ENV_HINT}`,
  );
}

export const getOldestEvents = internalQuery({
  args: { count: v.number() },
  returns: v.array(
    v.object({
      payload: v.string(),
      _id: v.id("events"),
      _creationTime: v.number(),
    }),
  ),
  handler: async (ctx, { count }) => {
    return ctx.db.query("events").order("asc").take(count);
  },
});

export const deleteEvents = internalMutation({
  args: { ids: v.array(v.id("events")) },
  handler: async (ctx, { ids }) => {
    await Promise.all(
      ids.map(async (id) => {
        await ctx.db.delete("events", id);
      }),
    );
  },
});
