import { basename } from 'node:path';
import ts from 'typescript';
import { defineRule, recommended } from '@pulsec/lint';

const COPIED_RUNTIME_FILES = new Set([
  'probe-runtime.mts',
  'trace-buffer.mts',
  'standard-setup.mts',
  'standard-runner.mts',
]);

// Disallow explicit `any` type annotations across ts/ so strict mode stays effective.
const noExplicitAny = defineRule({
  name: 'no-explicit-any',
  typed: false,
  create(ctx) {
    return {
      AnyKeyword(node) {
        ctx.report({
          node,
          message: 'Avoid explicit `any`; use a concrete interface, union, or `unknown` with narrowing.',
        });
      },
    };
  },
});

// Prevent temporary `(fn as any)(...)` workarounds at module boundaries.
const noFunctionAsAny = defineRule({
  name: 'no-function-as-any',
  typed: false,
  create(ctx) {
    return {
      CallExpression(node) {
        let callee: ts.Expression = node.expression;
        while (ts.isParenthesizedExpression(callee)) {
          callee = callee.expression;
        }
        if (ts.isAsExpression(callee) && callee.type.kind === ts.SyntaxKind.AnyKeyword) {
          ctx.report({
            node: callee,
            message: 'Avoid calling functions via `as any`; type the callee signature instead.',
          });
        }
      },
    };
  },
});

// Vitest 4.0 typings omit `TestRunner` on the `vitest` namespace; access it dynamically.
const noDirectVitestTestRunner = defineRule({
  name: 'no-direct-vitest-test-runner',
  typed: false,
  create(ctx) {
    return {
      PropertyAccessExpression(node) {
        if (ts.isIdentifier(node.expression) && node.expression.text === 'vitestApi' && node.name.text === 'TestRunner') {
          ctx.report({
            node,
            message: 'Access `TestRunner` via `(vitestApi as Record<string, any>).TestRunner` for Vitest 4.0 compatibility.',
          });
        }
      },
    };
  },
});

// Files copied into target user workspaces must not add relative runtime imports.
const noCopiedRuntimeImports = defineRule({
  name: 'no-copied-runtime-imports',
  typed: false,
  create(ctx) {
    const file = basename(ctx.fileName);
    if (!COPIED_RUNTIME_FILES.has(file)) return {};
    return {
      ImportDeclaration(node) {
        if (node.importClause?.isTypeOnly) return;
        const spec = ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : '';
        if (spec.startsWith('./') || spec.startsWith('../')) {
          ctx.report({
            node,
            message: `Copied runtime file ${file} must not add relative runtime import "${spec}"; use \`import type\` or keep it self-contained.`,
          });
        }
      },
    };
  },
});

// Avoid empty-branch regexes in ts/src/ (keeps StrykerJS Regex mutator parity tests clean).
const noEmptyRegexBranch = defineRule({
  name: 'no-empty-regex-branch',
  typed: false,
  create(ctx) {
    if (!ctx.fileName.replaceAll('\\', '/').includes('/ts/src/')) return {};
    return {
      RegularExpressionLiteral(node) {
        const text = node.getText();
        if (/\(\?:[^)]*\|\)|\(\|/.test(text) || /\(\?:\|/.test(text)) {
          ctx.report({
            node,
            message: 'Avoid empty alternation branches in ts/src/ regex literals to preserve StrykerJS parity.',
          });
        }
      },
    };
  },
});

export default {
  rules: [
    ...recommended,
    noExplicitAny,
    noFunctionAsAny,
    noDirectVitestTestRunner,
    noCopiedRuntimeImports,
    noEmptyRegexBranch,
  ],
};
