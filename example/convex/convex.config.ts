import { defineApp } from "convex/server";
import { v } from "convex/values";
import launchdarkly from "@convex-dev/launchdarkly/convex.config";

const app = defineApp({
  env: {
    LAUNCHDARKLY_SDK_KEY: v.optional(v.string()),
  },
});

app.use(launchdarkly, {
  env: {
    LAUNCHDARKLY_SDK_KEY: app.env.LAUNCHDARKLY_SDK_KEY,
  },
});

export default app;
