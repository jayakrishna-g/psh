import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import { TanStackRouterVite } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { onRendererWarning } from './renderer-imports';
import { REACT_COMPILER_OPTIONS } from './react-compiler';

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
      },
    },
    build: {
      outDir: 'out/main',
      rollupOptions: {
        // ws handles missing native accelerators itself; bundling it turns optional imports into throws.
        external: ['ws'],
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          desktopMcpProcess: resolve(__dirname, 'src/main/services/desktop-mcp/process/index.ts'),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
        '@preload': resolve(__dirname, 'src/preload'),
      },
    },
    build: {
      outDir: 'out/preload',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          webclient: resolve(__dirname, 'src/preload/webclient.ts'),
        },
        output: {
          // Sandboxed preload requires CommonJS — ESM imports fail in the
          // restricted preload context when `sandbox: true` is set.
          format: 'cjs',
          entryFileNames: '[name].js',
        },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    // Spreadsheet workbook output has internal lazy modules. ES worker output
    // keeps those chunks inside the worker graph instead of the renderer.
    worker: {
      format: 'es',
    },
    server: {
      fs: {
        // Allow Vite dev server to serve files from the monorepo root
        // (needed for sibling packages like runtime-bindings/dist/)
        allow: [resolve(__dirname, '../..')],
      },
    },
    build: {
      outDir: resolve(__dirname, 'out/renderer'),
      // electron-vite leaves the renderer unminified. Minifying it shrinks what
      // every window parses before its first frame. Main and preload stay
      // readable. No renderer logic depends on function or class names.
      minify: 'esbuild',
      // No `manualChunks`: Rollup moves every static dependency of a manual
      // chunk's modules into that chunk (React, KaTeX and Shiki ended up in
      // "streamdown", which the entry then loaded at startup), and a single
      // "mermaid" chunk merged Mermaid's lazily loaded diagram types into one
      // file. Rollup's own splitting keeps both lazy.
      rollupOptions: {
        onwarn: onRendererWarning,
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
        },
      },
    },
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src/renderer/src'),
        '@shared': resolve(__dirname, 'src/shared'),
        '@preload': resolve(__dirname, 'src/preload'),
      },
    },
    plugins: [
      // Tailwind 4 reads its configuration from globals.css and theme.css.
      tailwindcss(),
      TanStackRouterVite({
        target: 'react',
        autoCodeSplitting: true,
        routesDirectory: resolve(__dirname, 'src/renderer/src/routes'),
        generatedRouteTree: resolve(__dirname, 'src/renderer/src/routeTree.gen.ts'),
        routeFileIgnorePattern: '(^|/)pages/',
        semicolons: true,
      }),
      // As T3 Code: the React Compiler memoizes components and hooks, so
      // hand-written useMemo/useCallback are no longer what keeps renders cheap.
      react({ babel: { plugins: [['babel-plugin-react-compiler', REACT_COMPILER_OPTIONS]] } }),
    ],
  },
});
