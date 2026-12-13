/**
 * schema-signature-bind: put validated tool arguments in the positions a real
 * function actually has, and refuse every mapping that cannot be proven.
 *
 * The obvious implementation is one line:
 *
 *   fn(...Object.values(args))
 *
 * It passes every test written with a hand made arguments object, because a
 * hand written literal happens to be in signature order. A model is under no
 * such obligation. Asked to rename a file it may emit `{ dst, src }`, which
 * that line turns into `rename('b.txt', 'a.txt')`. Two strings fit two string
 * shaped positions, nothing throws, no validator objects (the arguments really
 * are valid against the schema), and the rename runs backwards.
 *
 * Iterating the schema's property order instead is better and still wrong. The
 * schema's order is not the signature's order, a parameter default fires on
 * `undefined` however that undefined arrives (so an omitted optional runs the
 * function's default rather than the one the model was shown in the schema),
 * and `fn.length` is not the parameter count but the number of parameters
 * before the first default or rest, so `move(a, b = 1, c)` reports 1 and any
 * argument list sliced to it is truncated silently.
 *
 * So this module binds by NAME onto the parsed parameter list, materialises
 * schema defaults so parameter defaults cannot shadow them, checks its own
 * parse against `fn.length` before trusting it, and hashes the finished
 * mapping so a later edit to either side is a test failure rather than a
 * production incident.
 */

import { createHash } from 'node:crypto';
import { BoundSignature, sameValue, stableJson, type AnyFunction, type ParameterBinding } from './bind.js';
import { SignatureBindError } from './errors.js';
import { parseParameters, readLiteral, type Parameter } from './signature.js';

export { SignatureBindError, type BindErrorCode } from './errors.js';
export { parseParameters, readLiteral, type Parameter, type ParsedSignature } from './signature.js';
export { BoundSignature, type AnyFunction, type ParameterBinding } from './bind.js';

/** One property of a tool's JSON Schema. Only `default` is read here. */
export interface SchemaProperty {
  readonly default?: unknown;
  readonly [keyword: string]: unknown;
}

/** The object schema a tool declares for its arguments. */
export interface ObjectSchema {
  readonly type?: string;
  readonly properties?: Readonly<Record<string, SchemaProperty>>;
  readonly required?: readonly string[];
  readonly [keyword: string]: unknown;
}

export interface BindOptions {
  /**
   * Values the caller supplies rather than the model: a request context, a
   * tenant id, an authenticated user. An injected parameter must not also be a
   * schema property, because then two sources would claim one position.
   */
  readonly inject?: Readonly<Record<string, unknown>>;
  /**
   * Fingerprint this binding is expected to have. Recording one in a test is
   * how a reordered signature becomes a failure when it is introduced rather
   * than the first time a model calls the tool.
   */
  readonly expectFingerprint?: string;
  /** `'error'` (the default) refuses a proven default conflict, `'preferSchema'` accepts it. */
  readonly onDefaultConflict?: 'error' | 'preferSchema';
  /** What to do when a call carries a key the schema does not declare. */
  readonly onUnknownArgument?: 'error' | 'ignore';
  /** `this` for calls made through `apply`. */
  readonly thisArg?: unknown;
}

const has = (target: object, key: string): boolean => Object.prototype.hasOwnProperty.call(target, key);

function bad(message: string): never {
  throw new SignatureBindError(message, 'badSchema');
}

function normalise(
  schema: ObjectSchema,
  functionName: string,
): { properties: Record<string, SchemaProperty>; required: string[] } {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    bad(
      `The schema for ${functionName} is not an object. A positional binding is built from the property names of an object schema, and there are none to read here. Pass the tool's argument schema, the one with "type": "object" and a "properties" map.`,
    );
  }
  if (schema.type !== undefined && schema.type !== 'object') {
    bad(
      `The schema for ${functionName} declares "type": ${JSON.stringify(schema.type)}. Arguments arrive as a named object, so only an object schema can say which name fills which parameter. Wrap the value in an object schema with one property per parameter.`,
    );
  }

  const raw = schema.properties;
  if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
    bad(
      `The "properties" entry of the schema for ${functionName} is not an object. Without a property map there is no name to bind any parameter to. Give it an object whose keys are the argument names.`,
    );
  }
  const properties: Record<string, SchemaProperty> = { ...(raw ?? {}) };

  const requiredRaw = schema.required ?? [];
  if (!Array.isArray(requiredRaw) || requiredRaw.some((entry) => typeof entry !== 'string')) {
    bad(
      `The "required" entry of the schema for ${functionName} is not an array of property names. Required properties decide which positions may be left empty, so an unreadable list would make every call a guess. Give it an array of strings, or leave it out entirely.`,
    );
  }
  const required = [...requiredRaw];
  for (const name of required) {
    if (!has(properties, name)) {
      bad(
        `The schema for ${functionName} lists ${JSON.stringify(name)} as required but never declares it under "properties". A required property with no declaration has no default and no type, so nothing can be said about the position it would fill. Declare the property or drop it from "required".`,
      );
    }
  }
  return { properties, required };
}

/**
 * The fingerprint covers everything that changes where a value lands and
 * nothing that does not. Parameter order is in, because swapping
 * `rename(src, dst)` to `rename(dst, src)` is the change this module exists to
 * catch and the schema alone cannot see it. Schema property order is out: it
 * never affects the mapping, so letting a reformatted schema break the check
 * would train people to update the expected value without reading the diff.
 */
function fingerprintOf(
  functionName: string,
  parameters: readonly Parameter[],
  properties: Record<string, SchemaProperty>,
  required: readonly string[],
  injectKeys: readonly string[],
): string {
  const params = parameters.map(
    (p) => `${p.index}:${p.name}:${p.rest ? 'rest' : p.hasDefault ? 'default' : 'plain'}`,
  );
  const props = Object.keys(properties)
    .sort()
    .map((key) => {
      const property = properties[key] as SchemaProperty;
      const flag = required.includes(key) ? 'required' : 'optional';
      const fallback = has(property, 'default') ? `default=${stableJson(property.default)}` : 'nodefault';
      return `${key}:${flag}:${fallback}`;
    });
  const canonical = [
    `function=${functionName}`,
    `parameters=[${params.join('|')}]`,
    `properties=[${props.join('|')}]`,
    `inject=[${[...injectKeys].sort().join('|')}]`,
  ].join('\n');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/**
 * Bind a tool schema onto a function signature.
 *
 * Everything decidable once is decided here, so a call is a lookup rather than
 * a negotiation, and a mapping that cannot be built fails at startup instead
 * of on whichever request first omits an optional.
 */
export function bindSignature<F extends AnyFunction>(
  fn: F,
  schema: ObjectSchema,
  options: BindOptions = {},
): BoundSignature<F> {
  if (typeof fn !== 'function') {
    throw new SignatureBindError(
      `bindSignature was given ${fn === null ? 'null' : typeof fn} rather than a function. There is no parameter list to bind against, so no property can be given a position. Pass the function you intend to call.`,
      'notAFunction',
    );
  }

  const parsed = parseParameters(fn);
  const { name, parameters } = parsed;

  // The parse is checked, not trusted. `fn.length` is the count of parameters
  // before the first default or rest parameter, which this parse predicts
  // exactly. A disagreement means the source was not what it looked like:
  // transpiled, minified into an `arguments` shuffle, or wrapped by something
  // that redefined `length`. Continuing would place arguments in positions
  // nobody chose, so it stops here instead.
  if (parsed.impliedLength !== fn.length) {
    throw new SignatureBindError(
      `Parsing the source of ${name} produced ${parameters.length} parameter(s) (${parameters.map((p) => p.name).join(', ') || 'none'}), which implies a Function.length of ${parsed.impliedLength}, but ${name}.length is ${fn.length}. The two disagree, so the parsed parameter order cannot be trusted, and a binding built on it would place arguments in the wrong positions without throwing. This usually means the function was transpiled, minified, or wrapped by something that redefines length. Bind a hand written wrapper whose parameter names and order you control.`,
      'arityMismatch',
    );
  }

  const { properties, required } = normalise(schema, name);
  const inject = options.inject ?? {};
  const injectKeys = Object.keys(inject);
  const parameterNames = parameters.map((p) => p.name);

  for (const key of Object.keys(properties)) {
    if (parameterNames.includes(key)) continue;
    throw new SignatureBindError(
      `Schema property ${JSON.stringify(key)} matches no parameter of ${name}. Its value would have to be dropped or guessed into a position, and a model that sends it is expecting neither. The parameters of ${name} are: ${parameterNames.join(', ') || '(none)'}. Rename the property to match one of them, or remove it from the schema.`,
      'unknownProperty',
    );
  }

  for (const key of injectKeys) {
    if (!parameterNames.includes(key)) {
      throw new SignatureBindError(
        `inject names ${JSON.stringify(key)}, which is not a parameter of ${name}. An injected value with no position cannot reach the call, so the call would quietly run without it. The parameters of ${name} are: ${parameterNames.join(', ') || '(none)'}.`,
        'injection',
      );
    }
    if (has(properties, key)) {
      throw new SignatureBindError(
        `Parameter ${JSON.stringify(key)} of ${name} is both a schema property and an injected value. Two sources claim one position, and picking either one silently is how a model ends up able to override a value the caller meant to control. Remove the property from the schema if the caller owns it, or drop the injection if the model does.`,
        'injection',
      );
    }
  }

  const onDefaultConflict = options.onDefaultConflict ?? 'error';
  const bindings: ParameterBinding[] = [];

  for (const parameter of parameters) {
    const isProperty = has(properties, parameter.name);
    const property = isProperty ? (properties[parameter.name] as SchemaProperty) : null;
    const injected = has(inject, parameter.name);
    const hasSchemaDefault = property !== null && has(property, 'default');
    const schemaDefault = hasSchemaDefault ? property.default : undefined;
    const isRequired = required.includes(parameter.name);

    if (!isProperty && !injected && !parameter.hasDefault && !parameter.rest) {
      throw new SignatureBindError(
        `Parameter ${JSON.stringify(parameter.name)} at position ${parameter.index} of ${name} has no schema property, no injected value, and no default of its own. Every call would put undefined in that position, and a function that is never given one of its arguments is almost never the intent. Add a matching property to the schema, give the parameter a default, or supply it through inject.`,
        'unboundParameter',
      );
    }

    if (hasSchemaDefault && typeof schemaDefault === 'object' && schemaDefault !== null) {
      // Checked once here so the per call copy cannot throw halfway through
      // assembling an argument list.
      try {
        structuredClone(schemaDefault);
      } catch {
        bad(
          `The schema default for ${JSON.stringify(parameter.name)} of ${name} cannot be copied. Defaults are copied on every call so a callee that mutates one does not leak that mutation into later calls, and a value holding a function, a symbol, or a class instance cannot be copied. Use a default that JSON can represent.`,
        );
      }
    }

    // Both sides declaring a default is not itself ambiguous: the schema
    // default is materialised on every omitted call, so the parameter default
    // never runs and the outcome is not in doubt. What is worth refusing over
    // is a pair that provably differ, because then the schema is describing a
    // function that does not exist.
    const shadowsJsDefault = hasSchemaDefault && parameter.hasDefault;
    if (shadowsJsDefault && onDefaultConflict === 'error') {
      const literal = readLiteral(parameter.defaultSource ?? '');
      if (literal.known && !sameValue(literal.value, schemaDefault)) {
        throw new SignatureBindError(
          `Parameter ${JSON.stringify(parameter.name)} of ${name} defaults to ${parameter.defaultSource} in the function, while the schema declares a default of ${stableJson(schemaDefault)}. The model was shown the schema, so it plans around ${stableJson(schemaDefault)}, and the schema is therefore describing behaviour the function does not have. Make the two agree, remove one of them, or pass onDefaultConflict: 'preferSchema' to accept that the schema default wins on every omitted call.`,
          'defaultConflict',
        );
      }
    }

    if (parameter.rest && injected && !Array.isArray(inject[parameter.name])) {
      throw new SignatureBindError(
        `inject gives the rest parameter ...${parameter.name} of ${name} a value that is not an array. A rest parameter is spread across the remaining positions, so a single value would arrive as one argument rather than a list. Inject an array, even an empty one.`,
        'injection',
      );
    }

    bindings.push({
      name: parameter.name,
      index: parameter.index,
      rest: parameter.rest,
      property: isProperty ? parameter.name : null,
      required: isRequired,
      hasSchemaDefault,
      schemaDefault,
      hasJsDefault: parameter.hasDefault,
      jsDefaultSource: parameter.defaultSource,
      injected,
      injectedValue: injected ? inject[parameter.name] : undefined,
      shadowsJsDefault,
      hole: isProperty && !isRequired && !hasSchemaDefault && !parameter.hasDefault && !parameter.rest,
    });
  }

  const fingerprint = fingerprintOf(name, parameters, properties, required, injectKeys);
  if (options.expectFingerprint !== undefined && options.expectFingerprint !== fingerprint) {
    throw new SignatureBindError(
      `The binding for ${name} fingerprints as ${fingerprint}, but ${options.expectFingerprint} was expected. Something that decides where a value lands has changed: a parameter was renamed, reordered, added, or removed, or a schema property changed its name, its required flag, or its default. Read the diff, confirm the new mapping is the one you want, then record ${fingerprint} as the expected value.`,
      'fingerprintMismatch',
    );
  }

  return new BoundSignature(
    fn,
    name,
    parameters,
    bindings,
    Object.keys(properties),
    required,
    fingerprint,
    options.onUnknownArgument ?? 'error',
    options.thisArg,
  );
}

export { applyToolCall, bindTool, toolCall, toolSchema, type ToolCall, type ToolFormat, type ToolSchema } from './providers.js';
