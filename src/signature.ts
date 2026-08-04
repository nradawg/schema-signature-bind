import { SignatureBindError } from './errors.js';

/**
 * Recovering the real parameter list of a function.
 *
 * `fn.length` is the only parameter information JavaScript exposes without
 * reading source, and it is not the parameter count: it stops at the first
 * parameter with a default or rest, so `move(a, b = 1, c)` reports 1 for a
 * function taking three arguments. So the names are parsed out of
 * `Function.prototype.toString`, the only place they live. That text is real
 * source, so a default can hold commas, parentheses, braces, quotes, template
 * literals, and comments, all of which defeat a `split(',')`. Hence the
 * scanner below. The parse is then checked against `fn.length` by the caller
 * rather than trusted, because a mapping built on a bad parse puts arguments
 * in positions nobody chose.
 */

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** A single positional parameter, in source order. */
export interface Parameter {
  readonly name: string;
  readonly index: number;
  readonly hasDefault: boolean;
  /** The default expression exactly as written, or null when there is none. */
  readonly defaultSource: string | null;
  readonly rest: boolean;
}

export interface ParsedSignature {
  /** `fn.name`, or `(anonymous)`. */
  readonly name: string;
  readonly parameters: readonly Parameter[];
  /** The value `fn.length` must have if this parse is correct. */
  readonly impliedLength: number;
}

function fail(message: string): never {
  throw new SignatureBindError(message, 'unreadableSource');
}

/** Index just past the closing quote of the string literal starting at `start`. */
function skipQuoted(source: string, start: number): number {
  const quote = source.charAt(start);
  let i = start + 1;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (ch === '\\') i += 2;
    else if (ch === quote) return i + 1;
    else i++;
  }
  return fail('A string literal inside the parameter list was never closed.');
}

/**
 * Index just past the closing backtick. A substitution is skipped as a nested
 * balanced region, because `` `${a}, ${b}` `` holds a comma that is not a
 * separator and an expression that can hold further strings and templates.
 */
function skipTemplate(source: string, start: number): number {
  let i = start + 1;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') return i + 1;
    if (ch === '$' && source.charAt(i + 1) === '{') {
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        const c = source.charAt(i);
        if (c === '\\') i += 2;
        else if (c === '"' || c === "'") i = skipQuoted(source, i);
        else if (c === '`') i = skipTemplate(source, i);
        else {
          if (c === '{') depth++;
          else if (c === '}') depth--;
          i++;
        }
      }
      continue;
    }
    i++;
  }
  return fail('A template literal inside the parameter list was never closed.');
}

/**
 * Split the parameter list opening at `open` into its top level segments.
 * Comments are dropped so that `x = 1 /* two *\/` compares as the literal 1.
 */
function readParameterList(source: string, open: number): string[] {
  const parts: string[] = [];
  let buffer = '';
  let depth = 0;
  let i = open;
  while (i < source.length) {
    const ch = source.charAt(i);
    if (ch === '/' && source.charAt(i + 1) === '/') {
      const newline = source.indexOf('\n', i);
      i = newline === -1 ? source.length : newline + 1;
      buffer += ' ';
    } else if (ch === '/' && source.charAt(i + 1) === '*') {
      const close = source.indexOf('*/', i + 2);
      if (close === -1) fail('A block comment inside the parameter list was never closed.');
      i = close + 2;
      buffer += ' ';
    } else if (ch === '"' || ch === "'" || ch === '`') {
      const end = ch === '`' ? skipTemplate(source, i) : skipQuoted(source, i);
      buffer += source.slice(i, end);
      i = end;
    } else if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      if (depth > 1) buffer += ch;
      i++;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) {
        parts.push(buffer);
        return parts;
      }
      buffer += ch;
      i++;
    } else if (ch === ',' && depth === 1) {
      parts.push(buffer);
      buffer = '';
      i++;
    } else {
      if (depth >= 1) buffer += ch;
      i++;
    }
  }
  return fail('The parameter list was never closed.');
}

/**
 * Offset of the `=` that introduces a default value, or -1.
 *
 * `=>`, `==`, `<=`, `>=`, and `!=` are skipped, because a default can be an
 * arrow function or a comparison, and reading the `=` of `cb = (x) => x` as
 * two assignments would split one parameter into two.
 */
function findDefaultAssign(text: string): number {
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === '"' || ch === "'") i = skipQuoted(text, i);
    else if (ch === '`') i = skipTemplate(text, i);
    else if (ch === '(' || ch === '[' || ch === '{') (depth++, i++);
    else if (ch === ')' || ch === ']' || ch === '}') (depth--, i++);
    else if (ch === '=' && depth === 0) {
      const next = text.charAt(i + 1);
      const previous = text.charAt(i - 1);
      if (next !== '=' && next !== '>' && previous !== '=' && previous !== '!' && previous !== '<' && previous !== '>') {
        return i;
      }
      i += next === '=' ? 2 : 1;
    } else i++;
  }
  return -1;
}

/** Parse the parameter list of `fn`, refusing anything that cannot be named. */
export function parseParameters(fn: Function): ParsedSignature {
  const name = fn.name === '' ? '(anonymous)' : fn.name;
  const source = Function.prototype.toString.call(fn).trim();

  if (/\{\s*\[native code\]\s*\}$/.test(source)) {
    throw new SignatureBindError(
      `The source of ${name} reports [native code], so its parameter names cannot be recovered. This is what built ins, functions returned by Function.prototype.bind, and some host objects look like. Binding by position without names would be a guess, so it is refused. Wrap the call in a plain function whose parameters you name yourself and bind that instead.`,
      'unreadableSource',
    );
  }
  if (/^class[\s{]/.test(source)) {
    throw new SignatureBindError(
      `bindSignature was given the class ${name} rather than a function. A class cannot be called without new, so a positional binding onto it would throw on the first call. Bind a factory function such as (a, b) => new ${name}(a, b) instead.`,
      'unreadableSource',
    );
  }

  let cursor = 0;
  const asyncPrefix = /^async\s+/.exec(source);
  if (asyncPrefix) cursor = asyncPrefix[0].length;

  // `x => x` has no parentheses at all, so there is nothing to balance. It is
  // the one shape that has to be recognised by pattern.
  const bareArrow = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*=>/.exec(source.slice(cursor));
  if (bareArrow) {
    const only = bareArrow[1] as string;
    return {
      name,
      parameters: [{ name: only, index: 0, hasDefault: false, defaultSource: null, rest: false }],
      impliedLength: 1,
    };
  }

  const open = source.indexOf('(', cursor);
  if (open === -1) {
    return fail(
      `No parameter list could be found in the source of ${name}. Only ordinary functions, arrow functions, and method shorthand are understood. Bind a plain function that forwards to this one.`,
    );
  }

  // Everything before the opening parenthesis must be a function header and
  // nothing else. Accepting an arbitrary prefix is how a scanner ends up
  // reading some other parenthesis in the source as the parameter list.
  const head = source.slice(cursor, open);
  if (!/^(function\b\s*)?(\*\s*)?(get\s+|set\s+)?([A-Za-z_$][A-Za-z0-9_$]*|\[[^\]]*\])?\s*$/.test(head)) {
    return fail(
      `The text before the parameter list of ${name} is ${JSON.stringify(head.trim())}, which is not a function header this module understands. Rather than guess which parenthesis opens the parameter list, binding is refused. Bind a plain function that forwards to this one.`,
    );
  }

  const parameters: Parameter[] = [];
  for (const raw of readParameterList(source, open)) {
    const text = raw.trim();
    if (text === '') continue; // `()` yields one empty segment, `(a,)` a trailing one.

    const rest = text.startsWith('...');
    const body = rest ? text.slice(3).trim() : text;
    const assign = findDefaultAssign(body);
    const declared = assign === -1 ? body : body.slice(0, assign).trim();
    const defaultSource = assign === -1 ? null : body.slice(assign + 1).trim();

    if (declared.startsWith('{') || declared.startsWith('[')) {
      throw new SignatureBindError(
        `Parameter ${parameters.length} of ${name} is the destructuring pattern ${JSON.stringify(declared)}. This module maps each schema property onto one named position, and a pattern has no single name to map onto. A function that takes one destructured options object also does not have the argument ordering hazard this module exists to prevent, so call it directly with the validated arguments object. If you want the checks anyway, declare the parameter as a plain name and destructure inside the body.`,
        'destructuredParameter',
      );
    }
    if (!IDENTIFIER.test(declared) || (rest && defaultSource !== null)) {
      return fail(
        `Parameter ${parameters.length} of ${name} reads as ${JSON.stringify(text)}, which is not a plain parameter name. A mapping built from an unparsed parameter list would place arguments in positions nobody chose. Bind a plain function that forwards to this one.`,
      );
    }

    parameters.push({
      name: declared,
      index: parameters.length,
      hasDefault: defaultSource !== null,
      defaultSource,
      rest,
    });
  }

  const duplicate = parameters.find((p, i) => parameters.findIndex((q) => q.name === p.name) !== i);
  if (duplicate) {
    return fail(
      `Parameter name ${JSON.stringify(duplicate.name)} appears more than once in ${name}. A schema property with that name could fill either position, and picking one would be a guess. Give the parameters distinct names.`,
    );
  }

  const firstOptional = parameters.findIndex((p) => p.hasDefault || p.rest);
  return { name, parameters, impliedLength: firstOptional === -1 ? parameters.length : firstOptional };
}

/**
 * Read a default expression as a value, without evaluating it.
 *
 * `eval` is not an option: the text is arbitrary source and running it would
 * execute whatever the author wrote. So only literals are read and anything
 * else is reported unknown rather than approximated. That distinction decides
 * whether a disagreement between a parameter default and a schema default can
 * be proven, and only a proven one is worth refusing over.
 */
export function readLiteral(source: string): { known: true; value: unknown } | { known: false } {
  const text = source.trim();
  if (text === 'undefined') return { known: true, value: undefined };
  try {
    return { known: true, value: JSON.parse(text) as unknown };
  } catch {
    // Single quoted strings are the one non JSON literal common enough to
    // convert, and only when the conversion is unambiguous.
    if (/^'[^'\\"]*'$/.test(text)) return { known: true, value: text.slice(1, -1) };
    return { known: false };
  }
}
