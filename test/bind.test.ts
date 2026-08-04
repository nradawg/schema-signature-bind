import { describe, expect, it } from 'vitest';
import { SignatureBindError, bindSignature, type ObjectSchema } from '../src/index.js';

// ---------------------------------------------------------------------------
// The functions under test, and the two naive binders they defeat.
// ---------------------------------------------------------------------------

function rename(src: string, dst: string): string {
  return `${src} -> ${dst}`;
}

const renameSchema: ObjectSchema = {
  type: 'object',
  properties: { src: { type: 'string' }, dst: { type: 'string' } },
  required: ['src', 'dst'],
};

/** What most tool runners do. Correct only when the caller's key order is lucky. */
function byValueOrder(fn: Function, args: Record<string, unknown>): unknown {
  return (fn as (...rest: unknown[]) => unknown)(...Object.values(args));
}

/** The improved version: schema order, sliced to the reported arity. */
function bySchemaOrderAndLength(fn: Function, schema: ObjectSchema, args: Record<string, unknown>): unknown {
  const ordered = Object.keys(schema.properties ?? {}).map((key) => args[key]);
  return (fn as (...rest: unknown[]) => unknown)(...ordered.slice(0, fn.length));
}

// ---------------------------------------------------------------------------
// Key order
// ---------------------------------------------------------------------------

describe('the arguments object is read by name, never by order', () => {
  it('renames the right way round when the model emits dst first', () => {
    const bound = bindSignature(rename, renameSchema);
    expect(bound.apply({ dst: 'b.txt', src: 'a.txt' })).toBe('a.txt -> b.txt');
  });

  it('the naive Object.values binder renames backwards on the same input', () => {
    // Two strings fit two string shaped positions, so nothing throws and no
    // validator objects. The rename simply runs in reverse.
    expect(byValueOrder(rename, { dst: 'b.txt', src: 'a.txt' })).toBe('b.txt -> a.txt');
  });

  it('gives the same argument list for every permutation of the same arguments', () => {
    const bound = bindSignature(rename, renameSchema);
    const permutations: Record<string, unknown>[] = [
      { src: 'a', dst: 'b' },
      { dst: 'b', src: 'a' },
    ];
    for (const args of permutations) {
      expect(bound.argumentsFor(args)).toEqual(['a', 'b']);
    }
  });

  it('holds for three same typed parameters in all six orders', () => {
    function place(top: string, middle: string, bottom: string): string {
      return `${top}/${middle}/${bottom}`;
    }
    const bound = bindSignature(place, {
      type: 'object',
      properties: { top: {}, middle: {}, bottom: {} },
      required: ['top', 'middle', 'bottom'],
    });
    const orders: [string, string, string][] = [
      ['top', 'middle', 'bottom'],
      ['top', 'bottom', 'middle'],
      ['middle', 'top', 'bottom'],
      ['middle', 'bottom', 'top'],
      ['bottom', 'top', 'middle'],
      ['bottom', 'middle', 'top'],
    ];
    for (const order of orders) {
      const args: Record<string, unknown> = {};
      for (const key of order) args[key] = key.charAt(0);
      expect(bound.apply(args)).toBe('t/m/b');
    }
  });

  it('does not care that the schema lists properties in a different order than the signature', () => {
    const reversedSchema: ObjectSchema = {
      type: 'object',
      properties: { dst: { type: 'string' }, src: { type: 'string' } },
      required: ['src', 'dst'],
    };
    const bound = bindSignature(rename, reversedSchema);
    expect(bound.apply({ src: 'a.txt', dst: 'b.txt' })).toBe('a.txt -> b.txt');
    expect(bySchemaOrderAndLength(rename, reversedSchema, { src: 'a.txt', dst: 'b.txt' })).toBe(
      'b.txt -> a.txt',
    );
  });

  it('ignores inherited properties, so a polluted prototype cannot fill a position', () => {
    const args = Object.create({ src: 'from-the-prototype' }) as Record<string, unknown>;
    args.dst = 'b.txt';
    const bound = bindSignature(rename, renameSchema);
    expect(() => bound.apply(args)).toThrow(/Required property "src" is missing/);
  });
});

// ---------------------------------------------------------------------------
// Arity
// ---------------------------------------------------------------------------

describe('arity comes from the parse, not from Function.length', () => {
  function move(a: number, b = 1, c?: number): unknown[] {
    return [a, b, c];
  }
  const moveSchema: ObjectSchema = {
    type: 'object',
    properties: { a: {}, b: {}, c: {} },
    required: ['a', 'b', 'c'],
  };

  it('passes all three arguments even though move.length is 1', () => {
    expect(move.length).toBe(1);
    const bound = bindSignature(move, moveSchema);
    expect(bound.argumentsFor({ a: 1, b: 2, c: 3 })).toEqual([1, 2, 3]);
  });

  it('the naive binder that slices to fn.length drops the last two', () => {
    expect(bySchemaOrderAndLength(move, moveSchema, { a: 1, b: 2, c: 3 })).toEqual([1, 1, undefined]);
  });

  it('refuses to bind when the parse and Function.length disagree', () => {
    // A decorator that redefines `length` is the usual cause. The parse might
    // still be right, but it can no longer be proven, so it is not used.
    function wrapped(a: number, b: number): number {
      return a + b;
    }
    Object.defineProperty(wrapped, 'length', { value: 5 });
    expect(() =>
      bindSignature(wrapped, { type: 'object', properties: { a: {}, b: {} }, required: ['a', 'b'] }),
    ).toThrow(/disagree/);
  });

  it('reports arityMismatch as the code for that refusal', () => {
    function wrapped(a: number): number {
      return a;
    }
    Object.defineProperty(wrapped, 'length', { value: 0 });
    try {
      bindSignature(wrapped, { type: 'object', properties: { a: {} }, required: ['a'] });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as SignatureBindError).code).toBe('arityMismatch');
    }
  });

  it('refuses a transpiled function whose parameters became arguments lookups', () => {
    // Nothing here can be bound by name, and the schema property has nowhere
    // to go, so the mismatch surfaces instead of a call with no arguments.
    const transpiled = Function(
      'return function pad() { var width = arguments.length > 0 ? arguments[0] : 2; return width; };',
    )() as (width?: number) => number;
    expect(() => bindSignature(transpiled, { type: 'object', properties: { width: {} } })).toThrow(
      /matches no parameter/,
    );
  });
});

// ---------------------------------------------------------------------------
// Omitted optionals and defaults
// ---------------------------------------------------------------------------

describe('an omitted optional does not silently take the parameter default', () => {
  function joinWith(items: string[], sep = ' | '): string {
    return items.join(sep);
  }
  const joinSchema: ObjectSchema = {
    type: 'object',
    properties: { items: { type: 'array' }, sep: { type: 'string', default: ', ' } },
    required: ['items'],
  };

  it('refuses a binding whose two defaults provably disagree', () => {
    expect(() => bindSignature(joinWith, joinSchema)).toThrow(/defaults to " \| " in the function/);
  });

  it('reports defaultConflict as the code', () => {
    try {
      bindSignature(joinWith, joinSchema);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as SignatureBindError).code).toBe('defaultConflict');
    }
  });

  it('materialises the schema default once the caller accepts that it wins', () => {
    const bound = bindSignature(joinWith, joinSchema, { onDefaultConflict: 'preferSchema' });
    expect(bound.apply({ items: ['a', 'b'] })).toBe('a, b');
    expect(bound.shadowedDefaults).toEqual(['sep']);
  });

  it('the naive binder runs the parameter default instead, which the model never saw', () => {
    // Passing undefined explicitly is the same as omitting: a parameter
    // default fires on undefined however it arrives.
    expect(joinWith(['a', 'b'], undefined)).toBe('a | b');
  });

  it('accepts two defaults that agree', () => {
    function agree(items: string[], sep = ', '): string {
      return items.join(sep);
    }
    const bound = bindSignature(agree, joinSchema);
    expect(bound.apply({ items: ['a', 'b'] })).toBe('a, b');
    expect(bound.shadowedDefaults).toEqual(['sep']);
  });

  it('does not claim a conflict when the parameter default is an expression it cannot read', () => {
    let called = 0;
    function stamp(message: string, at = ++called): string {
      return `${message}@${at}`;
    }
    const bound = bindSignature(stamp, {
      type: 'object',
      properties: { message: {}, at: { default: 0 } },
      required: ['message'],
    });
    expect(bound.apply({ message: 'hi' })).toBe('hi@0');
    expect(called).toBe(0);
  });

  it('lets the parameter default fire when the schema declares none', () => {
    function greet(name: string, greeting = 'hello'): string {
      return `${greeting} ${name}`;
    }
    const bound = bindSignature(greet, {
      type: 'object',
      properties: { name: {}, greeting: {} },
      required: ['name'],
    });
    expect(bound.argumentsFor({ name: 'nick' })).toEqual(['nick']);
    expect(bound.apply({ name: 'nick' })).toBe('hello nick');
  });

  it('treats a property present with the value undefined as absent', () => {
    function greet(name: string, greeting: string): string {
      return `${greeting} ${name}`;
    }
    const bound = bindSignature(greet, {
      type: 'object',
      properties: { name: {}, greeting: { default: 'hi' } },
      required: ['name'],
    });
    expect(bound.apply({ name: 'nick', greeting: undefined })).toBe('hi nick');
  });

  it('fills an interior hole explicitly and trims a trailing one', () => {
    function tag(name: string, color?: string, weight?: number): unknown[] {
      return [name, color, weight];
    }
    const bound = bindSignature(tag, {
      type: 'object',
      properties: { name: {}, color: {}, weight: {} },
      required: ['name'],
    });
    expect(bound.argumentsFor({ name: 'a', weight: 3 })).toEqual(['a', undefined, 3]);
    expect(bound.argumentsFor({ name: 'a' })).toEqual(['a']);
    expect(bound.holes).toEqual(['color', 'weight']);
  });

  it('copies an object default so one call cannot mutate the next', () => {
    function collect(into: string[], item: string): string[] {
      into.push(item);
      return into;
    }
    const bound = bindSignature(collect, {
      type: 'object',
      properties: { into: { type: 'array', default: [] }, item: {} },
      required: ['item'],
    });
    expect(bound.apply({ item: 'a' })).toEqual(['a']);
    expect(bound.apply({ item: 'b' })).toEqual(['b']);
  });

  it('refuses a schema default that cannot be copied', () => {
    function run(task: () => void = () => {}): void {
      task();
    }
    expect(() =>
      bindSignature(run, { type: 'object', properties: { task: { default: { go: () => {} } } } }),
    ).toThrow(/cannot be copied/);
  });
});

// ---------------------------------------------------------------------------
// Rest parameters
// ---------------------------------------------------------------------------

describe('rest parameters are spread, not passed as one value', () => {
  function log(level: string, ...lines: string[]): string {
    return `${level}:${lines.length}:${lines.join(',')}`;
  }
  const logSchema: ObjectSchema = {
    type: 'object',
    properties: { level: {}, lines: { type: 'array' } },
    required: ['level'],
  };

  it('spreads the array across the tail', () => {
    const bound = bindSignature(log, logSchema);
    expect(bound.argumentsFor({ level: 'warn', lines: ['a', 'b'] })).toEqual(['warn', 'a', 'b']);
    expect(bound.apply({ level: 'warn', lines: ['a', 'b'] })).toBe('warn:2:a,b');
  });

  it('passes nothing at all when the array is omitted', () => {
    const bound = bindSignature(log, logSchema);
    expect(bound.argumentsFor({ level: 'warn' })).toEqual(['warn']);
    expect(bound.apply({ level: 'warn' })).toBe('warn:0:');
  });

  it('the naive binder that pads with undefined creates a one entry array', () => {
    expect(log('warn', ...([undefined] as unknown as string[]))).toBe('warn:1:');
  });

  it('refuses a rest parameter given a single value', () => {
    const bound = bindSignature(log, logSchema);
    expect(() => bound.apply({ level: 'warn', lines: 'a' })).toThrow(/rather than an array/);
  });

  it('fills every earlier position explicitly when the tail is spread', () => {
    function report(title: string, subtitle?: string, ...notes: string[]): unknown[] {
      return [title, subtitle, notes];
    }
    const bound = bindSignature(report, {
      type: 'object',
      properties: { title: {}, subtitle: {}, notes: { type: 'array' } },
      required: ['title'],
    });
    expect(bound.argumentsFor({ title: 't', notes: ['n'] })).toEqual(['t', undefined, 'n']);
  });
});

// ---------------------------------------------------------------------------
// Reconciling the schema with the signature
// ---------------------------------------------------------------------------

describe('the schema and the signature must account for each other', () => {
  it('refuses a schema property that matches no parameter', () => {
    expect(() =>
      bindSignature(rename, {
        type: 'object',
        properties: { src: {}, dest: {} },
        required: ['src', 'dest'],
      }),
    ).toThrow(/matches no parameter of rename/);
  });

  it('lists the real parameter names in that error, so the fix is obvious', () => {
    try {
      bindSignature(rename, { type: 'object', properties: { src: {}, dest: {} } });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as Error).message).toContain('src, dst');
    }
  });

  it('refuses a parameter that nothing can ever fill', () => {
    expect(() =>
      bindSignature(rename, { type: 'object', properties: { src: {} }, required: ['src'] }),
    ).toThrow(/has no schema property, no injected value, and no default/);
  });

  it('accepts a parameter left out of the schema when it has its own default', () => {
    function page(query: string, limit = 20): unknown[] {
      return [query, limit];
    }
    const bound = bindSignature(page, { type: 'object', properties: { query: {} }, required: ['query'] });
    expect(bound.apply({ query: 'a' })).toEqual(['a', 20]);
  });

  it('refuses a non object schema', () => {
    expect(() => bindSignature(rename, { type: 'string' } as ObjectSchema)).toThrow(/"type": "string"/);
  });

  it('refuses a required name that is never declared', () => {
    expect(() =>
      bindSignature(rename, { type: 'object', properties: { src: {}, dst: {} }, required: ['src', 'mode'] }),
    ).toThrow(/never declares it under "properties"/);
  });

  it('refuses something that is not a function', () => {
    try {
      bindSignature('rename' as unknown as () => void, { type: 'object', properties: {} });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as SignatureBindError).code).toBe('notAFunction');
    }
  });

  it('binds a function with no parameters at all', () => {
    function ping(): string {
      return 'pong';
    }
    const bound = bindSignature(ping, { type: 'object', properties: {} });
    expect(bound.argumentsFor({})).toEqual([]);
    expect(bound.apply({})).toBe('pong');
  });
});

// ---------------------------------------------------------------------------
// Injection
// ---------------------------------------------------------------------------

describe('injected values fill positions the model must not control', () => {
  function transfer(tenantId: string, amount: number, to: string): string {
    return `${tenantId}:${amount}:${to}`;
  }

  it('fills the injected position and leaves the rest to the schema', () => {
    const bound = bindSignature(transfer, {
      type: 'object',
      properties: { amount: {}, to: {} },
      required: ['amount', 'to'],
    }, { inject: { tenantId: 'acme' } });
    expect(bound.apply({ to: 'x', amount: 5 })).toBe('acme:5:x');
  });

  it('refuses an injection that the schema also claims', () => {
    expect(() =>
      bindSignature(transfer, {
        type: 'object',
        properties: { tenantId: {}, amount: {}, to: {} },
        required: ['amount', 'to'],
      }, { inject: { tenantId: 'acme' } }),
    ).toThrow(/Two sources claim one position/);
  });

  it('refuses an injection that names no parameter', () => {
    expect(() =>
      bindSignature(transfer, {
        type: 'object',
        properties: { amount: {}, to: {} },
        required: ['amount', 'to'],
      }, { inject: { tenantId: 'acme', traceId: 'zz' } }),
    ).toThrow(/inject names "traceId"/);
  });

  it('refuses a non array injected into a rest parameter', () => {
    function log(level: string, ...lines: string[]): unknown[] {
      return [level, lines];
    }
    expect(() =>
      bindSignature(log, { type: 'object', properties: { level: {} }, required: ['level'] }, {
        inject: { lines: 'one' },
      }),
    ).toThrow(/not an array/);
  });

  it('an argument key cannot reach an injected position', () => {
    const bound = bindSignature(transfer, {
      type: 'object',
      properties: { amount: {}, to: {} },
      required: ['amount', 'to'],
    }, { inject: { tenantId: 'acme' } });
    expect(() => bound.apply({ amount: 5, to: 'x', tenantId: 'attacker' })).toThrow(
      /the schema does not declare/,
    );
  });
});

// ---------------------------------------------------------------------------
// Per call argument checks
// ---------------------------------------------------------------------------

describe('the arguments object itself is checked', () => {
  const bound = bindSignature(rename, renameSchema);

  it('refuses an array', () => {
    expect(() => bound.apply(['a.txt', 'b.txt'] as unknown as Record<string, unknown>)).toThrow(
      /binds by position/,
    );
  });

  it('refuses null', () => {
    expect(() => bound.apply(null as unknown as Record<string, unknown>)).toThrow(/rather than an object/);
  });

  it('refuses a string', () => {
    expect(() => bound.apply('src' as unknown as Record<string, unknown>)).toThrow(/rather than an object/);
  });

  it('refuses a missing required property', () => {
    expect(() => bound.apply({ src: 'a.txt' })).toThrow(/Required property "dst" is missing/);
  });

  it('refuses a required property present with the value undefined', () => {
    try {
      bound.apply({ src: 'a.txt', dst: undefined });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as Error).message).toContain('present with the value undefined');
      expect((error as SignatureBindError).code).toBe('missingRequired');
    }
  });

  it('refuses an undeclared key, including one smuggled in as __proto__', () => {
    const args = JSON.parse('{"src":"a.txt","dst":"b.txt","__proto__":{"polluted":true}}') as Record<
      string,
      unknown
    >;
    expect(() => bound.apply(args)).toThrow(/carry the key "__proto__"/);
  });

  it('drops an undeclared key when the caller asks for that', () => {
    const lenient = bindSignature(rename, renameSchema, { onUnknownArgument: 'ignore' });
    expect(lenient.apply({ src: 'a.txt', dst: 'b.txt', note: 'extra' })).toBe('a.txt -> b.txt');
  });

  it('accepts a null value for an optional property without treating it as absent', () => {
    function tag(name: string, color?: string | null): unknown[] {
      return [name, color];
    }
    const tagged = bindSignature(tag, {
      type: 'object',
      properties: { name: {}, color: { default: 'red' } },
      required: ['name'],
    });
    expect(tagged.argumentsFor({ name: 'a', color: null })).toEqual(['a', null]);
  });

  it('passes a this value through apply', () => {
    const counter = {
      total: 0,
      add(this: { total: number }, n: number): number {
        this.total += n;
        return this.total;
      },
    };
    const bound2 = bindSignature(counter.add, { type: 'object', properties: { n: {} }, required: ['n'] }, {
      thisArg: counter,
    });
    expect(bound2.apply({ n: 5 })).toBe(5);
    expect(counter.total).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// Fingerprint
// ---------------------------------------------------------------------------

describe('the fingerprint proves the mapping has not moved', () => {
  it('is stable across a reordered properties map', () => {
    const a = bindSignature(rename, renameSchema).fingerprint;
    const b = bindSignature(rename, {
      type: 'object',
      properties: { dst: { type: 'string' }, src: { type: 'string' } },
      required: ['dst', 'src'],
    }).fingerprint;
    expect(b).toBe(a);
  });

  it('changes when the parameters are swapped, which the schema alone cannot see', () => {
    function renameReversed(dst: string, src: string): string {
      return `${src} -> ${dst}`;
    }
    const before = bindSignature(rename, renameSchema).fingerprint;
    const after = bindSignature(renameReversed, renameSchema).fingerprint;
    expect(after).not.toBe(before);
  });

  it('changes when a property stops being required', () => {
    const before = bindSignature(rename, renameSchema).fingerprint;
    function renameLoose(src: string, dst = 'copy'): string {
      return `${src} -> ${dst}`;
    }
    const after = bindSignature(renameLoose, {
      type: 'object',
      properties: { src: {}, dst: {} },
      required: ['src'],
    }).fingerprint;
    expect(after).not.toBe(before);
  });

  it('changes when a schema default changes value', () => {
    function page(query: string, limit: number): unknown[] {
      return [query, limit];
    }
    const before = bindSignature(page, {
      type: 'object',
      properties: { query: {}, limit: { default: 20 } },
      required: ['query'],
    }).fingerprint;
    const after = bindSignature(page, {
      type: 'object',
      properties: { query: {}, limit: { default: 50 } },
      required: ['query'],
    }).fingerprint;
    expect(after).not.toBe(before);
  });

  it('changes when a parameter is added', () => {
    function renameWithMode(src: string, dst: string, mode = 'safe'): string {
      return `${src} -> ${dst} (${mode})`;
    }
    expect(bindSignature(renameWithMode, renameSchema).fingerprint).not.toBe(
      bindSignature(rename, renameSchema).fingerprint,
    );
  });

  it('accepts a matching expected fingerprint', () => {
    const expected = bindSignature(rename, renameSchema).fingerprint;
    expect(() => bindSignature(rename, renameSchema, { expectFingerprint: expected })).not.toThrow();
  });

  it('refuses a stale expected fingerprint and names the new one', () => {
    const actual = bindSignature(rename, renameSchema).fingerprint;
    try {
      bindSignature(rename, renameSchema, { expectFingerprint: '0000000000000000' });
      expect.unreachable('should have thrown');
    } catch (error) {
      expect((error as SignatureBindError).code).toBe('fingerprintMismatch');
      expect((error as Error).message).toContain(actual);
    }
  });

  it('is sixteen hex characters', () => {
    expect(bindSignature(rename, renameSchema).fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });
});

// ---------------------------------------------------------------------------
// explain
// ---------------------------------------------------------------------------

describe('explain', () => {
  it('names the source of every position', () => {
    function page(query: string, limit = 20, cursor?: string): unknown[] {
      return [query, limit, cursor];
    }
    const bound = bindSignature(page, {
      type: 'object',
      properties: { query: {}, limit: { default: 20 }, cursor: {} },
      required: ['query'],
    });
    const text = bound.explain();
    expect(text).toContain('page [');
    expect(text).toContain('0  query  <- property "query" (required)');
    expect(text).toContain('shadows the parameter default 20');
    expect(text).toContain('undefined when omitted');
  });

  it('describes an injected position and a rest tail', () => {
    function audit(actor: string, action: string, ...details: string[]): unknown[] {
      return [actor, action, details];
    }
    const bound = bindSignature(audit, {
      type: 'object',
      properties: { action: {}, details: { type: 'array' } },
      required: ['action'],
    }, { inject: { actor: 'system' } });
    const text = bound.explain();
    expect(text).toContain('injected value "system"');
    expect(text).toContain('...details');
    expect(text).toContain('spread across the tail');
  });
});
