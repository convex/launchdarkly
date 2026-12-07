import { defineComponent } from "convex/server";
import { v } from "convex/values";

export default defineComponent("launchdarkly", {
  env: {
    LAUNCHDARKLY_SDK_KEY: v.optional(v.string()),
  },
});
