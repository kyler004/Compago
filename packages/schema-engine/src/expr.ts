import type { ExprNode, SubmissionPayload } from './types.js';

const MAX_EXPR_NODES = 256;
const MAX_EXPR_DEPTH = 32;

export function resolvePath(
  rootPayload: SubmissionPayload,
  path: string,
  localScope?: SubmissionPayload,
): unknown {
  if (localScope && !path.includes('.')) {
    if (Object.prototype.hasOwnProperty.call(localScope, path)) {
      return localScope[path];
    }
  }

  const segments = path.split('.');
  let current: unknown = localScope && segments[0] && Object.prototype.hasOwnProperty.call(localScope, segments[0])
    ? localScope
    : rootPayload;

  for (const segment of segments) {
    if (current === null || current === undefined || typeof current !== 'object') {
      return undefined;
    }
    if (Array.isArray(current)) {
      const idx = Number(segment);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        return undefined;
      }
      current = current[idx];
    } else {
      current = (current as Record<string, unknown>)[segment];
    }
  }

  return current;
}

function measureAndValidateAst(root: ExprNode): void {
  const stack: Array<{ node: ExprNode; depth: number }> = [{ node: root, depth: 1 }];
  let visited = 0;

  while (stack.length > 0) {
    const entry = stack.pop()!;
    visited += 1;
    if (visited > MAX_EXPR_NODES) {
      throw new Error(`Expression exceeds maximum allowed node count (${MAX_EXPR_NODES})`);
    }
    if (entry.depth > MAX_EXPR_DEPTH) {
      throw new Error(`Expression exceeds maximum allowed depth (${MAX_EXPR_DEPTH})`);
    }

    const { node, depth } = entry;
    switch (node.kind) {
      case 'lit':
      case 'var':
        break;
      case 'not':
      case 'len':
        stack.push({ node: node.arg, depth: depth + 1 });
        break;
      case 'coalesce':
        for (const arg of node.args) {
          stack.push({ node: arg, depth: depth + 1 });
        }
        break;
      case 'if':
        stack.push({ node: node.test, depth: depth + 1 });
        stack.push({ node: node.then, depth: depth + 1 });
        stack.push({ node: node.else, depth: depth + 1 });
        break;
      case 'bin':
        stack.push({ node: node.left, depth: depth + 1 });
        stack.push({ node: node.right, depth: depth + 1 });
        break;
    }
  }
}

export function evaluateExpr(
  root: ExprNode,
  rootPayload: SubmissionPayload,
  localScope?: SubmissionPayload,
): unknown {
  measureAndValidateAst(root);

  // Explicit iterative post-order AST evaluation (safe against stack overflow)
  type Frame =
    | { tag: 'visit'; node: ExprNode }
    | { tag: 'not' }
    | { tag: 'len' }
    | { tag: 'coalesce'; count: number }
    | { tag: 'if_branch'; thenNode: ExprNode; elseNode: ExprNode }
    | { tag: 'bin'; op: Extract<ExprNode, { kind: 'bin' }>['op'] };

  const frames: Frame[] = [{ tag: 'visit', node: root }];
  const values: unknown[] = [];

  while (frames.length > 0) {
    const frame = frames.pop()!;
    if (frame.tag === 'visit') {
      const node = frame.node;
      switch (node.kind) {
        case 'lit':
          values.push(node.value);
          break;
        case 'var':
          values.push(resolvePath(rootPayload, node.path, localScope));
          break;
        case 'not':
          frames.push({ tag: 'not' });
          frames.push({ tag: 'visit', node: node.arg });
          break;
        case 'len':
          frames.push({ tag: 'len' });
          frames.push({ tag: 'visit', node: node.arg });
          break;
        case 'coalesce':
          frames.push({ tag: 'coalesce', count: node.args.length });
          for (let i = node.args.length - 1; i >= 0; i -= 1) {
            frames.push({ tag: 'visit', node: node.args[i]! });
          }
          break;
        case 'if':
          frames.push({ tag: 'if_branch', thenNode: node.then, elseNode: node.else });
          frames.push({ tag: 'visit', node: node.test });
          break;
        case 'bin':
          frames.push({ tag: 'bin', op: node.op });
          frames.push({ tag: 'visit', node: node.right });
          frames.push({ tag: 'visit', node: node.left });
          break;
      }
    } else if (frame.tag === 'not') {
      values.push(!Boolean(values.pop()));
    } else if (frame.tag === 'len') {
      const val = values.pop();
      if (Array.isArray(val) || typeof val === 'string') {
        values.push(val.length);
      } else {
        values.push(0);
      }
    } else if (frame.tag === 'coalesce') {
      const items = values.splice(values.length - frame.count, frame.count);
      const found = items.find((item) => item !== null && item !== undefined && item !== '');
      values.push(found ?? null);
    } else if (frame.tag === 'if_branch') {
      const testVal = Boolean(values.pop());
      frames.push({ tag: 'visit', node: testVal ? frame.thenNode : frame.elseNode });
    } else if (frame.tag === 'bin') {
      const right = values.pop();
      const left = values.pop();
      values.push(applyBinaryOp(frame.op, left, right));
    }
  }

  return values[0];
}

function applyBinaryOp(
  op: Extract<ExprNode, { kind: 'bin' }>['op'],
  left: unknown,
  right: unknown,
): unknown {
  switch (op) {
    case '==':
      return left === right;
    case '!=':
      return left !== right;
    case '>':
      return Number(left) > Number(right);
    case '>=':
      return Number(left) >= Number(right);
    case '<':
      return Number(left) < Number(right);
    case '<=':
      return Number(left) <= Number(right);
    case '+':
      return Number(left ?? 0) + Number(right ?? 0);
    case '-':
      return Number(left ?? 0) - Number(right ?? 0);
    case '*':
      return Number(left ?? 0) * Number(right ?? 0);
    case '/': {
      const denom = Number(right);
      return denom === 0 ? null : Number(left ?? 0) / denom;
    }
    case 'and':
      return Boolean(left) && Boolean(right);
    case 'or':
      return Boolean(left) || Boolean(right);
    case 'in':
      return Array.isArray(right) ? right.includes(left) : false;
    case 'contains':
      if (Array.isArray(left)) return left.includes(right);
      if (typeof left === 'string' && typeof right === 'string') return left.includes(right);
      return false;
    case 'selected':
      if (Array.isArray(left)) return left.includes(right);
      return left === right;
  }
}

export function isNodeRelevant(
  relevant: ExprNode | undefined,
  rootPayload: SubmissionPayload,
  localScope?: SubmissionPayload,
): boolean {
  if (!relevant) return true;
  return Boolean(evaluateExpr(relevant, rootPayload, localScope));
}
