import { SignatureBindError } from './errors.js';
import type { Parameter } from './signature.js';

/**
 * The bound mapping, and the per call assembly of a positional argument list.
 *
 * The mapping is fixed once, at bind time. A call then does nothing but look
 * values up by parameter name and put them in the slot that name owns. No step
 * of the call path consults the order of the incoming object, which is the
 * point: `Object.values` turns a model's key order into positions, so for
 * `rename(src, dst)` an emitted `{ dst, src }` renames backwards with nothing
 * thrown, because two strings fit two string shaped positions.
 */

/** Sentinel for a slot that received nothing. Distinct from an explicit undefined. */
const ABSENT = Symbol('absent');

/** How one parameter gets its value on every call. */
export interface ParameterBinding {
  readonly name: string;
  readonly index: number;
  readonly rest: boolean;
  /** Schema property that fills this parameter, or null. */
  readonly property: string | null;
  readonly required: boolean;
  readonly hasSchemaDefault: boolean;
  readonly schemaDefault: unknown;
  readonly hasJsDefault: boolean;
  readonly jsDefaultSource: string | null;
  readonly injected: boolean;
  readonly injectedValue: unknown;
  /**
   * True when a schema default covers a parameter that also has one. The
   * schema default is materialised on every call so the parameter default
   * never fires, because the schema is what the model was shown.
   */
  readonly shadowsJsDefault: boolean;
  /** True when omitting the property leaves a real undefined in the slot. */
  readonly hole: boolean;
}

export type AnyFunction = (...args: any[]) => unknown;

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return `a ${typeof value}`;
}

function own(source: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(source, key);
}

/** JSON with sorted keys, so a fingerprint does not move when a schema is reformatted. */
export function stableJson(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(record[k])}`)
    .join(',')}}`;
}

/** Structural equality over JSON shaped values, used to compare two defaults. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((k) => own(right, k) && sameValue(left[k], right[k]));
}

export class BoundSignature<F extends AnyFunction> {
  constructor(
    readonly fn: F,
    readonly functionName: string,
    readonly parameters: readonly Parameter[],
    readonly bindings: readonly ParameterBinding[],
    readonly propertyNames: readonly string[],
    readonly requiredNames: readonly string[],
    readonly fingerprint: string,
    private readonly onUnknownArgument: 'error' | 'ignore',
    private readonly defaultThis: unknown,
  ) {}

  /** Parameters that receive a real undefined when their property is omitted. */
  get holes(): readonly string[] {
    return this.bindings.filter((b) => b.hole).map((b) => b.name);
  }

  /** Parameters whose own default is overridden by a schema default. */
  get shadowedDefaults(): readonly string[] {
    return this.bindings.filter((b) => b.shadowsJsDefault).map((b) => b.name);
  }

  /** Build the positional argument list for one validated arguments object. */
  argumentsFor(args: Record<string, unknown>): unknown[] {
    this.checkArguments(args);

    const slots: (unknown | typeof ABSENT)[] = [];
    let spread: unknown[] = [];
    for (const binding of this.bindings) {
      const resolved = this.resolve(binding, args);
      if (binding.rest) spread = this.spreadFor(binding, resolved);
      else slots.push(resolved);
    }

    // Trailing absences are dropped rather than sent as explicit undefined.
    // For a parameter with a default the two are identical, since a default
    // fires on undefined however it arrives. For a rest parameter they are
    // not: calling `log(level, ...lines)` as `log('warn', undefined)` gives
    // `lines === [undefined]`, a one entry array nobody asked for. An absence
    // in the middle still has to be sent, because positions cannot be skipped.
    if (spread.length === 0) {
      while (slots.length > 0 && slots[slots.length - 1] === ABSENT) slots.pop();
    }

    const values = slots.map((slot) => (slot === ABSENT ? undefined : slot));
    return spread.length === 0 ? values : [...values, ...spread];
  }

  /** Call the function with the bound arguments. */
  apply(args: Record<string, unknown>, thisArg?: unknown): ReturnType<F> {
    const target = this.fn as unknown as (...rest: unknown[]) => unknown;
    const receiver = thisArg === undefined ? this.defaultThis : thisArg;
    return target.apply(receiver, this.argumentsFor(args)) as ReturnType<F>;
  }

  /** A readable account of where every position gets its value. */
  explain(): string {
    const lines = [`${this.functionName} [${this.fingerprint}]`];
    for (const binding of this.bindings) {
      const label = binding.rest ? `...${binding.name}` : binding.name;
      lines.push(`  ${String(binding.index).padStart(2, ' ')}  ${label}  <- ${this.describe(binding)}`);
    }
    return lines.join('\n');
  }

  private describe(binding: ParameterBinding): string {
    if (binding.injected) return `injected value ${stableJson(binding.injectedValue)}`;
    if (binding.property === null) return `nothing, so the parameter default ${binding.jsDefaultSource} applies`;
    const notes = [binding.required ? 'required' : 'optional'];
    if (binding.hasSchemaDefault) notes.push(`schema default ${stableJson(binding.schemaDefault)}`);
    if (binding.shadowsJsDefault) notes.push(`shadows the parameter default ${binding.jsDefaultSource}`);
    else if (binding.hasJsDefault) notes.push(`falls back to the parameter default ${binding.jsDefaultSource}`);
    if (binding.hole) notes.push('undefined when omitted');
    if (binding.rest) notes.push('spread across the tail');
    return `property ${JSON.stringify(binding.property)} (${notes.join(', ')})`;
  }

  private checkArguments(args: Record<string, unknown>): void {
    if (Array.isArray(args)) {
      throw new SignatureBindError(
        `The arguments for ${this.functionName} were given as an array. An array binds by position, which is the mistake this module exists to prevent: two parameters of the same type transpose without anything being thrown. Pass the validated arguments object keyed by schema property name instead.`,
        'badArguments',
      );
    }
    if (args === null || typeof args !== 'object') {
      throw new SignatureBindError(
        `The arguments for ${this.functionName} were ${typeName(args)} rather than an object. There is no way to look up a property by name on that, so no position can be filled. Pass the parsed and validated arguments object.`,
        'badArguments',
      );
    }

    if (this.onUnknownArgument === 'error') {
      for (const key of Object.keys(args)) {
        if (this.propertyNames.includes(key)) continue;
        throw new SignatureBindError(
          `The arguments for ${this.functionName} carry the key ${JSON.stringify(key)}, which the schema does not declare. Dropping it silently would run a call that does less than the caller asked for, and a model that sends an undeclared key has usually misread the schema. Declare the property, remove the key, or pass onUnknownArgument: 'ignore' if extra keys are expected. The declared properties are: ${this.propertyNames.join(', ') || '(none)'}.`,
          'unknownArgument',
        );
      }
    }

    for (const required of this.requiredNames) {
      if (!own(args, required)) {
        throw new SignatureBindError(
          `Required property ${JSON.stringify(required)} is missing from the arguments for ${this.functionName}. Filling its position with undefined would call the function with a hole in the middle of the argument list. Validate the arguments against the schema before binding them.`,
          'missingRequired',
        );
      }
      if ((args as Record<string, unknown>)[required] === undefined) {
        throw new SignatureBindError(
          `Required property ${JSON.stringify(required)} of ${this.functionName} is present with the value undefined. undefined cannot come from JSON, and passing it on would fire the parameter default instead of the value the caller meant to send. Remove the key or give it a real value.`,
          'missingRequired',
        );
      }
    }
  }

  private resolve(binding: ParameterBinding, args: Record<string, unknown>): unknown | typeof ABSENT {
    if (binding.injected) return binding.injectedValue;
    // `undefined` counts as absent. JSON cannot express it, so it only arrives
    // from a JavaScript caller, and forwarding it would fire the parameter
    // default rather than the schema default: the exact divergence this module
    // resolves everywhere else.
    if (binding.property !== null && own(args, binding.property) && args[binding.property] !== undefined) {
      return args[binding.property];
    }
    if (binding.hasSchemaDefault) {
      // Cloned per call. Sharing one object across calls means a callee that
      // mutates its default leaks that mutation into every later call.
      return typeof binding.schemaDefault === 'object' && binding.schemaDefault !== null
        ? structuredClone(binding.schemaDefault)
        : binding.schemaDefault;
    }
    return ABSENT;
  }

  private spreadFor(binding: ParameterBinding, resolved: unknown | typeof ABSENT): unknown[] {
    if (resolved === ABSENT) return [];
    if (!Array.isArray(resolved)) {
      throw new SignatureBindError(
        `The rest parameter ...${binding.name} of ${this.functionName} was given ${typeName(resolved)} rather than an array. A rest parameter is spread across every remaining position, so a non array would arrive as a single argument and the function would see one item where it expects a list. Declare property ${JSON.stringify(binding.property ?? binding.name)} as type "array" in the schema and validate against it before binding.`,
        'restNotArray',
      );
    }
    return [...resolved];
  }
}
