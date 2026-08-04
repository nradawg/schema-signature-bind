import { describe, expect, it } from 'vitest';
import { SignatureBindError, parseParameters, readLiteral } from '../src/index.js';

/** The parameter list as a compact string, so expectations read like source. */
function shape(fn: Function): string {
  return parseParameters(fn)
    .parameters.map((p) => `${p.rest ? '...' : ''}${p.name}${p.hasDefault ? `=${p.defaultSource}` : ''}`)
    .join(', ');
}

describe('parameter recovery', () => {
  it('reads a function declaration', () => {
    expect(shape(function rename(src: string, dst: string) {
      return [src, dst];
    })).toBe('src, dst');
  });

  it('reads a parenthesised arrow', () => {
    expect(shape((a: number, b: number) => a + b)).toBe('a, b');
  });

  it('reads a bare identifier arrow, which has no parentheses to balance', () => {
    expect(shape((x: number) => x)).toBe('x');
  });

  it('reads an async function', () => {
    expect(shape(async function load(url: string) {
      return url;
    })).toBe('url');
  });

  it('reads a generator', () => {
    expect(shape(function* walk(root: string, depth: number) {
      yield [root, depth];
    })).toBe('root, depth');
  });

  it('reads method shorthand', () => {
    const holder = {
      subtract(a: number, b: number) {
        return a - b;
      },
    };
    expect(shape(holder.subtract)).toBe('a, b');
  });

  it('reads a function with no parameters', () => {
    expect(shape(function now() {
      return 1;
    })).toBe('');
  });

  it('reads a trailing comma without inventing a parameter', () => {
    // eslint-disable-next-line
    expect(shape(function pair(a: number, b: number,) {
      return a + b;
    })).toBe('a, b');
  });

  it('reads a rest parameter', () => {
    expect(shape(function log(level: string, ...lines: string[]) {
      return [level, lines];
    })).toBe('level, ...lines');
  });
});

describe('defaults that would break a split on commas', () => {
  it('keeps a comma inside a string default', () => {
    expect(shape(function join(items: string[], sep = ', ') {
      return items.join(sep);
    })).toBe('items, sep=", "');
  });

  it('keeps a comma inside an object default', () => {
    const parsed = parseParameters(function request(url: string, init = { method: 'GET', keepalive: true }) {
      return [url, init];
    });
    expect(parsed.parameters.map((p) => p.name)).toEqual(['url', 'init']);
  });

  it('keeps a comma inside an array default', () => {
    const parsed = parseParameters(function pick(from: string[], fallback = [1, 2, 3]) {
      return [from, fallback];
    });
    expect(parsed.parameters.map((p) => p.name)).toEqual(['from', 'fallback']);
  });

  it('keeps a comma inside a template literal default', () => {
    const parsed = parseParameters(function label(id: string, text = `${1},${2}`) {
      return [id, text];
    });
    expect(parsed.parameters.map((p) => p.name)).toEqual(['id', 'text']);
  });

  it('does not read the arrow of an arrow function default as a default assignment', () => {
    const parsed = parseParameters(function each(items: number[], map = (x: number) => x) {
      return items.map(map);
    });
    expect(parsed.parameters.map((p) => p.name)).toEqual(['items', 'map']);
    expect(parsed.parameters[1]?.hasDefault).toBe(true);
  });

  it('drops comments rather than folding them into a name', () => {
    const parsed = parseParameters(function annotated(/* the id */ id: string, /* the rest */ ...tail: number[]) {
      return [id, tail];
    });
    expect(parsed.parameters.map((p) => p.name)).toEqual(['id', 'tail']);
    expect(parsed.parameters[1]?.rest).toBe(true);
  });
});

describe('the parse predicts Function.length exactly', () => {
  it('predicts zero when the first parameter has a default', () => {
    const fn = function greet(greeting = 'hi', name = 'world') {
      return `${greeting} ${name}`;
    };
    expect(fn.length).toBe(0);
    expect(parseParameters(fn).impliedLength).toBe(0);
    expect(parseParameters(fn).parameters).toHaveLength(2);
  });

  it('predicts the count before a default that sits in the middle', () => {
    // `fn.length` is 1 here for a function that takes three arguments. Any
    // arity derived from it truncates the call.
    const fn = function move(a: number, b = 1, c?: number) {
      return [a, b, c];
    };
    expect(fn.length).toBe(1);
    expect(parseParameters(fn).impliedLength).toBe(1);
    expect(parseParameters(fn).parameters).toHaveLength(3);
  });

  it('predicts the count before a rest parameter', () => {
    const fn = function log(level: string, ...lines: string[]) {
      return [level, lines];
    };
    expect(fn.length).toBe(1);
    expect(parseParameters(fn).impliedLength).toBe(1);
  });
});

describe('shapes that cannot be read are refused', () => {
  it('refuses a native function', () => {
    expect(() => parseParameters(Math.max)).toThrow(/\[native code\]/);
  });

  it('refuses a bound function, whose source is also native', () => {
    function rename(src: string, dst: string) {
      return [src, dst];
    }
    expect(() => parseParameters(rename.bind(null))).toThrow(SignatureBindError);
  });

  it('refuses a class', () => {
    class Point {
      constructor(readonly x: number) {}
    }
    expect(() => parseParameters(Point)).toThrow(/cannot be called without new/);
  });

  it('refuses an object destructuring pattern', () => {
    const fn = function createUser({ email, name }: { email: string; name: string }) {
      return [email, name];
    };
    expect(() => parseParameters(fn)).toThrow(/destructuring pattern/);
  });

  it('refuses an array destructuring pattern', () => {
    const fn = function span([start, end]: [number, number]) {
      return end - start;
    };
    expect(() => parseParameters(fn)).toThrow(/destructuring pattern/);
  });

  it('refuses duplicate parameter names', () => {
    // Sloppy mode allows this, and a schema property named `a` could fill
    // either position.
    const fn = Function('a', 'a', 'return a;') as (a: unknown, b: unknown) => unknown;
    expect(() => parseParameters(fn)).toThrow(/more than once/);
  });

  it('names the error code on every refusal', () => {
    try {
      parseParameters(Math.min);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(SignatureBindError);
      expect((error as SignatureBindError).code).toBe('unreadableSource');
    }
  });
});

describe('reading a default expression without evaluating it', () => {
  it('reads JSON literals', () => {
    expect(readLiteral('1')).toEqual({ known: true, value: 1 });
    expect(readLiteral('-2.5')).toEqual({ known: true, value: -2.5 });
    expect(readLiteral('true')).toEqual({ known: true, value: true });
    expect(readLiteral('null')).toEqual({ known: true, value: null });
    expect(readLiteral('"a, b"')).toEqual({ known: true, value: 'a, b' });
    expect(readLiteral('[1,2]')).toEqual({ known: true, value: [1, 2] });
  });

  it('reads a single quoted string, the one common non JSON literal', () => {
    expect(readLiteral("'hi'")).toEqual({ known: true, value: 'hi' });
  });

  it('reports an expression as unknown rather than approximating it', () => {
    // Evaluating this text would run arbitrary source, so it is never run,
    // and an unknown default is never grounds for claiming a conflict.
    expect(readLiteral('Date.now()')).toEqual({ known: false });
    expect(readLiteral('{ a: 1 }')).toEqual({ known: false });
    expect(readLiteral('process.env.HOME')).toEqual({ known: false });
  });
});
