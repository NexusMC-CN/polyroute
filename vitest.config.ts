import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const packageSource = (name: string) =>
  fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@nexusmc/polyroute': packageSource('polyroute'),
      '@nexusmc/polyroute-core': packageSource('core'),
      '@nexusmc/polyroute-cli': packageSource('cli'),
      '@nexusmc/polyroute-node': packageSource('node'),
      '@nexusmc/polyroute-typescript': packageSource('typescript'),
      '@nexusmc/polyroute-rescript': packageSource('rescript'),
      '@nexusmc/polyroute-go': packageSource('go'),
      '@nexusmc/polyroute-autoload': packageSource('autoload'),
      '@nexusmc/polyroute-plugin': packageSource('plugin'),
      '@nexusmc/polyroute-shared': packageSource('shared'),
    },
  },
})
