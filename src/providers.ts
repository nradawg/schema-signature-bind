/**
 * Adapters from the shapes a real agent setup holds onto the two things this
 * module needs: an object schema to bind against, and a named arguments object
 * to apply.
 *
 * Tool definitions read here:
 *   Anthropic Messages      { name, input_schema }
 *   OpenAI Chat Completions { type: 'function', function: { name, parameters } }
 *   OpenAI Responses        { type: 'function', name, parameters }
 *   MCP tools/list entry    { name, inputSchema }
 *
 * Tool calls read here:
 *   Anthropic tool_use block       { type: 'tool_use', id, name, input }
 *   OpenAI Chat tool call          { id, type: 'function', function: { name, arguments: '<json>' } }
 *   OpenAI Responses function_call { type: 'function_call', call_id, name, arguments: '<json>' }
 *   MCP tools/call params          { name, arguments }
 *
 * Nothing is guessed. A shape that matches none of these is refused with the
 * same error class the rest of the module uses.
 */

import type { AnyFunction, BoundSignature } from './bind.js';
import { SignatureBindError } from './errors.js';
import { bindSignature, type BindOptions, type ObjectSchema } from './index.js';

export type ToolFormat = 'anthropic' | 'openai-chat' | 'openai-responses' | 'mcp';

export interface ToolSchema {
  readonly name: string;
  readonly schema: ObjectSchema;
  readonly format: ToolFormat;
}

export interface ToolCall {
  readonly name: string;
  readonly args: Record<string, unknown>;
  /** The id a tool result must echo back: `id`, or `call_id` for the Responses API. */
  readonly id?: string;
  readonly format: ToolFormat;
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** A tool with no arguments may omit its schema; that is an empty object schema, not an error. */
function schemaOrEmpty(value: unknown, where: string): ObjectSchema {
  if (value === undefined || value === null) return { type: 'object', properties: {} };
  if (!isObject(value)) {
    throw new SignatureBindError(
      `The ${where} of this tool definition is not an object. It has to be the JSON Schema for the tool's arguments, because its property names are what get bound to parameters.`,
      'badSchema',
    );
  }
  return value as ObjectSchema;
}

/** Read the name and argument schema out of an Anthropic, OpenAI, or MCP tool definition. */
export function toolSchema(tool: unknown): ToolSchema {
  if (isObject(tool)) {
    const fn = tool.function;
    if (isObject(fn) && typeof fn.name === 'string') {
      return { name: fn.name, schema: schemaOrEmpty(fn.parameters, '"function.parameters"'), format: 'openai-chat' };
    }
    if (typeof tool.name === 'string') {
      if ('input_schema' in tool) {
        return { name: tool.name, schema: schemaOrEmpty(tool.input_schema, '"input_schema"'), format: 'anthropic' };
      }
      if ('inputSchema' in tool) {
        return { name: tool.name, schema: schemaOrEmpty(tool.inputSchema, '"inputSchema"'), format: 'mcp' };
      }
      if (tool.type === 'function') {
        return { name: tool.name, schema: schemaOrEmpty(tool.parameters, '"parameters"'), format: 'openai-responses' };
      }
    }
  }
  throw new SignatureBindError(
    'This value is not a tool definition this module can read. Expected one of: an Anthropic tool ({ name, input_schema }), an OpenAI Chat Completions tool ({ type: "function", function: { name, parameters } }), an OpenAI Responses tool ({ type: "function", name, parameters }), or an MCP tools/list entry ({ name, inputSchema }). Server side tools with no argument schema, such as web search, have nothing to bind.',
    'badSchema',
  );
}

function parseArguments(raw: unknown, name: string): Record<string, unknown> {
  let value = raw;
  if (typeof raw === 'string') {
    // A call with no arguments is sent as "" by some providers and "{}" by others.
    if (raw.trim() === '') return {};
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new SignatureBindError(
        `The arguments of the call to ${name} are not valid JSON (${(error as Error).message}). This is usually a response cut off by the output token limit. Nothing was called. Return the error to the model, or raise the limit and retry.`,
        'badArguments',
      );
    }
  }
  if (value === undefined || value === null) return {};
  if (!isObject(value)) {
    throw new SignatureBindError(
      `The arguments of the call to ${name} are ${Array.isArray(value) ? 'an array' : typeof value}, not an object. Arguments are bound by name, so there is nothing to read here. Nothing was called.`,
      'badArguments',
    );
  }
  return value;
}

/** Read the name, id, and arguments object out of an Anthropic, OpenAI, or MCP tool call. */
export function toolCall(call: unknown): ToolCall {
  if (isObject(call)) {
    const id = typeof call.id === 'string' ? call.id : undefined;
    if (call.type === 'tool_use' && typeof call.name === 'string') {
      return { name: call.name, args: parseArguments(call.input, call.name), id, format: 'anthropic' };
    }
    const fn = call.function;
    if (isObject(fn) && typeof fn.name === 'string') {
      return { name: fn.name, args: parseArguments(fn.arguments, fn.name), id, format: 'openai-chat' };
    }
    if (call.type === 'function_call' && typeof call.name === 'string') {
      const callId = typeof call.call_id === 'string' ? call.call_id : id;
      return { name: call.name, args: parseArguments(call.arguments, call.name), id: callId, format: 'openai-responses' };
    }
    if (typeof call.name === 'string' && 'arguments' in call && call.type === undefined) {
      return { name: call.name, args: parseArguments(call.arguments, call.name), id, format: 'mcp' };
    }
  }
  throw new SignatureBindError(
    'This value is not a tool call this module can read. Expected one of: an Anthropic tool_use content block ({ type: "tool_use", name, input }), an OpenAI Chat Completions tool call ({ function: { name, arguments } }), an OpenAI Responses function_call item ({ type: "function_call", name, arguments }), or MCP tools/call params ({ name, arguments }). Nothing was called.',
    'badArguments',
  );
}

/** `bindSignature` for a provider tool definition, so the schema is not copied out by hand. */
export function bindTool<F extends AnyFunction>(fn: F, tool: unknown, options: BindOptions = {}): BoundSignature<F> {
  return bindSignature(fn, toolSchema(tool).schema, options);
}

/**
 * Apply a provider tool call to a binding. Pass `expectName` (normally the
 * tool definition's name) to refuse a call that was addressed to another tool.
 */
export function applyToolCall<F extends AnyFunction>(
  bound: BoundSignature<F>,
  call: unknown,
  options: { readonly expectName?: string; readonly thisArg?: unknown } = {},
): ReturnType<F> {
  const parsed = toolCall(call);
  if (options.expectName !== undefined && parsed.name !== options.expectName) {
    throw new SignatureBindError(
      `This call is addressed to "${parsed.name}", but the binding is for "${options.expectName}". Two tools can share argument names, so applying it anyway could run the wrong function with arguments that fit. Nothing was called. Route the call by name first.`,
      'badArguments',
    );
  }
  return bound.apply(parsed.args, options.thisArg);
}
