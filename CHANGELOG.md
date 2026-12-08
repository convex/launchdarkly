# Changelog

## 0.4.2

### Patch Changes

- Add an optional `LAUNCHDARKLY_SDK_KEY` component env var. When set, the
  component sends events with it in place of the key forwarded by the client.
  Requires `convex` 1.43.0 or newer.
  ([#59](https://github.com/convex/launchdarkly/issues/59))

  To migrate, bind the env var in `convex/convex.config.ts`. The `LaunchDarkly`
  client still needs the key too, so keep the deployment env var:

  ```ts
  const app = defineApp({
    env: {
      LAUNCHDARKLY_SDK_KEY: v.string(),
    },
  });
  app.use(launchdarkly, {
    env: {
      LAUNCHDARKLY_SDK_KEY: app.env.LAUNCHDARKLY_SDK_KEY,
    },
  });
  ```

  Existing setups keep working: without the env var, the component falls back to
  the key passed by the client and logs a deprecation warning.

## 0.4.1

### Patch Changes

- Return the typed component API from the test registration helper.
  ([#51](https://github.com/convex/launchdarkly/issues/51))

## 0.4.0

- Adds /test and /\_generated/component.js entrypoints
- Drops commonjs support
- Improves source mapping for generated files
- Changes to a statically generated component API
