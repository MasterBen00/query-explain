import { defineConfig } from 'vitest/config'

// Unit tests cover the pure parsers and warning rules in shared/ (no Workers runtime needed).
export default defineConfig({
  test: { include: ['test/**/*.test.ts'], environment: 'node' },
})
