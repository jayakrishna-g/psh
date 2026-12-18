/**
 * React Compiler setup for the renderer, shared by the Vite build and the
 * coverage test (tests/react-compiler-coverage.test.mts), as T3 Code runs it.
 *
 * The compiler memoizes every component and hook it can prove follows the
 * rules of React; anything it can't prove (a ref read during render, a
 * setState in render) it leaves as written, with no build error, and a
 * function marked 'use no memo' it leaves on purpose. The coverage test lists
 * those skips by function, so none comes back once fixed.
 */
import {
  parseAsync,
  traverse,
  transformAsync,
  type NodePath,
  type TransformOptions,
  type types,
} from '@babel/core';

/** React 19: the compiler's cache is React's own (`react/compiler-runtime`). */
export const REACT_COMPILER_OPTIONS = { target: '19' } as const;

export type CompilerSkip = { name: string; line: number | null; reason: string };

type CompilerEvent = {
  kind: string;
  fnLoc?: { start?: { line?: number; column?: number } } | null;
  detail?: { reason?: string; options?: { reason?: string } } | null;
  data?: unknown;
};

const PARSER: TransformOptions = { sourceType: 'module', parserOpts: { plugins: ['typescript', 'jsx'] } };

/** The name a function is known by: its own, or the binding, property or `memo()` call holding it. */
function functionName(path: NodePath<types.Function>): string {
  const { node } = path;
  if ('id' in node && node.id) return node.id.name;
  let holder: NodePath = path.parentPath!;
  while (holder.isCallExpression() || holder.isTSAsExpression()) holder = holder.parentPath!;
  if (holder.isVariableDeclarator() && holder.node.id.type === 'Identifier') return holder.node.id.name;
  if ((holder.isObjectProperty() || holder.isClassProperty()) && holder.node.key.type === 'Identifier') return holder.node.key.name;
  if (holder.isExportDefaultDeclaration()) return 'default';
  return '<anonymous>';
}

/**
 * Every function's name, keyed by where it starts (`line:column`, as the
 * compiler reports errors) and where its body starts (as it reports opt-outs).
 */
async function functionNames(code: string, filename: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const ast = await parseAsync(code, { filename, babelrc: false, configFile: false, ...PARSER });
  if (!ast) return names;
  traverse(ast, {
    Function(path) {
      const name = functionName(path);
      for (const start of [path.node.loc?.start, path.node.body.loc?.start]) {
        if (start) names.set(`${start.line}:${start.column}`, name);
      }
    },
  });
  return names;
}

/**
 * Compiles one source file and lists the functions the compiler skipped,
 * one entry per function (the compiler reports each of its errors), with the
 * first reason. A function opted out with 'use no memo' counts as skipped.
 */
export async function reactCompilerSkips(code: string, filename: string): Promise<CompilerSkip[]> {
  const found = new Map<string, Omit<CompilerSkip, 'name'>>();
  const logger = {
    logEvent(_file: string | null, event: CompilerEvent) {
      if (event.kind !== 'CompileError' && event.kind !== 'PipelineError' && event.kind !== 'CompileSkip') return;
      const start = event.fnLoc?.start;
      const key = start ? `${start.line}:${start.column}` : `${event.kind}:${found.size}`;
      if (found.has(key)) return;
      const reason = event.kind === 'CompileSkip'
        ? "opted out with a 'use no memo' directive"
        : event.detail?.reason ?? event.detail?.options?.reason ?? String(event.data ?? event.kind);
      found.set(key, { line: start?.line ?? null, reason: reason.split('\n')[0] });
    },
  };
  await transformAsync(code, {
    filename,
    babelrc: false,
    configFile: false,
    ...PARSER,
    plugins: [['babel-plugin-react-compiler', { ...REACT_COMPILER_OPTIONS, logger, panicThreshold: 'none' }]],
    code: false,
  });
  if (found.size === 0) return [];
  const names = await functionNames(code, filename);
  return [...found].map(([key, skip]) => ({ name: names.get(key) ?? '<anonymous>', ...skip }));
}
