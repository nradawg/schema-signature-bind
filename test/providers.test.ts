import { describe, expect, it } from 'vitest';
import { SignatureBindError, applyToolCall, bindSignature, bindTool, toolCall, toolSchema } from '../src/index.js';

function rename(src: string, dst: string, overwrite = true): string {
  return `${src} -> ${dst} (${overwrite})`;
}

const schema = {
  type: 'object',
  properties: { src: { type: 'string' }, dst: { type: 'string' }, overwrite: { type: 'boolean', default: true } },
  required: ['src', 'dst'],
};

const definitions = {
  anthropic: { name: 'rename', description: 'Rename a file', input_schema: schema },
  'openai-chat': { type: 'function', function: { name: 'rename', description: 'Rename a file', parameters: schema } },
  'openai-responses': { type: 'function', name: 'rename', description: 'Rename a file', parameters: schema, strict: false },
  mcp: { name: 'rename', title: 'Rename', inputSchema: schema },
} as const;

const args = { dst: 'b.txt', src: 'a.txt' };
const calls = {
  anthropic: { type: 'tool_use', id: 'toolu_01', name: 'rename', input: args },
  'openai-chat': { id: 'call_1', type: 'function', function: { name: 'rename', arguments: JSON.stringify(args) } },
  'openai-responses': { type: 'function_call', id: 'fc_1', call_id: 'call_2', name: 'rename', arguments: JSON.stringify(args) },
  mcp: { name: 'rename', arguments: args },
} as const;

const code = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SignatureBindError);
    return (error as SignatureBindError).code;
  }
  return 'did not throw';
};

describe('toolSchema', () => {
  for (const [format, definition] of Object.entries(definitions)) {
    it(`reads a ${format} tool definition`, () => {
      expect(toolSchema(definition)).toEqual({ name: 'rename', schema, format });
    });

    it(`binds a ${format} definition to the same fingerprint as the bare schema`, () => {
      expect(bindTool(rename, definition).fingerprint).toBe(bindSignature(rename, schema).fingerprint);
    });
  }

  it('treats a missing schema as a tool with no arguments', () => {
    expect(toolSchema({ type: 'function', function: { name: 'ping' } }).schema).toEqual({ type: 'object', properties: {} });
    expect(bindTool(() => 'pong', { type: 'function', name: 'ping' }).apply({})).toBe('pong');
  });

  it('refuses a server tool, a non object, and a non object schema', () => {
    expect(code(() => toolSchema({ type: 'web_search_20250305', name: 'web_search' }))).toBe('badSchema');
    expect(code(() => toolSchema(null))).toBe('badSchema');
    expect(code(() => toolSchema([definitions.anthropic]))).toBe('badSchema');
    expect(code(() => toolSchema({ name: 'rename', input_schema: 'object' }))).toBe('badSchema');
  });

  it('passes bind options through', () => {
    expect(code(() => bindTool(rename, definitions.mcp, { expectFingerprint: 'nope' }))).toBe('fingerprintMismatch');
  });
});

describe('toolCall', () => {
  const ids = { anthropic: 'toolu_01', 'openai-chat': 'call_1', 'openai-responses': 'call_2', mcp: undefined };

  for (const [format, call] of Object.entries(calls)) {
    it(`reads a ${format} tool call`, () => {
      expect(toolCall(call)).toEqual({ name: 'rename', args, id: ids[format as keyof typeof ids], format });
    });

    it(`applies a ${format} tool call by name, not key order`, () => {
      const bound = bindTool(rename, definitions[format as keyof typeof definitions]);
      expect(applyToolCall(bound, call, { expectName: 'rename' })).toBe('a.txt -> b.txt (true)');
    });
  }

  it('reads empty and missing arguments as no arguments', () => {
    expect(toolCall({ type: 'function_call', call_id: 'c', name: 'ping', arguments: '' }).args).toEqual({});
    expect(toolCall({ function: { name: 'ping', arguments: '{}' } }).args).toEqual({});
    expect(toolCall({ type: 'tool_use', id: 't', name: 'ping' }).args).toEqual({});
  });

  it('refuses truncated JSON without calling anything', () => {
    let ran = false;
    const bound = bindSignature((src: string, dst: string, overwrite = true) => { ran = true; return src + dst + overwrite; }, schema);
    const cut = { id: 'call_1', type: 'function', function: { name: 'rename', arguments: '{"dst":"b.txt","sr' } };
    expect(code(() => applyToolCall(bound, cut))).toBe('badArguments');
    expect(ran).toBe(false);
  });

  it('refuses arguments that are not an object', () => {
    expect(code(() => toolCall({ function: { name: 'rename', arguments: '["a.txt","b.txt"]' } }))).toBe('badArguments');
    expect(code(() => toolCall({ type: 'tool_use', name: 'rename', input: 'a.txt' }))).toBe('badArguments');
  });

  it('refuses things that are not tool calls', () => {
    expect(code(() => toolCall({ type: 'text', text: 'hello' }))).toBe('badArguments');
    expect(code(() => toolCall({ type: 'tool_result', tool_use_id: 'toolu_01', content: 'ok' }))).toBe('badArguments');
    expect(code(() => toolCall(undefined))).toBe('badArguments');
  });

  it('refuses a call addressed to another tool', () => {
    const bound = bindTool(rename, definitions.anthropic);
    expect(code(() => applyToolCall(bound, { ...calls.anthropic, name: 'copy' }, { expectName: 'rename' }))).toBe('badArguments');
  });

  it('still reports a missing required argument from the binding', () => {
    const bound = bindTool(rename, definitions.anthropic);
    expect(code(() => applyToolCall(bound, { type: 'tool_use', id: 't', name: 'rename', input: { src: 'a.txt' } }))).toBe('missingRequired');
  });
});
