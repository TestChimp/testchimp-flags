import { defineConfig } from 'tsup';

// Two entry points, each built as CJS and ESM with type declarations.
// web/index and server/index are separate bundles: the web bundle must never import node:* modules.
export default defineConfig({
  entry: {
    'web/index': 'src/web/index.ts',
    'server/index': 'src/server/index.ts',
  },
  format: ['cjs', 'esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  target: 'es2020',
  // Each entry is one self-contained file, so the web bundle can never load server code through a shared chunk.
  splitting: false,
});
