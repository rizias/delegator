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
const timingNames = new Set(['elapsed', 'durationMs', 'elapsedMs']);
const fsSources = new Set(['fs', 'node:fs']);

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

export const noTestLogic = {
  meta: {
    type: 'problem',
    messages: {
      branch: 'control flow ({{kind}}) is not allowed in tests; use test.each, separate cases, or helpers',
      fsPatch: 'monkey-patching {{name}}.* is not allowed in tests; inject an FsPort fake',
      wallClock: 'wall-clock threshold comparison is not allowed in tests; use fake timers or ClockPort',
    },
  },
  create(context) {
    const fsAliases = new Set(['fs']);
    const reportBranch = (node) => context.report({ node, messageId: 'branch', data: { kind: node.type } });
    return {
      ImportDeclaration(node) {
        if (!fsSources.has(node.source.value)) return;
        for (const spec of node.specifiers) {
          if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') {
            fsAliases.add(spec.local.name);
          }
        }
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
        if (root && fsAliases.has(root)) {
          context.report({ node, messageId: 'fsPatch', data: { name: root } });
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
  },
};
