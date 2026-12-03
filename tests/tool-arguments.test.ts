import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolArgumentError, validateToolArguments, type ToolSchema } from '../src/server/tool-arguments.ts';

const schema: ToolSchema = {
  type: 'object',
  properties: {
    task: { type: 'string', minLength: 1 },
    write: { type: 'boolean' },
    wait_seconds: { type: 'number', minimum: 0, maximum: 300 },
    priority: { type: 'integer' },
    kind: { type: 'string', enum: ['read', 'write'] },
    files: { type: 'array', items: { type: 'string' }, maxItems: 3 },
    params: { type: 'object', additionalProperties: { type: 'string' } },
    plan: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  required: ['task'],
  additionalProperties: false,
};

test('arguments of the right shape pass', () => {
  assert.deepEqual(
    validateToolArguments(
      {
        task: 'fix it',
        write: true,
        wait_seconds: 12.5,
        priority: 2,
        kind: 'read',
        files: ['src/a.ts'],
        params: { region: 'eu' },
        plan: { id: 'p1' },
      },
      schema,
    ),
    [],
  );
});

test('an unknown parameter is named together with the allowed ones', () => {
  assert.deepEqual(validateToolArguments({ task: 'a', wait: 5 }, schema), [
    'wait is not a parameter of this tool (allowed: task, write, wait_seconds, priority, kind, files, params, plan)',
  ]);
});

test('types, enums, array items, open maps and nested objects are checked', () => {
  assert.deepEqual(
    validateToolArguments(
      { task: 3, write: 'yes', priority: 1.5, kind: 'delete', files: ['a', 2], params: { region: 1 }, plan: { x: 1 } },
      schema,
    ),
    [
      'task must be string, got integer',
      'write must be boolean, got string',
      'priority must be integer, got number',
      'kind must be one of "read", "write", got "delete"',
      'files[1] must be string, got integer',
    ],
  );
  assert.deepEqual(validateToolArguments({ params: { region: 1 }, plan: { x: 1 } }, schema), [
    'params.region must be string, got integer',
    'plan.x is not a parameter of plan (allowed: id)',
  ]);
});

test('required fields, ranges, lengths and item counts are left to the handler', () => {
  assert.deepEqual(validateToolArguments({}, schema), []);
  assert.deepEqual(validateToolArguments({ task: '', wait_seconds: 999, files: ['a', 'b', 'c', 'd'] }, schema), []);
});

test('null counts as absent in optional fields but not in required ones', () => {
  assert.deepEqual(validateToolArguments({ task: 'a', write: null, plan: null, kind: null }, schema), []);
  assert.deepEqual(validateToolArguments({ task: null }, schema), ['task must be string, got null']);
  assert.deepEqual(validateToolArguments({ task: 'a', plan: { id: null } }, schema), [
    'plan.id must be string, got null',
  ]);
});

test('inherited names such as constructor, toString and __proto__ are unknown parameters', () => {
  const closed: ToolSchema = { type: 'object', properties: { task: { type: 'string' } }, additionalProperties: false };
  assert.deepEqual(validateToolArguments({ constructor: 1, toString: 'x' }, closed), [
    'constructor is not a parameter of this tool (allowed: task)',
    'toString is not a parameter of this tool (allowed: task)',
  ]);
  assert.deepEqual(validateToolArguments(JSON.parse('{"__proto__": {"task": 1}}'), closed), [
    '__proto__ is not a parameter of this tool (allowed: task)',
  ]);
});

test('a non-object payload is refused before any property is read', () => {
  assert.deepEqual(validateToolArguments(['task'], schema), ['arguments must be object, got array']);
});

test('undefined values count as absent, and an open or missing schema accepts anything', () => {
  assert.deepEqual(validateToolArguments({ task: 'a', write: undefined }, schema), []);
  assert.deepEqual(validateToolArguments({ anything: 1 }, { type: 'object', properties: {} }), []);
  assert.deepEqual(validateToolArguments({ a: 1 }, undefined), []);
});

test('anyOf and oneOf need one matching form, and sibling keywords are still checked', () => {
  const either: ToolSchema = { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] };
  assert.deepEqual(validateToolArguments('a', either), []);
  assert.deepEqual(validateToolArguments(['a'], either), []);
  assert.deepEqual(validateToolArguments(3, either), ['arguments does not match any of the allowed forms']);
  // get_result's shape: the branches only name required fields, so either form (or both) has the right shape.
  const either_id: ToolSchema = {
    type: 'object',
    properties: { task_id: { type: 'string' }, task_ids: { type: 'array', items: { type: 'string' } } },
    oneOf: [{ required: ['task_id'] }, { required: ['task_ids'] }],
    additionalProperties: false,
  };
  assert.deepEqual(validateToolArguments({ task_id: 'a' }, either_id), []);
  assert.deepEqual(validateToolArguments({ task_ids: ['a'], wait: 'any' }, either_id), [
    'wait is not a parameter of this tool (allowed: task_id, task_ids)',
  ]);
  assert.deepEqual(validateToolArguments({ task_id: 3 }, either_id), ['task_id must be string, got integer']);
});

test('at most five problems are reported, and the refusal names the tool', () => {
  const closed: ToolSchema = { type: 'object', properties: {}, additionalProperties: false };
  assert.equal(validateToolArguments({ a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 }, closed).length, 5);
  assert.equal(
    toolArgumentError('delegate', ['wait is not a parameter of this tool']),
    'Invalid arguments for delegate: wait is not a parameter of this tool. Nothing was run; fix the arguments and call it again.',
  );
});
