# schema-signature-bind

Put validated tool arguments in the positions a real function actually has, and refuse every mapping that cannot be proven.

```ts
import { bindSignature } from 'schema-signature-bind';

function rename(src: string, dst: string, overwrite = true) { /* ... */ }

const bound = bindSignature(rename, {
  type: 'object',
  properties: {
    src: { type: 'string' },
    dst: { type: 'string' },
    overwrite: { type: 'boolean', default: true },
  },
  required: ['src', 'dst'],
});

bound.fingerprint;                          // '6b803b78d308d9e3'
bound.apply({ dst: 'b.txt', src: 'a.txt' }); // rename('a.txt', 'b.txt', true)
```

The arguments object is read by name. Its key order never reaches the call.

## The one line version renames your files backwards

Every tool runner needs to turn a validated arguments object into a call. The obvious way to do it is one line:

```ts
fn(...Object.values(args));
```

It passes every test you write, because a hand written arguments literal happens to be in signature order. A model is under no such obligation. Asked to rename a file it may emit `{ dst: 'b.txt', src: 'a.txt' }`, which that line turns into:

```ts
rename('b.txt', 'a.txt');
```

Nothing throws. No validator objects, because the arguments really are valid against the schema: two strings where two strings were required. The types line up, the call succeeds, and the rename runs in reverse. The failure is invisible at every layer that could have caught it, and it is only visible at all if someone looks at the filesystem afterwards.

Same shape, same silence, for `transfer(from, to)`, `copy(source, target)`, `swap(a, b)`, `divide(numerator, denominator)`. Any two adjacent parameters of the same type are a transposition waiting for a model to emit its keys in a different order than you did.

## Ordering by the schema instead is better and still wrong

The next implementation walks the schema's properties and builds a positional list from those:

```ts
const ordered = Object.keys(schema.properties).map((key) => args[key]);
fn(...ordered.slice(0, fn.length));
```

This fixes the model's key order and introduces three new bugs.

**The schema's order is not the signature's order.** They are two separate pieces of text maintained by hand. Nothing checks them against each other, and reordering the properties in a schema is the kind of edit that looks cosmetic in review.

**`fn.length` is not the parameter count.** It is specified as the number of parameters before the first one that has a default or is a rest parameter. So:

```ts
function move(a, b = 1, c) {}
move.length;  // 1
```

Three parameters, and the arity says one. `slice(0, fn.length)` then calls `move(a)`, and `b` and `c` arrive as their defaults or as `undefined`. There is no error, because passing too few arguments is legal JavaScript.

**Passing `undefined` for an omitted optional runs the wrong default.** A parameter default fires on `undefined` however that `undefined` arrives, so an explicit one is indistinguishable from an omission:

```ts
function join(items, sep = ' | ') { return items.join(sep); }

// schema says: sep, type string, default ", "
join(['a', 'b'], undefined);  // 'a | b'
```

The model was shown `", "`. It reads the schema, decides the default is fine, omits the key, and gets `" | "`. Both defaults are perfectly reasonable in isolation. Together they are a lie the schema tells about the function, and no layer between them is looking.

## What this module does instead

**It binds by name onto the parsed parameter list.** The names come from `Function.prototype.toString`, which is the only place they exist. That text is real source, so a default value can contain commas, parentheses, braces, quotes, template literals, and comments, all of which defeat a `split(',')`. The scanner tracks nesting, string state, template substitutions, and comment state for that reason. A call is then a lookup: no step of the call path ever consults the order of the incoming object.

**It checks its own parse before trusting it.** `fn.length` is useless as an arity, but it is an excellent witness: the parse predicts it exactly, since it is the count of parameters before the first default or rest. If the prediction misses, the source was not what it looked like, and binding stops:

```
Parsing the source of applyDiscount produced 2 parameter(s) (a, b), which implies a
Function.length of 2, but applyDiscount.length is 5. The two disagree, so the parsed
parameter order cannot be trusted, and a binding built on it would place arguments in
the wrong positions without throwing. This usually means the function was transpiled,
minified, or wrapped by something that redefines length. Bind a hand written wrapper
whose parameter names and order you control.
```

**It materialises schema defaults so parameter defaults cannot shadow them.** When a property is omitted and the schema declares a default, that default is passed explicitly, so the function's own default never runs. The outcome then matches what the model was shown. When the schema declares no default, the slot is dropped from the end of the argument list rather than filled with `undefined`, so the function's default fires the way its author intended.

**It refuses a pair of defaults that provably disagree.** Reading a default expression means reading source text, and `eval` is not an option, so only literals are read. `sep = ", "` is a literal and can be compared. `at = Date.now()` is not, and is reported as unknown rather than approximated. A conflict is only raised when it can be proven:

```
Parameter "sep" of join defaults to " | " in the function, while the schema declares a
default of ", ". The model was shown the schema, so it plans around ", ", and the schema
is therefore describing behaviour the function does not have. Make the two agree, remove
one of them, or pass onDefaultConflict: 'preferSchema' to accept that the schema default
wins on every omitted call.
```

**It spreads rest parameters and refuses to pad them.** `log(level, ...lines)` with `lines` omitted gets `['warn']`, not `['warn', undefined]`. The second one gives the function `lines === [undefined]`, a one entry array nobody asked for, and a logger that prints a blank line on every call that passed no lines.

**It refuses what it cannot name.** A destructuring pattern has no single name to map a property onto. A native or bound function reports `[native code]` and has no names at all. A class cannot be called without `new`. Two parameters with the same name could each take the property. Every one of those is a refusal with a stated remedy, not a best effort.

## Fingerprints

`bound.fingerprint` is a hash of everything that decides where a value lands: the function name, the ordered parameter names and their kinds, and the schema's properties with their required flags and defaults. Record it in a test and a reordered signature becomes a failure the moment it is introduced:

```ts
bindSignature(rename, schema, { expectFingerprint: '6b803b78d308d9e3' });
```

Schema property order is deliberately excluded from the hash, because it never affects the mapping. A fingerprint that moved when someone alphabetised a schema would train people to paste the new value without reading the diff, which is the only failure mode the check exists to prevent.

`bound.explain()` prints the mapping the fingerprint covers:

```
rename [6b803b78d308d9e3]
   0  src  <- property "src" (required)
   1  dst  <- property "dst" (required)
   2  overwrite  <- property "overwrite" (optional, schema default true, shadows the parameter default true)
```

## Provider tool definitions and tool calls

The schema and the arguments do not have to be copied out by hand. `bindTool` reads the argument schema from the tool definition you already send to the provider, and `applyToolCall` reads the arguments from the call the provider sends back:

```ts
import { bindTool, applyToolCall } from 'schema-signature-bind';

const tool = { name: 'rename', description: 'Rename a file', input_schema: schema }; // Anthropic
const bound = bindTool(rename, tool);

for (const block of response.content) {
  if (block.type === 'tool_use') applyToolCall(bound, block, { expectName: tool.name });
}
```

| | Tool definition | Tool call |
| --- | --- | --- |
| Anthropic Messages | `{ name, input_schema }` | `{ type: 'tool_use', id, name, input }` |
| OpenAI Chat Completions | `{ type: 'function', function: { name, parameters } }` | `{ id, function: { name, arguments: '<json>' } }` |
| OpenAI Responses | `{ type: 'function', name, parameters }` | `{ type: 'function_call', call_id, name, arguments: '<json>' }` |
| MCP | `tools/list` entry `{ name, inputSchema }` | `tools/call` params `{ name, arguments }` |

`toolSchema(tool)` and `toolCall(call)` return the normalised `{ name, schema }` and `{ name, args, id }` if you want to route by name yourself. OpenAI sends arguments as a JSON string; one that does not parse (usually a response cut off by the token limit) is refused with `badArguments` and nothing is called. A call whose name differs from `expectName` is refused too. Any other shape is refused rather than guessed at.

## Injection

Parameters the model must not control are supplied by the caller and left out of the schema:

```ts
const bound = bindSignature(transfer, schema, { inject: { tenantId: currentTenant } });
```

An injected parameter that is also a schema property is refused, because two sources would claim one position and whichever won silently would decide whether a model can overwrite a tenant id.

## Known limitations

**This is not a validator.** It checks presence, unknown keys, and that a rest parameter received an array. It does not check types, formats, enums, or anything else the schema declares. Validate with a real JSON Schema validator first, then bind the result. A string that should have been a number will be passed through to the correct position without complaint.

**Parsing source is a heuristic with a witness, not a guarantee.** The `fn.length` cross check catches the mis-parses that matter, and every shape the scanner does not model is refused rather than guessed at. It is still parsing. A regular expression literal in a default value (`sep = /,/`) is not modelled and will either be refused or parsed into a name that no schema property matches. If you need certainty, bind a hand written wrapper.

**Bundlers and minifiers rename parameters.** Minified output usually still parses, and the names it produces (`a`, `b`, `c`) will not match your schema, so the binding is refused with an `unknownProperty` error rather than silently mapped. That is the intended outcome, but it means a binding that works in development can fail at startup in a minified build. Bind against unminified source, or mark the bound functions as reserved.

**Destructured parameters are not supported.** `function createUser({ name, email })` is refused. A function that takes one options object does not have the ordering hazard this module exists to prevent, so call it directly with the validated arguments object.

**Defaults are copied with `structuredClone` on every call.** That keeps a callee from leaking a mutation into later calls, and it means a default holding a function, a symbol, or a class instance is refused at bind time. Use defaults that JSON can represent.

**A `this` bound method is a separate concern.** `apply` takes a receiver, and `thisArg` sets a standing one, but a method extracted from an object still needs one supplied. Binding `obj.method` without a `thisArg` will fail at call time in exactly the way it would anywhere else.

## Test

```bash
npm install
npm test   # 112 tests: key order, arity, defaults, rest spreading, malformed input, provider shapes
```

The tests include the naive implementations as functions, so each one is shown producing the wrong answer on the same input the bound version gets right.

## License

MIT
