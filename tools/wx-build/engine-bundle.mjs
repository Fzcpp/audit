// audit wx 共享引擎静态 bundler（纯 Node，零第三方依赖）：
// - 输入：一个 ESM 入口文件（host 路径）；沿相对 import/re-export 构建模块图
//   （DFS 源序去重，支持循环依赖与重复依赖；每个模块只实例化一次）。
// - 输出：单个 CommonJS 兼容 IIFE bundle（module.exports = 入口命名空间），
//   模块工厂注册表 + 缓存 __require；供主包 shared/audit-engine.js 使用，
//   各分包 game.js 通过 require("../../shared/audit-engine.js") 共享同一模块缓存。
// - ES2018 降级：使用仓库 vendored acorn（tools/wx-ir-audit/vendor/acorn/acorn.mjs）
//   解析 AST，按节点源范围对 `??`（空值合并）、`?.`（可选链，含调用 this 绑定与
//   整链短路）、可选 catch 绑定（ES2019）与 BigInt 字面量（ES2020 语法，降级为
//   BigInt("...") 调用，不改变运行时语义）做等价降级；临时变量按最近
//   function/module 作用域声明（作用域感知），不生成 eval/new Function。
// - 输出前对每个模块体与最终 bundle 用 acorn ecmaVersion 2018 复解析；任何残留
//   ES2018 不兼容语法（动态 import、import.meta、class fields、逻辑赋值等）或
//   非相对导入/缺失模块都 fail-closed 抛错，绝不静默产出不可编译包。
// - 输出确定性：无时间戳/绝对路径；模块顺序按源序 DFS，sha256 写入元数据。
// 证据层级：L1-static-file-bytes-only（构建期静态字节/语法门，不证明 L3/L4）。

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { parse } from '../wx-ir-audit/vendor/acorn/acorn.mjs';

export const ENGINE_BUNDLE_SCHEMA_VERSION = 'audit-wx-engine-bundle/1';
export const ENGINE_BUNDLE_PACKAGE_PATH = 'shared/audit-engine.js';
export const ENGINE_BUNDLE_TARGET_ECMA_VERSION = 2018;
export const ENGINE_BUNDLE_EVIDENCE_LAYER = 'L1-static-file-bytes-only';

export class EngineBundleError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = 'EngineBundleError';
    this.code = code || 'WX_BUILD_ENGINE_BUNDLE_FAILED';
    Object.assign(this, details);
  }
}

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// 小型源码编辑集：支持零宽插入与区间替换；replaceAbsorbing 会吸收区间内的
// 子编辑（先把子树编辑渲染成文本再加入外层替换），从而允许自底向上改写嵌套
// 表达式（`a ?? b ?? c`、链内嵌套 `?.`/`??`）。
class SourceEdits {
  constructor(source) {
    this.source = source;
    this.edits = [];
    this.seq = 0;
  }

  _assertRange(start, end) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > this.source.length) {
      throw new Error(`internal: invalid edit range ${start}..${end}`);
    }
  }

  _assertNoOverlap(start, end) {
    for (const edit of this.edits) {
      if (start === end) {
        if (edit.start === edit.end) continue;
        if (start > edit.start && start < edit.end) {
          throw new Error(`internal: insertion at ${start} falls inside edit ${edit.start}..${edit.end}`);
        }
      } else if (edit.start === edit.end) {
        if (edit.start > start && edit.start < end) {
          throw new Error(`internal: insertion at ${edit.start} falls inside edit ${start}..${end}`);
        }
      } else if (start < edit.end && edit.start < end) {
        throw new Error(`internal: overlapping edits ${start}..${end} and ${edit.start}..${edit.end}`);
      }
    }
  }

  addInsert(pos, text) {
    this._assertRange(pos, pos);
    this._assertNoOverlap(pos, pos);
    this.edits.push({ start: pos, end: pos, text, seq: this.seq++ });
  }

  addReplace(start, end, text) {
    this._assertRange(start, end);
    this._assertNoOverlap(start, end);
    this.edits.push({ start, end, text, seq: this.seq++ });
  }

  renderRange(start, end) {
    this._assertRange(start, end);
    const inside = [];
    for (const edit of this.edits) {
      const contained = edit.start >= start && edit.end <= end;
      if (contained) inside.push(edit);
      else if (edit.start < end && edit.end > start) {
        throw new Error(`internal: edit ${edit.start}..${edit.end} crosses render range ${start}..${end}`);
      }
    }
    inside.sort((a, b) => (a.start - b.start) || (a.end - b.end) || (a.seq - b.seq));
    let out = '';
    let pos = start;
    for (const edit of inside) {
      if (edit.start < pos) throw new Error(`internal: overlapping edits inside ${start}..${end}`);
      out += this.source.slice(pos, edit.start) + edit.text;
      pos = edit.end;
    }
    out += this.source.slice(pos, end);
    return out;
  }

  replaceAbsorbing(start, end, buildText) {
    this._assertRange(start, end);
    this.renderRange(start, end);
    this.edits = this.edits.filter((edit) => !(edit.start >= start && edit.end <= end));
    const text = typeof buildText === 'function' ? buildText() : buildText;
    this.addReplace(start, end, text);
  }

  renderFinal() {
    return this.renderRange(0, this.source.length);
  }
}

function collectIdentifierNames(ast) {
  const names = new Set();
  const stack = [ast];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
      continue;
    }
    if (node.type === 'Identifier' && typeof node.name === 'string') names.add(node.name);
    for (const key of Object.keys(node)) {
      if (key === 'start' || key === 'end' || key === 'type' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      if (value && typeof value === 'object') stack.push(value);
    }
  }
  return names;
}

function unwrapExportName(node) {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  return null;
}

function collectPatternNames(pattern, out) {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      out.push(pattern.name);
      return;
    case 'ObjectPattern':
      for (const prop of pattern.properties) {
        if (prop.type === 'RestElement') collectPatternNames(prop.argument, out);
        else collectPatternNames(prop.value, out);
      }
      return;
    case 'ArrayPattern':
      for (const el of pattern.elements) collectPatternNames(el, out);
      return;
    case 'AssignmentPattern':
      collectPatternNames(pattern.left, out);
      return;
    case 'RestElement':
      collectPatternNames(pattern.argument, out);
      return;
    default:
      return;
  }
}

function flattenChain(expression) {
  const ops = [];
  let cur = expression;
  while (cur && (cur.type === 'MemberExpression' || cur.type === 'CallExpression')) {
    if (cur.type === 'MemberExpression') {
      ops.unshift({ kind: 'member', node: cur, optional: cur.optional === true, computed: cur.computed === true });
      cur = cur.object;
    } else {
      ops.unshift({ kind: 'call', node: cur, optional: cur.optional === true });
      cur = cur.callee;
    }
  }
  return { baseNode: cur, ops };
}

function validateEs2018Script(code, label, codeKind) {
  try {
    parse(code, { ecmaVersion: ENGINE_BUNDLE_TARGET_ECMA_VERSION, sourceType: 'script' });
  } catch (e) {
    throw new EngineBundleError(
      `${label} is not ES2018-compatible after downgrade${codeKind ? ` (${codeKind})` : ''}: ${e && e.message ? e.message : String(e)}`,
      'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
      { file: label },
    );
  }
}

// 单模块转换：输入 record { source, ast, relPath, depMap }；返回模块体、工厂代码与降级统计。
function transformModule(record) {
  const { source, ast, relPath, depMap } = record;
  const editor = new SourceEdits(source);
  const counts = {
    nullishCoalescing: 0,
    optionalChaining: 0,
    optionalCatchBinding: 0,
    bigintLiteral: 0,
  };
  const usedNames = collectIdentifierNames(ast);
  let tempCounter = 0;
  const newTemp = () => {
    let name;
    do {
      name = `__wx_t${tempCounter}`;
      tempCounter += 1;
    } while (usedNames.has(name));
    usedNames.add(name);
    return name;
  };
  const newCatchName = () => {
    let name = '__wx_caught';
    let n = 0;
    while (usedNames.has(name)) {
      n += 1;
      name = `__wx_caught${n}`;
    }
    usedNames.add(name);
    return name;
  };

  const moduleScope = { temps: [] };
  const allocateTemp = (scope) => {
    const temp = newTemp();
    scope.temps.push(temp);
    return temp;
  };

  const insertFunctionTemps = (scope, bodyNode) => {
    if (!scope.temps.length) return;
    let pos = bodyNode.start + 1;
    for (const stmt of bodyNode.body || []) {
      const isDirective = stmt.type === 'ExpressionStatement'
        && stmt.expression
        && stmt.expression.type === 'Literal'
        && typeof stmt.expression.value === 'string'
        && typeof stmt.directive === 'string';
      if (!isDirective) break;
      pos = stmt.end;
    }
    editor.addInsert(pos, ` var ${scope.temps.join(', ')};`);
  };

  const transformNullish = (node, scope) => {
    const temp = allocateTemp(scope);
    const left = editor.renderRange(node.left.start, node.left.end);
    const right = editor.renderRange(node.right.start, node.right.end);
    editor.replaceAbsorbing(
      node.start,
      node.end,
      `((${temp} = (${left})) !== null && ${temp} !== void 0 ? ${temp} : (${right}))`,
    );
    counts.nullishCoalescing += 1;
  };

  const transformOptionalCatch = (node) => {
    const name = newCatchName();
    if (!source.startsWith('catch', node.start)) {
      throw new EngineBundleError(
        `internal: catch clause not found at ${relPath}:${node.start}`,
        'WX_BUILD_ENGINE_BUNDLE_FAILED',
        { file: relPath },
      );
    }
    editor.addInsert(node.start + 'catch'.length, ` (${name})`);
    counts.optionalCatchBinding += 1;
  };

  const transformBigInt = (node) => {
    editor.addReplace(node.start, node.end, `BigInt(${JSON.stringify(node.bigint)})`);
    counts.bigintLiteral += 1;
  };

  const transformChain = (chainNode, scope) => {
    const { baseNode, ops } = flattenChain(chainNode.expression);
    if (!baseNode) {
      throw new EngineBundleError(
        `internal: empty optional chain in ${relPath}`,
        'WX_BUILD_ENGINE_BUNDLE_FAILED',
        { file: relPath },
      );
    }
    const baseCode = editor.renderRange(baseNode.start, baseNode.end);

    const emitOps = (index, current) => {
      if (index >= ops.length) return current.code;
      const op = ops[index];
      if (op.kind === 'member') {
        const suffix = op.computed
          ? `[${editor.renderRange(op.node.property.start, op.node.property.end)}]`
          : `.${op.node.property.name}`;
        if (!op.optional) {
          const code = `(${current.code})${suffix}`;
          const member = { receiverCode: current.code, receiverIsTemp: current.isTemp, suffix };
          return emitOps(index + 1, { code, isTemp: false, member });
        }
        let temp;
        let assignTest;
        if (current.isTemp) {
          temp = current.code;
          assignTest = `${temp} != null`;
        } else {
          temp = allocateTemp(scope);
          assignTest = `(${temp} = (${current.code})) != null`;
        }
        const next = {
          code: `${temp}${suffix}`,
          isTemp: false,
          member: { receiverCode: temp, receiverIsTemp: true, suffix },
        };
        const rest = emitOps(index + 1, next);
        return `(${assignTest} ? ${rest} : void 0)`;
      }
      const argsText = op.node.arguments
        .map((arg) => (arg.type === 'SpreadElement'
          ? `...${editor.renderRange(arg.argument.start, arg.argument.end)}`
          : editor.renderRange(arg.start, arg.end)))
        .join(', ');
      if (!op.optional) {
        const code = `(${current.code})(${argsText})`;
        return emitOps(index + 1, { code, isTemp: false, member: null });
      }
      if (current.member) {
        const { receiverCode, receiverIsTemp, suffix } = current.member;
        let receiverTemp;
        let assignPart = '';
        if (receiverIsTemp) {
          receiverTemp = receiverCode;
        } else {
          receiverTemp = allocateTemp(scope);
          assignPart = `${receiverTemp} = (${receiverCode})`;
        }
        const fnTemp = allocateTemp(scope);
        const fnAssign = `${fnTemp} = ${receiverTemp}${suffix}`;
        const testPart = assignPart ? `(${assignPart}, ${fnAssign}) != null` : `(${fnAssign}) != null`;
        const callCode = `${fnTemp}.call(${receiverTemp}${argsText ? `, ${argsText}` : ''})`;
        const rest = emitOps(index + 1, { code: callCode, isTemp: false, member: null });
        return `(${testPart} ? ${rest} : void 0)`;
      }
      let temp;
      let assignTest;
      if (current.isTemp) {
        temp = current.code;
        assignTest = `${temp} != null`;
      } else {
        temp = allocateTemp(scope);
        assignTest = `(${temp} = (${current.code})) != null`;
      }
      const callCode = `${temp}(${argsText})`;
      const rest = emitOps(index + 1, { code: callCode, isTemp: false, member: null });
      return `(${assignTest} ? ${rest} : void 0)`;
    };

    const text = emitOps(0, { code: `(${baseCode})`, isTemp: false, member: null });
    editor.replaceAbsorbing(chainNode.start, chainNode.end, text);
    counts.optionalChaining += 1;
  };

  const walk = (node, scope) => {
    if (!node || typeof node !== 'object') return;
    switch (node.type) {
      case 'ImportExpression':
        throw new EngineBundleError(
          `dynamic import() is not supported in the wx engine bundle (${relPath})`,
          'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
          { file: relPath },
        );
      case 'MetaProperty':
        if (node.meta && node.meta.name === 'import') {
          throw new EngineBundleError(
            `import.meta is not supported in the wx engine bundle (${relPath})`,
            'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
            { file: relPath },
          );
        }
        return;
      case 'FunctionDeclaration':
      case 'FunctionExpression': {
        for (const param of node.params) walk(param, scope);
        if (node.body) {
          const fnScope = { temps: [] };
          walk(node.body, fnScope);
          insertFunctionTemps(fnScope, node.body);
        }
        return;
      }
      case 'ArrowFunctionExpression': {
        for (const param of node.params) walk(param, scope);
        if (node.body && node.body.type === 'BlockStatement') {
          const arrowScope = { temps: [] };
          walk(node.body, arrowScope);
          insertFunctionTemps(arrowScope, node.body);
        } else {
          walk(node.body, scope);
        }
        return;
      }
      case 'ChainExpression':
        walk(node.expression, scope);
        transformChain(node, scope);
        return;
      case 'LogicalExpression':
        walk(node.left, scope);
        walk(node.right, scope);
        if (node.operator === '??') transformNullish(node, scope);
        return;
      case 'CatchClause':
        if (node.param) walk(node.param, scope);
        walk(node.body, scope);
        if (!node.param) transformOptionalCatch(node);
        return;
      case 'Literal':
        if (typeof node.bigint === 'string') transformBigInt(node);
        return;
      default:
        for (const key of Object.keys(node)) {
          if (key === 'start' || key === 'end' || key === 'type' || key === 'loc' || key === 'range') continue;
          const value = node[key];
          if (Array.isArray(value)) {
            for (const item of value) {
              if (item && typeof item === 'object' && typeof item.type === 'string') walk(item, scope);
            }
          } else if (value && typeof value === 'object' && typeof value.type === 'string') {
            walk(value, scope);
          }
        }
    }
  };

  for (const stmt of ast.body) walk(stmt, moduleScope);

  // ---- ESM -> CommonJS 模块工厂改写（顶层语句）----
  const depsUsed = [];
  const depVarByDepId = new Map();
  let depVarCounter = 0;
  const newDepVar = () => {
    let name;
    do {
      name = `__wx_m${depVarCounter}`;
      depVarCounter += 1;
    } while (usedNames.has(name));
    usedNames.add(name);
    return name;
  };
  const ensureDep = (depId) => {
    if (!depVarByDepId.has(depId)) {
      depVarByDepId.set(depId, newDepVar());
      depsUsed.push(depId);
    }
    return depVarByDepId.get(depId);
  };
  const depVar = (depId) => {
    if (!depVarByDepId.has(depId)) {
      throw new EngineBundleError(
        `internal: dependency ${depId} was not registered in ${relPath}`,
        'WX_BUILD_ENGINE_BUNDLE_FAILED',
        { file: relPath },
      );
    }
    return depVarByDepId.get(depId);
  };
  const depIdOf = (node) => {
    const spec = node && node.source && node.source.value;
    if (typeof spec !== 'string' || !depMap.has(spec)) {
      throw new EngineBundleError(
        `internal: unresolved module specifier ${JSON.stringify(spec)} in ${relPath}`,
        'WX_BUILD_ENGINE_BUNDLE_FAILED',
        { file: relPath },
      );
    }
    return depMap.get(spec);
  };

  const importBindings = []; // { local, depId, imported } imported:'*' for namespace
  const localExports = []; // { exported, local }
  const reExports = []; // { depId, imported, exported }
  const namespaceExports = []; // { depId, exported }
  const starExports = []; // depId
  const exportedNames = [];

  for (const stmt of ast.body) {
    switch (stmt.type) {
      case 'ImportDeclaration': {
        const depId = depIdOf(stmt);
        ensureDep(depId);
        for (const spec of stmt.specifiers || []) {
          if (spec.type === 'ImportDefaultSpecifier') {
            importBindings.push({ local: spec.local.name, depId, imported: 'default' });
          } else if (spec.type === 'ImportNamespaceSpecifier') {
            importBindings.push({ local: spec.local.name, depId, imported: '*' });
          } else if (spec.type === 'ImportSpecifier') {
            const imported = unwrapExportName(spec.imported);
            if (imported === null) {
              throw new EngineBundleError(
                `unsupported import specifier in ${relPath}`,
                'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
                { file: relPath },
              );
            }
            importBindings.push({ local: spec.local.name, depId, imported });
          }
        }
        editor.addReplace(stmt.start, stmt.end, '');
        break;
      }
      case 'ExportNamedDeclaration': {
        if (stmt.declaration) {
          const decl = stmt.declaration;
          editor.addReplace(stmt.start, decl.start, '');
          const names = [];
          if (decl.type === 'VariableDeclaration') {
            for (const declarator of decl.declarations) collectPatternNames(declarator.id, names);
          } else if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id) {
            names.push(decl.id.name);
          }
          for (const name of names) {
            localExports.push({ exported: name, local: name });
            exportedNames.push(name);
          }
        } else if (stmt.source) {
          const depId = depIdOf(stmt);
          ensureDep(depId);
          for (const spec of stmt.specifiers || []) {
            const imported = unwrapExportName(spec.local);
            const exported = unwrapExportName(spec.exported);
            if (imported === null || exported === null) {
              throw new EngineBundleError(
                `unsupported re-export specifier in ${relPath}`,
                'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
                { file: relPath },
              );
            }
            reExports.push({ depId, imported, exported });
            exportedNames.push(exported);
          }
          editor.addReplace(stmt.start, stmt.end, '');
        } else {
          for (const spec of stmt.specifiers || []) {
            const local = unwrapExportName(spec.local);
            const exported = unwrapExportName(spec.exported);
            if (local === null || exported === null) {
              throw new EngineBundleError(
                `unsupported export specifier in ${relPath}`,
                'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
                { file: relPath },
              );
            }
            localExports.push({ exported, local });
            exportedNames.push(exported);
          }
          editor.addReplace(stmt.start, stmt.end, '');
        }
        break;
      }
      case 'ExportDefaultDeclaration': {
        const decl = stmt.declaration;
        const isNamedDecl = (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id;
        if (isNamedDecl) {
          editor.addReplace(stmt.start, decl.start, '');
          localExports.push({ exported: 'default', local: decl.id.name });
        } else {
          const declText = editor.renderRange(decl.start, decl.end);
          editor.replaceAbsorbing(stmt.start, stmt.end, `exports.default = (${declText});`);
        }
        exportedNames.push('default');
        break;
      }
      case 'ExportAllDeclaration': {
        const depId = depIdOf(stmt);
        ensureDep(depId);
        const exported = unwrapExportName(stmt.exported);
        if (exported !== null) {
          namespaceExports.push({ depId, exported });
          exportedNames.push(exported);
        } else if (stmt.exported) {
          throw new EngineBundleError(
            `unsupported export * specifier in ${relPath}`,
            'WX_BUILD_ENGINE_UNSUPPORTED_SYNTAX',
            { file: relPath },
          );
        } else {
          starExports.push(depId);
        }
        editor.addReplace(stmt.start, stmt.end, '');
        break;
      }
      default:
        break;
    }
  }

  let body = editor.renderFinal();
  validateEs2018Script(body, relPath, 'module body');

  // ---- 组装模块工厂（CommonJS）----
  const factoryLines = [];
  factoryLines.push(`// module ${record.id}: ${relPath}`);
  factoryLines.push('function (module, exports, __require) {');
  factoryLines.push("  'use strict';");
  const depVars = depsUsed.map((depId) => depVar(depId));
  if (depVars.length > 0) factoryLines.push(`  var ${depVars.join(', ')};`);
  if (moduleScope.temps.length > 0) factoryLines.push(`  var ${moduleScope.temps.join(', ')};`);
  // 本地导出 getter 先于依赖 require 定义，循环依赖中已提升的函数声明可被对端读取；
  // const/let 在 TDZ 内被访问会与原生 ESM 一样抛错，不静默返回 undefined。
  for (const item of localExports) {
    factoryLines.push(`  __exportBinding(exports, ${JSON.stringify(item.exported)}, function () { return ${item.local}; });`);
  }
  for (let i = 0; i < depsUsed.length; i += 1) {
    factoryLines.push(`  ${depVars[i]} = __require(${depsUsed[i]});`);
  }
  for (const item of reExports) {
    factoryLines.push(
      `  __exportBinding(exports, ${JSON.stringify(item.exported)}, function () { return ${depVar(item.depId)}[${JSON.stringify(item.imported)}]; });`,
    );
  }
  for (const item of namespaceExports) {
    factoryLines.push(
      `  __exportBinding(exports, ${JSON.stringify(item.exported)}, function () { return ${depVar(item.depId)}; });`,
    );
  }
  for (const depId of starExports) {
    factoryLines.push(`  __exportAll(exports, ${depVar(depId)});`);
  }
  if (importBindings.length > 0) {
    const decls = importBindings.map((item) => (item.imported === '*'
      ? `${item.local} = ${depVar(item.depId)}`
      : `${item.local} = ${depVar(item.depId)}[${JSON.stringify(item.imported)}]`));
    factoryLines.push(`  var ${decls.join(', ')};`);
  }
  for (const line of body.split('\n')) {
    factoryLines.push(line.length > 0 ? `  ${line}` : '');
  }
  factoryLines.push('}');

  const factoryCode = factoryLines.join('\n');
  return {
    body,
    code: factoryCode,
    counts,
    depsUsed: depsUsed.slice(),
    exportedNames: exportedNames.slice(),
    imports: importBindings.length,
    exportCount: exportedNames.length,
  };
}

function resolveImportPath(fromRecord, specifier) {
  if (typeof specifier !== 'string' || !specifier) {
    throw new EngineBundleError(
      `invalid import specifier in ${fromRecord.relPath}`,
      'WX_BUILD_ENGINE_UNSUPPORTED_IMPORT',
      { file: fromRecord.relPath },
    );
  }
  if (specifier.startsWith('node:') || (!specifier.startsWith('./') && !specifier.startsWith('../'))) {
    throw new EngineBundleError(
      `unsupported import "${specifier}" in ${fromRecord.relPath}: the wx engine bundle only accepts relative module imports (no bare/node:/absolute specifiers)`,
      'WX_BUILD_ENGINE_UNSUPPORTED_IMPORT',
      { file: fromRecord.relPath, specifier },
    );
  }
  if (specifier.includes('?') || specifier.includes('#')) {
    throw new EngineBundleError(
      `unsupported import "${specifier}" in ${fromRecord.relPath}: query/hash suffixes are rejected`,
      'WX_BUILD_ENGINE_UNSUPPORTED_IMPORT',
      { file: fromRecord.relPath, specifier },
    );
  }
  const base = path.resolve(path.dirname(fromRecord.absPath), specifier);
  const candidates = [base, `${base}.mjs`, `${base}.js`, path.join(base, 'index.mjs'), path.join(base, 'index.js')];
  for (const candidate of candidates) {
    let stat;
    try {
      stat = fs.statSync(candidate);
    } catch (e) {
      continue;
    }
    if (stat.isFile()) return candidate;
  }
  throw new EngineBundleError(
    `module not found: "${specifier}" imported from ${fromRecord.relPath}`,
    'WX_BUILD_ENGINE_MODULE_NOT_FOUND',
    { file: fromRecord.relPath, specifier },
  );
}

function collectModuleSpecifiers(ast) {
  const specs = [];
  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration') {
      if (node.source && typeof node.source.value === 'string') specs.push(node.source.value);
    } else if (node.type === 'ExportNamedDeclaration' && node.source && typeof node.source.value === 'string') {
      specs.push(node.source.value);
    }
  }
  return specs;
}

// 主入口：bundleEngine({ cwd, entry }) -> 确定性的 ES2018/CommonJS bundle 元数据与源码。
export function bundleEngine(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('bundleEngine: options must be an object');
  }
  const cwdAbs = path.resolve(options.cwd || process.cwd());
  const rootAbs = path.resolve(options.rootDir || cwdAbs);
  if (typeof options.entry !== 'string' || !options.entry.trim()) {
    throw new EngineBundleError('bundleEngine: entry must be a non-empty host path', 'WX_BUILD_ENGINE_ENTRY_NOT_FOUND');
  }
  const entryAbs = path.resolve(cwdAbs, options.entry);
  let entryStat;
  try {
    entryStat = fs.statSync(entryAbs);
  } catch (e) {
    throw new EngineBundleError(
      `engine entry not found: ${entryAbs} (${e && e.message ? e.message : String(e)})`,
      'WX_BUILD_ENGINE_ENTRY_NOT_FOUND',
      { entry: entryAbs },
    );
  }
  if (!entryStat.isFile()) {
    throw new EngineBundleError(
      `engine entry is not a file: ${entryAbs}`,
      'WX_BUILD_ENGINE_ENTRY_NOT_FOUND',
      { entry: entryAbs },
    );
  }

  const relOf = (absPath) => {
    const rel = toPosix(path.relative(rootAbs, absPath));
    return rel || path.basename(absPath);
  };

  const moduleByKey = new Map();
  const modules = [];

  const normalizeKey = (absPath) => {
    const resolved = path.resolve(absPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };

  const loadModule = (absPath) => {
    const key = normalizeKey(absPath);
    const existing = moduleByKey.get(key);
    if (existing) return existing.id;
    const record = {
      id: modules.length,
      absPath,
      relPath: relOf(absPath),
      source: null,
      ast: null,
      depMap: new Map(),
    };
    moduleByKey.set(key, record);
    modules.push(record);
    let source;
    try {
      source = fs.readFileSync(absPath, 'utf8');
    } catch (e) {
      throw new EngineBundleError(
        `cannot read engine module ${record.relPath}: ${e && e.message ? e.message : String(e)}`,
        'WX_BUILD_ENGINE_MODULE_NOT_FOUND',
        { file: record.relPath },
      );
    }
    let ast;
    try {
      ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
    } catch (e) {
      throw new EngineBundleError(
        `engine module parse error in ${record.relPath}: ${e && e.message ? e.message : String(e)}`,
        'WX_BUILD_ENGINE_PARSE_ERROR',
        { file: record.relPath },
      );
    }
    record.source = source;
    record.ast = ast;
    for (const spec of collectModuleSpecifiers(ast)) {
      if (record.depMap.has(spec)) continue;
      const depAbs = resolveImportPath(record, spec);
      const depId = loadModule(depAbs);
      record.depMap.set(spec, depId);
    }
    return record.id;
  };

  const entryId = loadModule(entryAbs);
  if (entryId !== 0) {
    throw new EngineBundleError('internal: entry module must be module 0', 'WX_BUILD_ENGINE_BUNDLE_FAILED');
  }

  const transformedModules = modules.map((record) => {
    const transformed = transformModule(record);
    return { record, ...transformed };
  });

  const downgrades = {
    nullishCoalescing: 0,
    optionalChaining: 0,
    optionalCatchBinding: 0,
    bigintLiteral: 0,
    modulesWithNullishCoalescing: 0,
    modulesWithOptionalChaining: 0,
  };
  for (const item of transformedModules) {
    downgrades.nullishCoalescing += item.counts.nullishCoalescing;
    downgrades.optionalChaining += item.counts.optionalChaining;
    downgrades.optionalCatchBinding += item.counts.optionalCatchBinding;
    downgrades.bigintLiteral += item.counts.bigintLiteral;
    if (item.counts.nullishCoalescing > 0) downgrades.modulesWithNullishCoalescing += 1;
    if (item.counts.optionalChaining > 0) downgrades.modulesWithOptionalChaining += 1;
  }

  const normalizeCommentPath = (p) => String(p).replace(/[\r\n]+/g, ' ');
  const moduleBlocks = transformedModules.map((item, i) => {
    const code = item.code.split('\n').map((line) => `    ${line}`).join('\n');
    return `${code}${i === transformedModules.length - 1 ? '' : ','}`;
  });

  const header = [
    '// audit wx shared engine bundle (generated by tools/wx-build/engine-bundle.mjs)',
    `// schema: ${ENGINE_BUNDLE_SCHEMA_VERSION}`,
    `// entry: ${normalizeCommentPath(transformedModules[0].record.relPath)}`,
    `// target: es2018 + commonjs (module.exports); evidence: ${ENGINE_BUNDLE_EVIDENCE_LAYER}`,
    `// modules: ${transformedModules.length}`,
  ].join('\n');

  const code = [
    header,
    '(function () {',
    "  'use strict';",
    '  var __modules = [',
    moduleBlocks.join('\n'),
    '  ];',
    '  var __cache = [];',
    '  function __require(id) {',
    '    if (__cache[id]) return __cache[id].exports;',
    '    var factory = __modules[id];',
    "    if (typeof factory !== 'function') throw new Error('audit-engine bundle: unknown module id ' + id);",
    '    var module = { id: id, exports: {} };',
    '    __cache[id] = module;',
    '    factory(module, module.exports, __require);',
    '    return module.exports;',
    '  }',
    '  function __exportBinding(target, name, getter) {',
    '    Object.defineProperty(target, name, { enumerable: true, configurable: true, get: getter });',
    '  }',
    '  function __exportAll(target, source) {',
    '    var keys = Object.keys(source);',
    '    for (var i = 0; i < keys.length; i += 1) {',
    '      var key = keys[i];',
    "      if (key === 'default') continue;",
    '      if (Object.prototype.hasOwnProperty.call(target, key)) continue;',
    '      __exportBinding(target, key, (function (k) { return function () { return source[k]; }; })(key));',
    '    }',
    '  }',
    '  var __entry = __require(0);',
    "  if (typeof module !== 'undefined' && module && typeof module === 'object') {",
    '    module.exports = __entry;',
    '  }',
    '})();',
    '',
  ].join('\n');

  validateEs2018Script(code, `${relOf(entryAbs)} bundle`, 'bundle');

  const moduleMeta = transformedModules.map((item) => ({
    id: item.record.id,
    path: item.record.relPath,
    bytes: Buffer.byteLength(item.record.source, 'utf8'),
    transformedBytes: Buffer.byteLength(item.body, 'utf8'),
    imports: item.imports,
    exportCount: item.exportCount,
    dependencies: item.depsUsed.slice(),
    downgrades: { ...item.counts },
  }));

  return {
    schemaVersion: ENGINE_BUNDLE_SCHEMA_VERSION,
    evidenceLayer: ENGINE_BUNDLE_EVIDENCE_LAYER,
    targetEcmaVersion: ENGINE_BUNDLE_TARGET_ECMA_VERSION,
    entryPath: entryAbs,
    entryRel: relOf(entryAbs),
    code,
    bytes: Buffer.byteLength(code, 'utf8'),
    sha256: sha256Hex(code),
    moduleCount: transformedModules.length,
    modules: moduleMeta,
    downgrades,
  };
}
