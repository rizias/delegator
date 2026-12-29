const referenceDirective = /^\/\s*<reference(?:\s|>|$)/;
const lineDirective = [
  /^(?:@ts-|prettier-|biome-|vitest-|@vitest-)/,
  /^(?:ts-nocheck|ts-check|istanbul|c8|v8)(?:$|\s)/,
];
const blockDirective = /^(?:istanbul|c8|v8)(?:$|\s)|^(?:@ts-|prettier-)/;

export const noComments = {
  meta: {
    type: 'problem',
    messages: {
      forbidden: 'comment is not allowed: only a shebang, tool directives and owner: marks',
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type === 'Shebang') continue;
          const value = comment.value.trim();
          const allowed =
            value.startsWith('owner:') ||
            (comment.type === 'Line'
              ? referenceDirective.test(comment.value) || lineDirective.some((directive) => directive.test(value))
              : comment.type === 'Block' && blockDirective.test(value));
          if (!allowed) {
            context.report({ loc: comment.loc, messageId: 'forbidden' });
          }
        }
      },
    };
  },
};

const timingOperators = new Set(['<', '<=', '>', '>=']);
const timingMatchers = new Set(['toBeLessThan', 'toBeLessThanOrEqual', 'toBeGreaterThan', 'toBeGreaterThanOrEqual']);
const timingNames = new Set(['elapsed', 'durationMs', 'elapsedMs']);
const patchedAssignSources = new Set(['fs', 'node:fs', 'child_process', 'node:child_process']);
const builtinSources = new Set([
  'fs',
  'node:fs',
  'child_process',
  'node:child_process',
  'process',
  'node:process',
  'os',
  'node:os',
  'path',
  'node:path',
  'module',
  'node:module',
]);

function rootIdentifierName(node) {
  let current = node;
  while (current && current.type === 'MemberExpression') {
    current = current.object;
  }
  return current && current.type === 'Identifier' ? current.name : null;
}

function isNowCall(node) {
  if (!node || node.type !== 'CallExpression') return false;
  const callee = node.callee;
  if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false;
  const obj = callee.object;
  const prop = callee.property;
  if (!obj || obj.type !== 'Identifier' || !prop || prop.type !== 'Identifier') return false;
  return (obj.name === 'Date' || obj.name === 'performance') && prop.name === 'now';
}

function isTimingExpression(node) {
  if (!node) return false;
  if (node.type === 'Identifier') return timingNames.has(node.name);
  if (isNowCall(node)) return true;
  if (node.type === 'BinaryExpression' && node.operator === '-') {
    return isTimingExpression(node.left) || isTimingExpression(node.right);
  }
  return false;
}

function isNumericLiteral(node) {
  if (!node) return false;
  if (node.type === 'Literal' && typeof node.value === 'number') return true;
  if (node.type === 'UnaryExpression' && (node.operator === '-' || node.operator === '+')) {
    return isNumericLiteral(node.argument);
  }
  return false;
}

function memberIdentNames(node) {
  if (!node || node.type !== 'MemberExpression' || node.computed) return null;
  if (node.object?.type !== 'Identifier' || node.property?.type !== 'Identifier') return null;
  return { obj: node.object.name, prop: node.property.name };
}

function isBuiltinDefinePropertyCall(node, builtinAliases) {
  if (node?.type !== 'CallExpression' || node.arguments.length === 0) return null;
  const names = memberIdentNames(node.callee);
  if (!names) return null;
  const isObjectDef = names.obj === 'Object' && (names.prop === 'defineProperty' || names.prop === 'defineProperties');
  const isReflectDef = names.obj === 'Reflect' && names.prop === 'defineProperty';
  if (!isObjectDef && !isReflectDef) return null;
  const root = rootIdentifierName(node.arguments[0]);
  return root && builtinAliases.has(root) ? root : null;
}

function unwrapExpectNot(node) {
  if (node?.type === 'MemberExpression' && !node.computed && node.property?.name === 'not') {
    return node.object;
  }
  return node;
}

function isTimingMatcherCall(node) {
  if (node?.type !== 'CallExpression') return false;
  const callee = node.callee;
  if (callee?.type !== 'MemberExpression' || callee.computed) return false;
  if (!timingMatchers.has(callee.property?.name)) return false;
  const target = unwrapExpectNot(callee.object);
  if (target?.type !== 'CallExpression' || target.arguments.length === 0) return false;
  if (target.callee?.type !== 'Identifier' || target.callee.name !== 'expect') return false;
  return isTimingExpression(target.arguments[0]);
}

function trackBuiltinAliases(node, assignAliases, builtinAliases) {
  const source = node.source.value;
  for (const spec of node.specifiers) {
    if (spec.type !== 'ImportDefaultSpecifier' && spec.type !== 'ImportNamespaceSpecifier') continue;
    if (patchedAssignSources.has(source)) assignAliases.add(spec.local.name);
    if (builtinSources.has(source)) builtinAliases.add(spec.local.name);
  }
}

export const noBuiltinPatch = {
  meta: {
    type: 'problem',
    messages: {
      builtinPatch: 'monkey-patching Node builtin {{name}} is not allowed; inject a Port fake',
    },
  },
  create(context) {
    const assignAliases = new Set(['fs', 'childProcess']);
    const builtinAliases = new Set(['fs', 'childProcess', 'child_process', 'process']);
    return {
      ImportDeclaration(node) {
        trackBuiltinAliases(node, assignAliases, builtinAliases);
      },
      AssignmentExpression(node) {
        if (node.left.type !== 'MemberExpression') return;
        const root = rootIdentifierName(node.left);
        if (root && assignAliases.has(root)) {
          context.report({ node, messageId: 'builtinPatch', data: { name: root } });
        }
      },
      CallExpression(node) {
        const target = isBuiltinDefinePropertyCall(node, builtinAliases);
        if (target) {
          context.report({ node, messageId: 'builtinPatch', data: { name: target } });
        }
      },
    };
  },
};

export const noTestLogic = {
  meta: {
    type: 'problem',
    messages: {
      branch: 'control flow ({{kind}}) is not allowed in tests; use test.each, separate cases, or helpers',
      fsPatch: 'monkey-patching {{name}}.* is not allowed in tests; inject a Port fake',
      wallClock: 'wall-clock threshold comparison is not allowed in tests; use fake timers or ClockPort',
    },
  },
  create(context) {
    const assignAliases = new Set(['fs', 'childProcess']);
    const builtinAliases = new Set(['fs', 'childProcess', 'child_process', 'process']);
    const reportBranch = (node) => context.report({ node, messageId: 'branch', data: { kind: node.type } });
    return {
      ImportDeclaration(node) {
        trackBuiltinAliases(node, assignAliases, builtinAliases);
      },
      IfStatement: reportBranch,
      SwitchStatement: reportBranch,
      TryStatement: reportBranch,
      ForStatement: reportBranch,
      ForInStatement: reportBranch,
      ForOfStatement: reportBranch,
      WhileStatement: reportBranch,
      DoWhileStatement: reportBranch,
      ConditionalExpression: reportBranch,
      AssignmentExpression(node) {
        if (node.left.type !== 'MemberExpression') return;
        const root = rootIdentifierName(node.left);
        if (root && assignAliases.has(root)) {
          context.report({ node, messageId: 'fsPatch', data: { name: root } });
        }
      },
      CallExpression(node) {
        const target = isBuiltinDefinePropertyCall(node, builtinAliases);
        if (target) {
          context.report({ node, messageId: 'fsPatch', data: { name: target } });
          return;
        }
        if (isTimingMatcherCall(node)) {
          context.report({ node, messageId: 'wallClock' });
        }
      },
      BinaryExpression(node) {
        if (!timingOperators.has(node.operator)) return;
        const isTimingVsNum = isTimingExpression(node.left) && isNumericLiteral(node.right);
        const isNumVsTiming = isNumericLiteral(node.left) && isTimingExpression(node.right);
        if (isTimingVsNum || isNumVsTiming) {
          context.report({ node, messageId: 'wallClock' });
        }
      },
    };
  },
};

export default {
  rules: {
    'no-comments': noComments,
    'no-test-logic': noTestLogic,
    'no-builtin-patch': noBuiltinPatch,
  },
};
