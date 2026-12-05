import { defineConfig } from '@playwright/test'
import regressionConfig from './playwright.config.mjs'

// Each suite gets a fresh test server and an independent authentication rate-limit window.
export default defineConfig({
  ...regressionConfig,
  testDir: './e2e-visual',
  outputDir: './test-results/visual'
})
