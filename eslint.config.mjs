import { posix } from 'node:path';
import { processFiles, processHelperFiles, cliSpawnAllowList } from './tests/process-allowlist.mjs';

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
  'fs/promises',
  'node:fs/promises',
  'node:console',
  'console',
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

function filenameOf(context) {
  return context.filename.replaceAll('\\', '/').toLowerCase();
}

function fileMatches(filename, allowed) {
  return allowed.some((file) => filename === file || filename.endsWith('/' + file));
}

function patchMethod(node, target, vitest) {
  const name = accessName(node.callee);
  const object = accessName(node.callee.object);
  if (vitest.has(object)) {
    if (name === 'stubGlobal') return 'globalThis';
    if (name === 'spyOn') return target;
  }
  if (object === 'Object' && ['assign', 'defineProperty', 'defineProperties'].includes(name)) return target;
  if (object === 'Reflect' && name === 'defineProperty') return target;
  return undefined;
}

const trackedBuiltinImports = {
  syncBuiltinESMExports: { bucket: 'sync' },
  mkdtempSync: { bucket: 'temp' },
  tmpdir: { bucket: 'tmpdir', sources: ['os', 'node:os'] },
  cpSync: { bucket: 'cpSync', sources: ['fs', 'node:fs'] },
};

function trackImportSpecifier(spec, source, state) {
  const imported = spec.imported?.name ?? spec.imported?.value;
  const local = spec.local.name;
  if (source === 'vitest' && imported === 'vi') state.vitest.add(local);
  if (!builtinSources.has(source)) return;
  const entry = trackedBuiltinImports[imported];
  if (entry && (!entry.sources || entry.sources.includes(source))) state[entry.bucket].add(local);
  if (imported === 'default' || !imported || imported === 'promises') state.builtins.add(local);
}

function trackImports(node, state) {
  const source = node.source.value;
  for (const spec of node.specifiers) trackImportSpecifier(spec, source, state);
}

function environmentEntry(member) {
  return (
    member.object?.type === 'MemberExpression' &&
    accessName(member.object) === 'env' &&
    accessName(member.object.object) === 'process'
  );
}

function checkBuiltinCall(node, state, owner) {
  const name = accessName(node.callee);
  const object = rootIdentifierName(node.callee);
  const direct = node.callee.type === 'Identifier';
  const onBuiltin = node.callee.type === 'MemberExpression' && state.builtins.has(object);
  if (state.cpSync.has(name) && direct) return 'cpSync';
  if (name === 'cpSync' && onBuiltin) return 'cpSync';
  if (owner) return undefined;
  if (state.temp.has(name)) return 'temp';
  if (state.tmpdir.has(name) && direct) return 'tmpdir';
  if (name === 'tmpdir' && onBuiltin) return 'tmpdir';
  return undefined;
}

export const noBuiltinPatch = {
  meta: {
    type: 'problem',
    messages: {
      builtinPatch: 'Use an injected dependency instead of patching {{name}}',
      temp: 'Use makeTempDir from tests/helpers/temp.ts',
      tmpdir: 'Use canonicalTmpDir or makeTempDir from tests/helpers/temp.ts instead of os.tmpdir',
      cpSync: 'Use copyTree from tests/helpers/temp.ts instead of fs.cpSync',
    },
  },
  create(context) {
    const owner = fileMatches(filenameOf(context), ['tests/helpers/temp.ts']);
    const builtins = new Set([
      'fs',
      'child_process',
      'childProcess',
      'process',
      'globalThis',
      'global',
      'os',
      'path',
      'module',
      'console',
    ]);
    const state = {
      builtins,
      sync: new Set(['syncBuiltinESMExports']),
      temp: new Set(['mkdtempSync']),
      tmpdir: new Set(['tmpdir']),
      cpSync: new Set(['cpSync']),
      vitest: new Set(['vi', 'vitest']),
    };
    const report = (node, name) => context.report({ node, messageId: 'builtinPatch', data: { name } });
    return {
      ImportDeclaration(node) {
        trackImports(node, state);
      },
      VariableDeclarator(node) {
        if (node.id.type !== 'Identifier') return;
        const init = node.init?.type === 'AwaitExpression' ? node.init.argument : node.init;
        if (!init) return;
        if (builtins.has(rootIdentifierName(init)) && init.type === 'Identifier') builtins.add(node.id.name);
        if (builtinSources.has(staticString(init.source ?? init.arguments?.[0]))) builtins.add(node.id.name);
      },
      AssignmentExpression(node) {
        if (node.left.type !== 'MemberExpression' || environmentEntry(node.left)) return;
        const root = rootIdentifierName(node.left);
        if (builtins.has(root)) report(node, root);
      },
      CallExpression(node) {
        const name = accessName(node.callee);
        if (state.sync.has(name)) return report(node, name);
        const callMessage = checkBuiltinCall(node, state, owner);
        if (callMessage) return context.report({ node, messageId: callMessage });
        const root = rootIdentifierName(node.arguments[0]);
        const target = builtins.has(root) ? root : undefined;
        const violation = patchMethod(node, target, state.vitest);
        if (violation) report(node, violation);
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
      sleepCommand: 'shell sleep commands are forbidden in tests; signal readiness and trigger ClockPort or killTree',
    },
  },
  create(context) {
    const assignAliases = new Set(['fs', 'childProcess']);
    const builtinAliases = new Set(['fs', 'childProcess', 'child_process', 'process']);
    const sleepPattern = /\b(?:Start-Sleep|timeout\s+\/t)\b/i;
    const posixSleepPattern = /(?:^|[;&|]\s*)sleep\s+\d/i;
    const reportBranch = (node) => context.report({ node, messageId: 'branch', data: { kind: node.type } });
    const checkSleep = (node, value) => {
      if (typeof value !== 'string') return;
      if (sleepPattern.test(value) || posixSleepPattern.test(value)) {
        context.report({ node, messageId: 'sleepCommand' });
      }
    };
    return {
      ImportDeclaration(node) {
        trackBuiltinAliases(node, assignAliases, builtinAliases);
      },
      Literal(node) {
        checkSleep(node, node.value);
      },
      TemplateElement(node) {
        checkSleep(node, node.value?.cooked ?? node.value?.raw);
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

function staticString(node) {
  if (node?.type === 'Literal') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
}

function isChildProcessSource(node) {
  const source = staticString(node);
  return source === 'child_process' || source === 'node:child_process';
}

function accessName(node) {
  if (!node) return undefined;
  if (node.type === 'Identifier') return node.name;
  if (node.type !== 'MemberExpression') return undefined;
  return node.computed ? staticString(node.property) : node.property.name;
}

function isForbiddenLoader(node) {
  const name = accessName(node.callee);
  if (name === 'createRequire') return true;
  if (!isChildProcessSource(node.arguments[0])) return false;
  if (name === 'require') return true;
  return (
    name === 'getBuiltinModule' &&
    node.callee.type === 'MemberExpression' &&
    accessName(node.callee.object) === 'process'
  );
}

export const noNodeChildProcess = {
  meta: {
    type: 'problem',
    messages: { forbidden: 'Use src/node-spawn.ts for subprocesses and their types' },
  },
  create(context) {
    if (fileMatches(filenameOf(context), ['src/node-spawn.ts'])) return {};

    const report = (node) => context.report({ node, messageId: 'forbidden' });
    const checkSource = (node) => {
      if (isChildProcessSource(node.source)) report(node);
    };
    return {
      ImportDeclaration(node) {
        checkSource(node);
        if (node.source.value !== 'module' && node.source.value !== 'node:module') return;
        if (node.specifiers.some((spec) => (spec.imported?.name ?? spec.imported?.value) === 'createRequire')) {
          report(node);
        }
      },
      ExportAllDeclaration: checkSource,
      ExportNamedDeclaration: checkSource,
      ImportExpression: checkSource,
      TSImportType: checkSource,
      TSExternalModuleReference(node) {
        if (isChildProcessSource(node.expression)) report(node);
      },
      CallExpression(node) {
        if (isForbiddenLoader(node)) report(node);
      },
    };
  },
};

function pathExpression(node) {
  const literal = staticString(node);
  if (typeof literal === 'string') return literal;
  if (node.type === 'TemplateLiteral') {
    return node.quasis
      .map((part, i) => (part.value.cooked ?? '') + (node.expressions[i] ? pathExpression(node.expressions[i]) : ''))
      .join('');
  }
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    return pathExpression(node.left) + pathExpression(node.right);
  }
  if (node.type === 'CallExpression' && ['join', 'resolve'].includes(accessName(node.callee))) {
    return node.arguments.map(pathExpression).join('/');
  }
  return '*';
}

function cliReference(value) {
  const path = value.replaceAll('\\', '/').replaceAll(/\/+/g, '/').toLowerCase();
  return /(?:^|[\s/])dist\/(?:cli|runner|proc|registry)\.js(?:$|[\s?#])/.test(path);
}

export const noCliSpawn = {
  meta: {
    type: 'problem',
    messages: { forbidden: 'Only the packaged CLI smoke test may reference a built CLI entry point' },
  },
  create(context) {
    if (fileMatches(filenameOf(context), cliSpawnAllowList)) return {};
    function check(node) {
      if (cliReference(pathExpression(node))) context.report({ node, messageId: 'forbidden' });
    }
    return {
      Literal: check,
      TemplateLiteral: check,
      BinaryExpression: check,
      CallExpression: check,
    };
  },
};

const processOnly = [...processFiles, ...processHelperFiles];

function restrictedSource(source, filename) {
  if (typeof source !== 'string') return false;
  if (['node:child_process', 'child_process', 'update-notifier'].includes(source)) return true;
  const normalized = source.replaceAll('\\', '/').toLowerCase().split(/[?#]/)[0];
  const resolved = posix.normalize(posix.join(posix.dirname(filename), normalized));
  const modulePath = resolved.replace(/\.(?:mjs|cjs|js|ts)$/, '') + '.ts';
  return fileMatches(modulePath, processOnly) || fileMatches(normalized, processOnly);
}

function onlyTypes(node) {
  if (node.importKind === 'type' || node.exportKind === 'type') return true;
  return node.specifiers?.length && node.specifiers.every((s) => s.importKind === 'type' || s.exportKind === 'type');
}

function importsRequire(node) {
  const source = staticString(node.source);
  return (
    ['module', 'node:module'].includes(source) &&
    node.specifiers?.some(
      (spec) => (spec.imported?.name ?? spec.imported?.value ?? spec.local?.name) === 'createRequire',
    )
  );
}

export const noSubprocessInFastTests = {
  meta: {
    type: 'problem',
    messages: { forbidden: 'Subprocesses, process helpers and update-notifier are not allowed in fast tests' },
  },
  create(context) {
    const filename = filenameOf(context);
    if (fileMatches(filename, processOnly)) return {};
    const report = (node) => context.report({ node, messageId: 'forbidden' });
    function check(node) {
      if (onlyTypes(node)) return;
      if (importsRequire(node) || restrictedSource(pathExpression(node.source ?? node.expression), filename))
        report(node);
    }
    return {
      ImportDeclaration: check,
      ExportAllDeclaration: check,
      ExportNamedDeclaration(node) {
        if (node.source) check(node);
      },
      ImportExpression: check,
      TSExternalModuleReference: check,
      CallExpression(node) {
        const name = accessName(node.callee);
        if (name === 'createRequire') return report(node);
        if (!['require', 'getBuiltinModule'].includes(name)) return;
        if (node.arguments.length && restrictedSource(pathExpression(node.arguments[0]), filename)) report(node);
      },
    };
  },
};

const directSpawnAllowList = [
  'src/node-spawn.ts',
  'src/proc.ts',
  'src/worktree.ts',
  'src/deps.ts',
  'src/scaffold.ts',
  'src/guardian.ts',
  'src/skills/setup.ts',
];

function isNodeSpawnSource(node) {
  const source = staticString(node);
  if (typeof source !== 'string') return false;
  const normalized = source.replaceAll('\\', '/').toLowerCase();
  return /(?:^|\/)node-spawn(?:\.(?:js|ts|mjs|cjs))?$/.test(normalized);
}

export const noDirectSpawn = {
  meta: {
    type: 'problem',
    messages: {
      forbidden: 'Only OS adapters may import src/node-spawn.ts; inject SpawnPort, ProcessPort, or VerifyPorts',
    },
  },
  create(context) {
    if (fileMatches(filenameOf(context), directSpawnAllowList)) return {};
    const report = (node) => context.report({ node, messageId: 'forbidden' });
    const checkSource = (node) => {
      if (onlyTypes(node)) return;
      if (isNodeSpawnSource(node.source ?? node.expression)) report(node);
    };
    return {
      ImportDeclaration: checkSource,
      ExportAllDeclaration: checkSource,
      ExportNamedDeclaration(node) {
        if (node.source) checkSource(node);
      },
      ImportExpression: checkSource,
      TSImportType(node) {
        if (node.argument?.type === 'TSLiteralType' && isNodeSpawnSource(node.argument.literal)) report(node);
      },
      TSExternalModuleReference: checkSource,
    };
  },
};

const bannedTimerNames = new Set(['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval']);
const globalTimerRoots = new Set(['globalThis', 'global', 'window']);

function bannedTimerCall(node) {
  const callee = node.callee;
  if (callee?.type === 'Identifier' && bannedTimerNames.has(callee.name)) return callee.name;
  const names = memberIdentNames(callee);
  if (!names) return undefined;
  if (globalTimerRoots.has(names.obj) && bannedTimerNames.has(names.prop)) return names.prop;
  if (names.obj === 'Atomics' && names.prop === 'wait') return 'Atomics.wait';
  return undefined;
}

export const noGlobalTimers = {
  meta: {
    type: 'problem',
    messages: {
      src: 'Use ClockPort from src/ports.ts instead of global {{name}}',
      test: 'Use createFakeClock() from tests/helpers/ports.ts or vi.waitFor() instead of global {{name}}',
    },
  },
  create(context) {
    const filename = filenameOf(context);
    if (fileMatches(filename, ['src/ports.ts'])) return {};
    const inTests = filename.includes('/tests/') || filename.startsWith('tests/');
    const messageId = inTests ? 'test' : 'src';
    return {
      CallExpression(node) {
        const name = bannedTimerCall(node);
        if (name) context.report({ node, messageId, data: { name } });
      },
    };
  },
};

function numericTimeoutProp(arg) {
  if (arg?.type !== 'ObjectExpression') return undefined;
  const prop = arg.properties.find(
    (entry) =>
      entry.type === 'Property' && !entry.computed && (entry.key.name === 'timeout' || entry.key.value === 'timeout'),
  );
  return prop?.value?.type === 'Literal' && typeof prop.value.value === 'number' ? prop.value.value : undefined;
}

function isTestCallee(node) {
  if (!node) return false;
  if (node.type === 'Identifier') return node.name === 'test' || node.name === 'it';
  if (node.type === 'MemberExpression') return isTestCallee(node.object);
  if (node.type === 'CallExpression') return isTestCallee(node.callee);
  return false;
}

function testCallTimeout(node) {
  const fromOpts = numericTimeoutProp(node.arguments[1]);
  if (fromOpts !== undefined) return fromOpts;
  const third = node.arguments[2];
  return third?.type === 'Literal' && typeof third.value === 'number' ? third.value : undefined;
}

export const noTightTestTimeout = {
  meta: {
    type: 'problem',
    messages: {
      test: 'Test timeout ({{ms}}ms) is too tight for loaded Windows/CI runners; use >= 15_000 or omit',
      waitFor: 'vi.waitFor timeout ({{ms}}ms) is too tight for loaded Windows/CI runners; use >= 10_000',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (accessName(node.callee) === 'waitFor') {
          const ms = numericTimeoutProp(node.arguments[1]);
          if (ms !== undefined && ms < 10_000) {
            context.report({ node, messageId: 'waitFor', data: { ms: String(ms) } });
          }
          return;
        }
        if (!isTestCallee(node.callee)) return;
        const ms = testCallTimeout(node);
        if (ms !== undefined && ms < 15_000) {
          context.report({ node, messageId: 'test', data: { ms: String(ms) } });
        }
      },
    };
  },
};

export default {
  rules: {
    'no-cli-spawn': noCliSpawn,
    'no-subprocess-in-fast-tests': noSubprocessInFastTests,
    'no-node-child-process': noNodeChildProcess,
    'no-direct-spawn': noDirectSpawn,
    'no-global-timers': noGlobalTimers,
    'no-tight-test-timeout': noTightTestTimeout,
    'no-comments': noComments,
    'no-test-logic': noTestLogic,
    'no-builtin-patch': noBuiltinPatch,
  },
};
