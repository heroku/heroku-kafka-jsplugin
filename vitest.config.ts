import {configDefaults, coverageConfigDefaults, defineConfig} from 'vitest/config'

// Matches the shared defaults of defineHerokuVitestConfig from
// @heroku-cli/test-utils/vitest-config (test-utils 2.1+). Switch to the factory
// when this repo adopts test-utils 2.
export default defineConfig({
  test: {
    coverage: {
      exclude: [...coverageConfigDefaults.exclude, '**/*.d.ts', '**/*.test.ts', '**/*.spec.ts'],
      include: ['src/**/*.ts'],
      provider: 'v8',
      reporter: ['text-summary', 'html', 'lcov'],
    },
    disableConsoleIntercept: true,
    exclude: [...configDefaults.exclude, '**/dist/**', 'workflows-repo/**', 'test/commands-old/**'],
    include: ['test/**/*.test.ts'],
    setupFiles: ['./test/init.ts', './test/helpers/hooks.ts'],
  },
})
