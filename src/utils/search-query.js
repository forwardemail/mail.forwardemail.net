const toLower = (v) => (typeof v === 'string' ? v.toLowerCase() : '');
const SIZE_UNITS = {
  b: 1,
  kb: 1024,
  k: 1024,
  mb: 1024 * 1024,
  m: 1024 * 1024,
  gb: 1024 * 1024 * 1024,
  g: 1024 * 1024 * 1024,
};

export const isOperator = (token) => ['AND', 'OR', 'NOT'].includes(token);

export const tokenize = (raw = '') => {
  const tokens = [];
  let current = '';
  let quote = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    if (ch === '(' || ch === ')') {
      if (current.trim()) tokens.push(current.trim());
      tokens.push(ch);
      current = '';
      continue;
    }

    if (/\s/.test(ch)) {
      if (current.trim()) tokens.push(current.trim());
      current = '';
      continue;
    }

    current += ch;
  }

  if (current.trim()) tokens.push(current.trim());
  return tokens;
};

const parseSize = (value = '') => {
  const match = value.match(/(>=|<=|>|<)?\s*([\d.]+)\s*([a-zA-Z]*)/);
  if (!match) return null;
  const [, opRaw, numRaw, unitRaw] = match;
  const op = opRaw || '>=';
  const num = parseFloat(numRaw || '0');
  if (Number.isNaN(num)) return null;
  const unit = (unitRaw || 'b').toLowerCase();
  const multiplier = SIZE_UNITS[unit] || 1;
  return { op, bytes: Math.round(num * multiplier) };
};

export const clauseFromToken = (token = '') => {
  let raw = token;
  let negated = false;
  if (raw.startsWith('-') && raw.length > 1) {
    negated = true;
    raw = raw.slice(1);
  }

  const colonIndex = raw.indexOf(':');
  if (colonIndex === -1) {
    return { type: 'text', value: raw, negated };
  }

  const key = raw.slice(0, colonIndex).toLowerCase();
  const value = raw.slice(colonIndex + 1);

  switch (key) {
    case 'from':
    case 'to':
    case 'cc':
    case 'bcc':
    case 'subject':
      return { type: 'field', field: key, value, negated };
    case 'folder':
    case 'in':
      return { type: 'field', field: 'folder', value, negated };
    case 'label':
    case 'tag':
      return { type: 'field', field: 'label', value, negated };
    case 'is': {
      const lowered = value.toLowerCase();
      return { type: 'flag', flag: lowered, negated };
    }
    case 'has': {
      const lowered = value.toLowerCase();
      return { type: 'has', value: lowered, negated };
    }
    case 'before':
    case 'after':
    case 'on': {
      // A plain date is the user's own day: alone, it is read as midnight UTC.
      const ts = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value);
      if (!Number.isFinite(ts)) return { type: 'unknown', value: raw, negated };
      return { type: 'date', field: key, value: ts, negated };
    }
    case 'size':
    case 'larger':
    case 'smaller':
    case 'larger_than':
    case 'smaller_than': {
      const parsedSize = parseSize(value);
      if (!parsedSize) return { type: 'unknown', value: raw, negated };
      const op =
        key === 'smaller' || key === 'smaller_than'
          ? '<='
          : key === 'larger' || key === 'larger_than'
            ? '>='
            : parsedSize.op;
      return { type: 'size', op, bytes: parsedSize.bytes, negated };
    }
    default:
      return { type: 'text', value: raw, negated };
  }
};

// Between two terms with no operator. It binds last, so in
// "invoice OR receipt is:unread" the filter applies to both words.
const IMPLICIT_AND = ' ';

const precedence = (op) => {
  if (op === 'NOT') return 3;
  if (op === 'AND') return 2;
  if (op === 'OR') return 1;
  if (op === IMPLICIT_AND) return 0;
  return -1;
};

const toAst = (tokens = []) => {
  const output = [];
  const ops = [];
  let afterOperand = false;

  const pushOperator = (op) => {
    while (ops.length && precedence(ops[ops.length - 1]) >= precedence(op)) {
      output.push(ops.pop());
    }
    ops.push(op);
  };
  // An operator still waiting for its right side ("invoice OR" while typing)
  const dropUnfinished = () => {
    while (!afterOperand && ops.length && ops[ops.length - 1] !== '(') ops.pop();
  };
  const startOperand = () => {
    if (afterOperand) pushOperator(IMPLICIT_AND);
    afterOperand = false;
  };

  tokens.forEach((token) => {
    if (token === '(') {
      startOperand();
      ops.push(token);
      return;
    }
    if (token === ')') {
      dropUnfinished();
      while (ops.length && ops[ops.length - 1] !== '(') {
        output.push(ops.pop());
      }
      ops.pop(); // discard '('
      afterOperand = true;
      return;
    }

    const upper = token.toUpperCase();
    if (isOperator(upper)) {
      // NOT stands before its operand, so nothing is complete to its left
      if (upper === 'NOT') {
        startOperand();
        ops.push(upper);
      } else {
        pushOperator(upper);
        afterOperand = false;
      }
      return;
    }

    startOperand();
    output.push(clauseFromToken(token));
    afterOperand = true;
  });

  dropUnfinished();
  while (ops.length) {
    const op = ops.pop();
    if (op !== '(') output.push(op);
  }

  // Build AST from RPN
  const stack = [];
  output.forEach((item) => {
    if (typeof item === 'string') {
      const op = item === IMPLICIT_AND ? 'AND' : item;
      if (op === 'NOT') {
        const right = stack.pop();
        if (right) stack.push({ type: 'NOT', right });
      } else {
        const right = stack.pop();
        const left = stack.pop();
        // One side missing ("OR invoice"): the other stands alone
        if (left && right) stack.push({ type: op, left, right });
        else if (right) stack.push(right);
      }
    } else {
      stack.push({ type: 'CLAUSE', clause: item });
    }
  });

  return stack.pop() || null;
};

const matchesClause = (msg = {}, clause = {}) => {
  if (!clause) return true;
  const applyNegation = (result) => (clause.negated ? !result : result);

  switch (clause.type) {
    case 'text': {
      if (!clause.value) return true;
      const val = clause.value.toLowerCase();
      const subject = toLower(msg.subject);
      const from = toLower(msg.from);
      const snippet = toLower(msg.snippet || msg.preview || '');
      return applyNegation(subject.includes(val) || from.includes(val) || snippet.includes(val));
    }
    case 'field': {
      const value = toLower(clause.value);
      if (!value) return true;
      if (clause.field === 'from') {
        return applyNegation(toLower(msg.from).includes(value));
      }
      if (clause.field === 'to' || clause.field === 'cc' || clause.field === 'bcc') {
        const toVal = toLower(msg.to || '');
        const ccVal = toLower(msg.cc || '');
        const bccVal = toLower(msg.bcc || '');
        return applyNegation(
          toVal.includes(value) || ccVal.includes(value) || bccVal.includes(value),
        );
      }
      if (clause.field === 'subject') {
        return applyNegation(toLower(msg.subject).includes(value));
      }
      if (clause.field === 'folder') {
        const folder = toLower(msg.folder || msg.folder_path || msg.path || '');
        if (value === 'all' || value === 'anywhere') return applyNegation(true);
        return applyNegation(folder.includes(value));
      }
      if (clause.field === 'label') {
        const labels = (msg.labels || msg.labelIds || msg.label_ids || []).map((l) =>
          toLower(String(l)),
        );
        return applyNegation(labels.some((l) => l.includes(value)));
      }
      return true;
    }
    case 'flag': {
      const flag = (clause.flag || '').toLowerCase();
      if (flag === 'read') return applyNegation(!msg.is_unread);
      if (flag === 'unread') return applyNegation(Boolean(msg.is_unread));
      if (flag === 'starred' || flag === 'flagged') {
        const hasStar =
          msg.is_starred || (Array.isArray(msg.flags) && msg.flags.includes('\\Flagged'));
        return applyNegation(Boolean(hasStar));
      }
      if (flag === 'important' || flag === 'pinned') {
        const flags = Array.isArray(msg.flags) ? msg.flags.map((f) => toLower(f)) : [];
        return applyNegation(flags.includes('\\important') || flags.includes('important'));
      }
      if (flag === 'spam' || flag === 'junk') {
        const folder = toLower(msg.folder || '');
        return applyNegation(folder.includes('spam') || folder.includes('junk'));
      }
      if (flag === 'trash' || flag === 'deleted') {
        const folder = toLower(msg.folder || '');
        return applyNegation(folder.includes('trash') || folder.includes('deleted'));
      }
      return true;
    }
    case 'has': {
      const hasValue = (clause.value || '').toLowerCase();
      if (hasValue === 'attachment' || hasValue === 'attachments') {
        // Check both the flag and actual attachments array
        const hasAttachments =
          Boolean(msg.has_attachment) ||
          (Array.isArray(msg.attachments) && msg.attachments.length > 0);
        return applyNegation(hasAttachments);
      }
      return true;
    }
    case 'date': {
      const dateMs = msg.dateMs || msg.date || null;
      if (!dateMs) return applyNegation(false);
      const target = clause.value;
      if (clause.field === 'before') return applyNegation(dateMs < target);
      if (clause.field === 'after') return applyNegation(dateMs > target);
      if (clause.field === 'on') {
        const sameDay =
          new Date(dateMs).toDateString().toLowerCase() ===
          new Date(target).toDateString().toLowerCase();
        return applyNegation(sameDay);
      }
      return true;
    }
    case 'size': {
      const size =
        msg.size ||
        msg.Size ||
        msg.totalSize ||
        (Array.isArray(msg.attachments)
          ? msg.attachments.reduce((sum, att) => sum + (att.size || 0), 0)
          : 0);
      if (!size || Number.isNaN(size)) return applyNegation(false);
      if (clause.op === '>=') return applyNegation(size >= clause.bytes);
      if (clause.op === '<=') return applyNegation(size <= clause.bytes);
      if (clause.op === '>') return applyNegation(size > clause.bytes);
      if (clause.op === '<') return applyNegation(size < clause.bytes);
      return applyNegation(size >= clause.bytes);
    }
    default:
      return true;
  }
};

const evaluateAst = (ast, msg) => {
  if (!ast) return true;
  switch (ast.type) {
    case 'CLAUSE':
      return matchesClause(msg, ast.clause);
    case 'NOT':
      return !evaluateAst(ast.right, msg);
    case 'AND':
      return evaluateAst(ast.left, msg) && evaluateAst(ast.right, msg);
    case 'OR':
      return evaluateAst(ast.left, msg) || evaluateAst(ast.right, msg);
    default:
      return true;
  }
};

const isPositiveText = (clause) => clause.type === 'text' && !clause.negated;

const FLATTENED_FLAGS = ['read', 'unread', 'starred', 'flagged'];
const FOLDER_FLAGS = ['spam', 'junk', 'trash', 'deleted'];

// Clauses the flattened filters below cannot express. They are checked one by
// one (filters.clauses).
const needsOwnCheck = (clause) =>
  clause.negated ||
  (clause.type === 'date' && clause.field === 'on') ||
  (clause.type === 'flag' && !FLATTENED_FLAGS.includes(clause.flag));

/** The search text of a list of clauses, and their filters flattened. */
const collectClauses = (clauses, checked = needsOwnCheck) => {
  const filters = {
    from: [],
    to: [],
    cc: [],
    bcc: [],
    subject: [],
    folder: null,
    labels: [],
    isUnread: null,
    isStarred: null,
    hasAttachment: null,
    before: null,
    after: null,
    size: null,
    scope: null,
    hasBoolean: false,
    ast: null,
    clauses: clauses.filter(checked),
  };

  const textParts = [];

  clauses.forEach((clause) => {
    if (clause.negated) {
      return; // only in filters.clauses
    }
    if (clause.type === 'text') {
      textParts.push(clause.value);
      return;
    }
    if (clause.type === 'field') {
      const value = clause.value.toLowerCase();
      switch (clause.field) {
        case 'from':
          filters.from.push(value);
          break;
        case 'to':
        case 'cc':
        case 'bcc':
          filters.to.push(value);
          break;
        case 'subject':
          filters.subject.push(value);
          break;
        case 'folder':
          // The name as typed: folder names are case-sensitive on the server
          filters.scope = value === 'anywhere' ? 'all' : value;
          filters.folder = filters.scope === 'all' ? 'all' : clause.value;
          break;
        case 'label':
          filters.labels.push(value);
          break;
        default:
          break;
      }
    }
    if (clause.type === 'flag') {
      const flag = clause.flag;
      if (flag === 'unread') filters.isUnread = true;
      if (flag === 'read') filters.isUnread = false;
      if (flag === 'starred' || flag === 'flagged') filters.isStarred = true;
      // Names a folder, so the folder that is open cannot be the one searched
      if (FOLDER_FLAGS.includes(flag) && !filters.folder) {
        filters.folder = 'all';
        filters.scope = 'all';
      }
    }
    if (clause.type === 'has') {
      if (clause.value === 'attachment' || clause.value === 'attachments') {
        filters.hasAttachment = true;
      }
    }
    if (clause.type === 'date') {
      if (clause.field === 'before') filters.before = clause.value;
      if (clause.field === 'after') filters.after = clause.value;
    }
    if (clause.type === 'size') {
      filters.size = { op: clause.op, bytes: clause.bytes };
    }
  });

  // Nothing to read a message's row for: the index knows its words and folder
  const wordsOnly = clauses.every(
    (clause) => !clause.negated && (clause.type === 'text' || clause.field === 'folder'),
  );

  return { text: textParts.join(' ').trim(), filters, wordsOnly };
};

const MAX_BRANCHES = 8;

/**
 * The alternatives of a boolean query, each a list of clauses that must all
 * hold: "(a OR b) AND NOT c" gives [a, -c] and [b, -c]. Null past MAX_BRANCHES.
 */
const alternatives = (ast, negate = false) => {
  if (!ast) return [[]];
  if (ast.type === 'CLAUSE') {
    const { clause } = ast;
    return [[negate ? { ...clause, negated: !clause.negated } : clause]];
  }
  if (ast.type === 'NOT') return alternatives(ast.right, !negate);
  const left = alternatives(ast.left, negate);
  const right = left && alternatives(ast.right, negate);
  if (!left || !right) return null;
  const either = (ast.type === 'OR') !== negate;
  if ((either ? left.length + right.length : left.length * right.length) > MAX_BRANCHES) {
    return null;
  }
  return either ? [...left, ...right] : left.flatMap((l) => right.map((r) => [...l, ...r]));
};

/**
 * Parse a query. `branches` is what a search runs: one { text, filters,
 * wordsOnly } per alternative of the query (a single one without operators). `text` goes to
 * the index or the server, and applySearchFilters with the branch's filters
 * checks the rest. The words are left out of that check, since a match in the
 * body does not show in a list row.
 */
export function parseSearchQuery(raw = '') {
  const tokens = tokenize(raw || '');
  const isOperatorToken = (t) => isOperator(t.toUpperCase()) || t === '(' || t === ')';
  const hasBoolean = tokens.some(isOperatorToken);
  const ast = toAst(tokens);
  const { text, filters, wordsOnly } = collectClauses(
    tokens.filter((t) => !isOperatorToken(t)).map(clauseFromToken),
  );
  Object.assign(filters, { hasBoolean, ast });

  let branches = [{ text, filters, wordsOnly }];
  if (hasBoolean) {
    const parts = alternatives(ast);
    branches = parts
      ? parts.map((clauses) => collectClauses(clauses, (clause) => !isPositiveText(clause)))
      : // Too many alternatives to look up one by one: check every cached row
        [{ text: '', filters, wordsOnly: false }];
  }

  return { text, filters, ast, branches };
}

const dateOf = (msg) => {
  const ms = Number(msg?.dateMs || msg?.date) || Date.parse(msg?.date);
  return Number.isFinite(ms) ? ms : 0;
};

/** The newest `limit` matches: a cut in index order kept the oldest ones. */
export const newestMatches = (messages = [], limit = 200) =>
  messages.length > limit
    ? [...messages].sort((a, b) => dateOf(b) - dateOf(a)).slice(0, limit)
    : messages;

export function applySearchFilters(messages = [], filters = {}) {
  const {
    from = [],
    to = [],
    subject = [],
    labels = [],
    folder = null,
    isUnread = null,
    isStarred = null,
    hasAttachment = null,
    before = null,
    after = null,
    size = null,
    ast = null,
    hasBoolean = false,
    clauses = [],
  } = filters || {};

  const normalizedFolder = typeof folder === 'string' ? folder.toLowerCase() : null;
  const skipFolderFilter =
    !normalizedFolder || normalizedFolder === 'all' || normalizedFolder === 'anywhere';

  return (messages || []).filter((msg) => {
    if (!skipFolderFilter) {
      const msgFolder = toLower(msg.folder || msg.folder_path || '');
      if (msgFolder !== normalizedFolder) return false;
    }
    if (ast && hasBoolean) {
      return evaluateAst(ast, msg);
    }
    if (!clauses.every((clause) => matchesClause(msg, clause))) return false;

    if (isUnread === true && !msg.is_unread) return false;
    if (isUnread === false && msg.is_unread) return false;
    if (isStarred === true) {
      const starred =
        msg.is_starred || (Array.isArray(msg.flags) && msg.flags.includes('\\Flagged'));
      if (!starred) return false;
    }
    if (hasAttachment === true) {
      // Check both the flag and actual attachments array
      const msgHasAttachments =
        msg.has_attachment || (Array.isArray(msg.attachments) && msg.attachments.length > 0);
      if (!msgHasAttachments) return false;
    }

    if (before && msg.dateMs && msg.dateMs > before) return false;
    if (after && msg.dateMs && msg.dateMs < after) return false;

    if (size && size.bytes) {
      const msgSize =
        msg.size ||
        msg.Size ||
        msg.totalSize ||
        (Array.isArray(msg.attachments)
          ? msg.attachments.reduce((sum, att) => sum + (att.size || 0), 0)
          : 0);
      if (msgSize) {
        if (size.op === '>=' && !(msgSize >= size.bytes)) return false;
        if (size.op === '<=' && !(msgSize <= size.bytes)) return false;
        if (size.op === '>' && !(msgSize > size.bytes)) return false;
        if (size.op === '<' && !(msgSize < size.bytes)) return false;
      }
    }

    const fromStr = toLower(msg.from);
    if (from.length && !from.some((f) => fromStr.includes(f))) return false;

    const toStr = toLower(msg.to || '');
    const ccStr = toLower(msg.cc || '');
    const bccStr = toLower(msg.bcc || '');
    if (to.length && !to.some((t) => toStr.includes(t) || ccStr.includes(t) || bccStr.includes(t)))
      return false;

    const subjStr = toLower(msg.subject);
    if (subject.length && !subject.some((s) => subjStr.includes(s))) return false;

    if (labels.length) {
      const messageLabels = (msg.labels || msg.labelIds || msg.label_ids || []).map((l) =>
        toLower(String(l)),
      );
      if (!labels.some((lbl) => messageLabels.some((ml) => ml.includes(lbl)))) return false;
    }

    return true;
  });
}
