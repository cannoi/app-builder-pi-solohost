/**
 * Deterministic AST check for undeclared identifiers (no-undef) using bundled `acorn` + `acorn-walk`.
 * Catches bugs like `todayRevenue` vs `totalRevenue` (`ReferenceError`) before AI or runtime preview runs.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let acorn = null;
let walk = null;
try {
  acorn = require('acorn');
  walk = require('acorn-walk');
} catch {
  acorn = null;
  walk = null;
}

const NODE_AND_ES_GLOBALS = new Set([
  // ES built-ins & values
  'undefined', 'NaN', 'Infinity', 'globalThis', 'eval', 'isNaN', 'isFinite',
  'parseInt', 'parseFloat', 'encodeURI', 'decodeURI', 'encodeURIComponent', 'decodeURIComponent',
  'escape', 'unescape', 'Object', 'Function', 'Boolean', 'Symbol', 'Error', 'EvalError',
  'RangeError', 'ReferenceError', 'SyntaxError', 'TypeError', 'URIError', 'AggregateError',
  'Number', 'BigInt', 'Math', 'Date', 'String', 'RegExp', 'Array', 'Int8Array', 'Uint8Array',
  'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array',
  'Float64Array', 'BigInt64Array', 'BigUint64Array', 'Map', 'Set', 'WeakMap', 'WeakSet',
  'ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'JSON', 'Atomics', 'Promise', 'Reflect', 'Proxy',
  'Intl', 'WebAssembly', 'FinalizationRegistry', 'WeakRef', 'Iterator',
  // Node.js runtime & web-standard globals
  'global', 'process', 'console', 'Buffer', 'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder',
  'AbortController', 'AbortSignal', 'Event', 'EventTarget', 'CustomEvent', 'MessageChannel',
  'MessagePort', 'MessageEvent', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'setImmediate', 'clearImmediate', 'queueMicrotask', 'structuredClone', 'atob', 'btoa',
  'fetch', 'Request', 'Response', 'Headers', 'FormData', 'Blob', 'File', 'crypto', 'Crypto',
  'SubtleCrypto', 'performance', 'Performance', 'ReadableStream', 'WritableStream', 'TransformStream',
  'CompressionStream', 'DecompressionStream', 'BroadcastChannel', 'WebSocket', 'navigator',
  // CommonJS / function implicit bindings
  'require', 'module', 'exports', '__dirname', '__filename', 'arguments',
]);

function collectPatternNames(node, out) {
  if (!node || typeof node !== 'object') return;
  switch (node.type) {
    case 'Identifier':
      out.push(node.name);
      break;
    case 'AssignmentPattern':
      collectPatternNames(node.left, out);
      break;
    case 'RestElement':
      collectPatternNames(node.argument, out);
      break;
    case 'ArrayPattern':
      for (const el of node.elements || []) collectPatternNames(el, out);
      break;
    case 'ObjectPattern':
      for (const prop of node.properties || []) {
        if (prop.type === 'RestElement') collectPatternNames(prop.argument, out);
        else collectPatternNames(prop.value, out);
      }
      break;
    default:
      break;
  }
}

function addDeclaredToScope(scopeMap, targetNode, name) {
  let set = scopeMap.get(targetNode);
  if (!set) {
    set = new Set();
    scopeMap.set(targetNode, set);
  }
  set.add(name);
}

function isScopeCreating(node) {
  return node && (
    node.type === 'Program'
    || node.type === 'BlockStatement'
    || node.type === 'FunctionDeclaration'
    || node.type === 'FunctionExpression'
    || node.type === 'ArrowFunctionExpression'
    || node.type === 'CatchClause'
    || node.type === 'ForStatement'
    || node.type === 'ForInStatement'
    || node.type === 'ForOfStatement'
    || node.type === 'SwitchStatement'
  );
}

function nearestFunctionOrProgram(ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const t = ancestors[i]?.type;
    if (t === 'FunctionDeclaration' || t === 'FunctionExpression' || t === 'ArrowFunctionExpression' || t === 'Program') {
      return ancestors[i];
    }
  }
  return ancestors[0];
}

function nearestBlockOrFunction(ancestors) {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    if (isScopeCreating(ancestors[i])) return ancestors[i];
  }
  return ancestors[0];
}

function parseJsAst(code) {
  if (!acorn) return null;
  for (const sourceType of ['module', 'script']) {
    try {
      return acorn.parse(code, { ecmaVersion: 'latest', sourceType, locations: true, allowHashBang: true });
    } catch { /* try next */ }
  }
  return null;
}

function isReferenceIdentifier(idNode, parent) {
  if (!parent) return false;
  switch (parent.type) {
    case 'MemberExpression':
      // `obj.foo`: `obj` is ref, `foo` (non-computed) is property name, not variable ref
      return parent.object === idNode || Boolean(parent.computed);
    case 'Property':
      // `{ foo: bar }`: `bar` is ref; `foo` is only a ref if shorthand `{ foo }` and NOT in ObjectPattern
      if (parent.key === idNode && !parent.computed) return Boolean(parent.shorthand);
      return true;
    case 'PropertyDefinition':
    case 'MethodDefinition':
      return Boolean(parent.computed) && parent.key === idNode;
    case 'VariableDeclarator':
      return parent.init === idNode;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ClassDeclaration':
    case 'ClassExpression':
      return parent.id !== idNode && !parent.params?.includes(idNode);
    case 'ImportSpecifier':
    case 'ImportDefaultSpecifier':
    case 'ImportNamespaceSpecifier':
    case 'ExportSpecifier':
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
    case 'MetaProperty':
      return false;
    case 'CatchClause':
      return parent.param !== idNode;
    case 'AssignmentPattern':
      return parent.right === idNode;
    case 'RestElement':
    case 'ArrayPattern':
      return false;
    default:
      return true;
  }
}

export function findUndefinedIdentifiers(code = '', { extraGlobals = [] } = {}) {
  if (!acorn || !walk) return [];
  const ast = parseJsAst(String(code || ''));
  if (!ast) return [];

  const scopes = new WeakMap();
  const extra = new Set(extraGlobals);

  // Pass 1: collect all hoisted (`var`, `function`) and lexical (`let`, `const`, `class`, `import`, params, `catch`) bindings
  walk.ancestor(ast, {
    ImportDeclaration(node, ancestors) {
      const fn = nearestFunctionOrProgram(ancestors);
      for (const spec of node.specifiers || []) {
        if (spec.local?.name) addDeclaredToScope(scopes, fn, spec.local.name);
      }
    },
    VariableDeclaration(node, ancestors) {
      const target = node.kind === 'var'
        ? nearestFunctionOrProgram(ancestors)
        : nearestBlockOrFunction(ancestors);
      for (const decl of node.declarations || []) {
        const names = [];
        collectPatternNames(decl.id, names);
        for (const n of names) addDeclaredToScope(scopes, target, n);
      }
    },
    FunctionDeclaration(node, ancestors) {
      if (node.id?.name) {
        const parentScope = nearestFunctionOrProgram(ancestors.slice(0, -1));
        addDeclaredToScope(scopes, parentScope, node.id.name);
        addDeclaredToScope(scopes, node, node.id.name);
      }
      for (const p of node.params || []) {
        const names = [];
        collectPatternNames(p, names);
        for (const n of names) addDeclaredToScope(scopes, node, n);
      }
    },
    FunctionExpression(node) {
      if (node.id?.name) addDeclaredToScope(scopes, node, node.id.name);
      for (const p of node.params || []) {
        const names = [];
        collectPatternNames(p, names);
        for (const n of names) addDeclaredToScope(scopes, node, n);
      }
    },
    ArrowFunctionExpression(node) {
      for (const p of node.params || []) {
        const names = [];
        collectPatternNames(p, names);
        for (const n of names) addDeclaredToScope(scopes, node, n);
      }
    },
    ClassDeclaration(node, ancestors) {
      if (node.id?.name) addDeclaredToScope(scopes, nearestBlockOrFunction(ancestors.slice(0, -1)), node.id.name);
    },
    ClassExpression(node) {
      if (node.id?.name) addDeclaredToScope(scopes, node, node.id.name);
    },
    CatchClause(node) {
      if (node.param) {
        const names = [];
        collectPatternNames(node.param, names);
        for (const n of names) addDeclaredToScope(scopes, node, n);
      }
    },
  });

  // Pass 2: verify every identifier reference against enclosing scopes + known globals
  const findings = [];
  const seen = new Set();
  walk.ancestor(ast, {
    Identifier(node, ancestors) {
      const name = node.name;
      if (!name || NODE_AND_ES_GLOBALS.has(name) || extra.has(name)) return;
      const parent = ancestors[ancestors.length - 2];
      if (!isReferenceIdentifier(node, parent)) return;
      // Skip standalone bare top-level expression statements (e.g. toy fixtures like "line1\nline2" or "b\n")
      if (parent?.type === 'ExpressionStatement' && ancestors.length <= 3) return;
      // Do not flag pattern targets nested inside ObjectPattern/ArrayPattern/AssignmentPattern
      for (let i = ancestors.length - 2; i >= 0; i -= 1) {
        const a = ancestors[i];
        if (a.type === 'VariableDeclarator' && i + 1 < ancestors.length && a.id === ancestors[i + 1]) return;
        if (a.type === 'AssignmentExpression' && i + 1 < ancestors.length && a.left === ancestors[i + 1] && a.left.type !== 'Identifier') return;
        if (a.type === 'ForInStatement' || a.type === 'ForOfStatement') {
          if (i + 1 < ancestors.length && a.left === ancestors[i + 1]) return;
        }
        if ((a.type === 'FunctionDeclaration' || a.type === 'FunctionExpression' || a.type === 'ArrowFunctionExpression')
          && a.params?.some((p) => p === ancestors[i + 1])) return;
        if (a.type === 'CatchClause' && a.param === ancestors[i + 1]) return;
        if (a.type === 'BlockStatement' || a.type === 'Program' || a.type === 'CallExpression' || a.type === 'ReturnStatement') break;
      }
      // `typeof undeclaredVar` is safe in JS
      if (parent?.type === 'UnaryExpression' && parent.operator === 'typeof' && parent.argument === node) return;

      for (let i = ancestors.length - 1; i >= 0; i -= 1) {
        const s = scopes.get(ancestors[i]);
        if (s && s.has(name)) return;
      }

      const line = node.loc?.start?.line || 0;
      const col = node.loc?.start?.column != null ? node.loc.start.column + 1 : 0;
      const key = `${name}:${line}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({ name, line, column: col });
    },
  });

  return findings;
}

/**
 * Inspect JS source (including frontend scripts) for syntax errors, duplicate lexical
 * declarations (`const x = ...` declared twice in the same scope), and undeclared
 * shorthand DOM helpers (`$` / `$$`) commonly dropped during partial file edits.
 */
export function findJsDeclarationAndSafetyIssues(code = '', { extraDeclaredGlobals = [] } = {}) {
  const src = String(code || '');
  if (!src.trim() || !acorn || !walk) return [];

  const issues = [];
  let ast = null;
  let lastParseErr = null;
  for (const sourceType of ['module', 'script']) {
    try {
      ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType, locations: true, allowHashBang: true });
      lastParseErr = null;
      break;
    } catch (err) {
      lastParseErr = err;
    }
  }
  if (!ast && lastParseErr) {
    const line = lastParseErr.loc?.line || 0;
    issues.push({
      kind: /already been declared/i.test(String(lastParseErr.message || '')) ? 'duplicate-declaration' : 'syntax',
      line,
      message: String(lastParseErr.message || 'JS SyntaxError'),
    });
    return issues;
  }

  // Track declarations per block/function scope to catch subtle duplicate lexical bindings
  const declaredPerScope = new WeakMap();
  const topLevelDeclared = new Set(Array.isArray(extraDeclaredGlobals) ? extraDeclaredGlobals : []);
  const recordLexical = (scopeNode, name, line) => {
    if (!scopeNode || !name) return;
    if (scopeNode.type === 'Program') topLevelDeclared.add(name);
    let seen = declaredPerScope.get(scopeNode);
    if (!seen) {
      seen = new Set();
      declaredPerScope.set(scopeNode, seen);
    }
    if (seen.has(name)) {
      issues.push({
        kind: 'duplicate-declaration',
        name,
        line,
        message: `Identifier '${name}' has already been declared`,
      });
    } else {
      seen.add(name);
    }
  };

  const shorthandCalls = new Map();
  walk.ancestor(ast, {
    VariableDeclaration(node, ancestors) {
      const scope = node.kind === 'var' ? nearestFunctionOrProgram(ancestors) : nearestBlockOrFunction(ancestors);
      for (const decl of node.declarations || []) {
        const names = [];
        collectPatternNames(decl.id, names);
        for (const n of names) {
          if (node.kind !== 'var') recordLexical(scope, n, decl.loc?.start?.line || node.loc?.start?.line || 0);
          else if (scope.type === 'Program') topLevelDeclared.add(n);
        }
      }
    },
    FunctionDeclaration(node, ancestors) {
      if (node.id?.name) {
        const scope = nearestFunctionOrProgram(ancestors.slice(0, -1));
        if (scope?.type === 'Program') topLevelDeclared.add(node.id.name);
      }
    },
    ClassDeclaration(node, ancestors) {
      if (node.id?.name) {
        const scope = nearestBlockOrFunction(ancestors.slice(0, -1));
        recordLexical(scope, node.id.name, node.loc?.start?.line || 0);
      }
    },
    CallExpression(node, ancestors) {
      if (node.callee?.type === 'Identifier' && (node.callee.name === '$' || node.callee.name === '$$')) {
        const name = node.callee.name;
        let isLocal = false;
        for (let i = ancestors.length - 1; i >= 0; i -= 1) {
          const scopeSet = declaredPerScope.get(ancestors[i]);
          if (scopeSet && scopeSet.has(name)) { isLocal = true; break; }
          if (ancestors[i]?.params?.some?.((p) => {
            const pNames = [];
            collectPatternNames(p, pNames);
            return pNames.includes(name);
          })) { isLocal = true; break; }
        }
        if (!isLocal && !shorthandCalls.has(name)) {
          shorthandCalls.set(name, node.loc?.start?.line || 0);
        }
      }
    },
  });

  for (const [name, line] of shorthandCalls.entries()) {
    if (!topLevelDeclared.has(name)) {
      issues.push({
        kind: 'undeclared-shorthand',
        name,
        line,
        message: `ReferenceError: ${name} is not defined (called at line ${line})`,
      });
    }
  }

  return issues;
}

export default { findUndefinedIdentifiers, findJsDeclarationAndSafetyIssues };
