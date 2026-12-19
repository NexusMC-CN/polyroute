import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const packageSource = (name: string) =>
  fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@nexusmc-cn/polyroute': packageSource('polyroute'),
      '@nexusmc-cn/polyroute-core': packageSource('core'),
      '@nexusmc-cn/polyroute-cli': packageSource('cli'),
      '@nexusmc-cn/polyroute-node': packageSource('node'),
      '@nexusmc-cn/polyroute-typescript': packageSource('typescript'),
      '@nexusmc-cn/polyroute-rescript': packageSource('rescript'),
      '@nexusmc-cn/polyroute-go': packageSource('go'),
      '@nexusmc-cn/polyroute-autoload': packageSource('autoload'),
      '@nexusmc-cn/polyroute-plugin': packageSource('plugin'),
      '@nexusmc-cn/polyroute-shared': packageSource('shared'),
    },
  },
})
