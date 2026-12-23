import { z } from 'zod';

/**
 * Callable tools a Mod offers to every AI: the manifest contract, the argument check and the views the Store reads.
 * The handler itself is the author's JavaScript and only ever runs in the Mod's sandboxed frame.
 */
export const MOD_TOOLS_MAX = 16;
/** One tool's input declaration, as JSON. */
export const MOD_TOOL_INPUT_MAX_BYTES = 4 * 1024;
export const MOD_TOOL_ARGUMENTS_MAX_BYTES = 64 * 1024;
export const MOD_TOOL_RESULT_MAX_BYTES = 64 * 1024;
export const MOD_TOOL_ERROR_MAX = 500;
/** From the call reaching PugPort to the handler's answer, opening a closed Mod included. */
export const MOD_TOOL_TIMEOUT_MS = 30_000;

const utf8 = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
/** One line: these texts are shown in approval cards and tool lists, where a line break could imitate host text. */
const line = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[^\u0000-\u001f\u007f\u0085\u2028\u2029]+$/, 'Must be a single line');
const note = line(300).optional();
const count = z.number().int().nonnegative().max(1_000_000).optional();
const propertyName = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/)
  .refine((value) => !['constructor', 'prototype'].includes(value));

export type ModToolInput =
  | {
      type: 'string';
      description?: string;
      enum?: string[];
      minLength?: number;
      maxLength?: number;
    }
  | { type: 'number' | 'integer'; description?: string; minimum?: number; maximum?: number }
  | { type: 'boolean'; description?: string }
  | { type: 'array'; description?: string; items: ModToolInput; maxItems?: number }
  | ModToolObjectInput;
export type ModToolObjectInput = {
  type: 'object';
  description?: string;
  properties?: Record<string, ModToolInput>;
  required?: string[];
  additionalProperties?: false;
};

const scalarInputs = [
  z
    .object({
      type: z.literal('string'),
      description: note,
      enum: z.array(z.string().min(1).max(200)).min(1).max(32).optional(),
      minLength: count,
      maxLength: count,
    })
    .strict(),
  z
    .object({
      type: z.enum(['number', 'integer']),
      description: note,
      minimum: z.number().optional(),
      maximum: z.number().optional(),
    })
    .strict(),
  z.object({ type: z.literal('boolean'), description: note }).strict(),
] as const;
const objectInput = (value: z.ZodType<ModToolInput>) =>
  z
    .object({
      type: z.literal('object'),
      description: note,
      properties: z
        .record(propertyName, value)
        .refine((items) => Object.keys(items).length <= 16, 'At most 16 properties are allowed')
        .optional(),
      required: z.array(propertyName).max(16).optional(),
      additionalProperties: z.literal(false).optional(),
    })
    .strict()
    .refine(
      (item) => (item.required ?? []).every((name) => Object.hasOwn(item.properties ?? {}, name)),
      'Required names must be declared in properties',
    );
/** Three levels below the arguments object are enough for lists of records; deeper input is refused at import. */
function inputAt(depth: number): z.ZodType<ModToolInput> {
  if (!depth) return z.discriminatedUnion('type', [...scalarInputs]);
  const child = inputAt(depth - 1);
  return z.discriminatedUnion('type', [
    ...scalarInputs,
    z.object({ type: z.literal('array'), description: note, items: child, maxItems: count }).strict(),
    objectInput(child),
  ]);
}

export const modToolNameSchema = z
  .string()
  .max(32)
  .regex(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/, 'Use lowercase words joined by single underscores');
export const modToolSchema = z
  .object({
    name: modToolNameSchema,
    title: line(60),
    description: line(500),
    /** `read` never changes anything the user could notice; everything else is `write`. */
    effect: z.enum(['read', 'write']),
    input: objectInput(inputAt(3))
      .refine((value) => utf8(value) <= MOD_TOOL_INPUT_MAX_BYTES, 'Input must not exceed 4 KiB of JSON')
      .optional(),
  })
  .strict();
export const modToolsSchema = z
  .array(modToolSchema)
  .min(1)
  .max(MOD_TOOLS_MAX)
  .refine((items) => new Set(items.map((item) => item.name)).size === items.length, 'Tool names must be unique');
export type ModTool = z.infer<typeof modToolSchema>;
export type ModToolEffect = ModTool['effect'];

/** The complete JSON Schema agents see: closed objects at every level, whatever the author wrote. */
export function modToolInputSchema(input: ModTool['input']): Record<string, unknown> {
  const close = (value: ModToolInput): Record<string, unknown> =>
    value.type === 'object'
      ? {
          ...value,
          properties: Object.fromEntries(
            Object.entries(value.properties ?? {}).map(([name, child]) => [name, close(child)]),
          ),
          additionalProperties: false,
        }
      : value.type === 'array'
        ? { ...value, items: close(value.items) }
        : { ...value };
  return close((input as ModToolObjectInput | undefined) ?? { type: 'object' });
}

/** Every problem (at most five) in English: they go back to the model. An empty list means the arguments fit. */
export function modToolArgumentProblems(value: unknown, input: ModTool['input']): string[] {
  const problems: string[] = [];
  const check = (item: unknown, schema: ModToolInput, at: string) => {
    if (problems.length >= 5) return;
    const add = (text: string) => void problems.push(`${at || 'arguments'} ${text}`);
    if (schema.type === 'object') {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return add('must be an object');
      const properties = schema.properties ?? {};
      for (const name of schema.required ?? [])
        if (!Object.hasOwn(item, name)) problems.push(`${at ? `${at}.` : ''}${name} is required`);
      for (const [name, child] of Object.entries(item)) {
        const path = at ? `${at}.${name}` : name;
        if (Object.hasOwn(properties, name)) check(child, properties[name]!, path);
        else problems.push(`${path.slice(0, 80)} is not a parameter of this tool`);
      }
    } else if (schema.type === 'array') {
      if (!Array.isArray(item)) return add('must be an array');
      if (schema.maxItems !== undefined && item.length > schema.maxItems)
        return add(`must have at most ${schema.maxItems} items`);
      item.forEach((child, index) => check(child, schema.items, `${at}[${index}]`));
    } else if (schema.type === 'string') {
      if (typeof item !== 'string') return add('must be a string');
      if (schema.enum && !schema.enum.includes(item)) add(`must be one of ${schema.enum.join(', ')}`);
      if (schema.minLength !== undefined && item.length < schema.minLength)
        add(`must have at least ${schema.minLength} characters`);
      if (schema.maxLength !== undefined && item.length > schema.maxLength)
        add(`must have at most ${schema.maxLength} characters`);
    } else if (schema.type === 'boolean') {
      if (typeof item !== 'boolean') add('must be true or false');
    } else {
      if (typeof item !== 'number' || !Number.isFinite(item) || (schema.type === 'integer' && !Number.isInteger(item)))
        return add(`must be ${schema.type === 'integer' ? 'an integer' : 'a number'}`);
      if (schema.minimum !== undefined && item < schema.minimum) add(`must be at least ${schema.minimum}`);
      if (schema.maximum !== undefined && item > schema.maximum) add(`must be at most ${schema.maximum}`);
    }
  };
  check(value, (input as ModToolObjectInput | undefined) ?? { type: 'object' }, '');
  if (!problems.length && utf8(value) > MOD_TOOL_ARGUMENTS_MAX_BYTES) problems.push('arguments must not exceed 64 KiB');
  return problems.slice(0, 5);
}

/**
 * Whether agents may call a Mod's tools.
 * `ask`: nobody decided yet, or an update added or widened a tool; the first call shows an approval card in its chat.
 */
export type ModAgentAccess = 'on' | 'ask' | 'off';
export type ModToolView = {
  name: string;
  title: string;
  description: string;
  effect: ModToolEffect;
  /** JSON Schema of the arguments, for a "Try it" form. */
  input: Record<string, unknown>;
};
/** One installed Mod that offers tools (GET /api/mod-tools). */
export type ModToolsEntry = {
  modId: string;
  version: string;
  title: string;
  access: ModAgentAccess;
  /** False until the Mod was opened once: its tools have no saved data to work on yet. */
  opened: boolean;
  tools: ModToolView[];
};
export type ModToolsList = { mods: ModToolsEntry[] };
/** PUT /api/mod-tools/:modId/access */
export const modToolAccessRequestSchema = z.object({ enabled: z.boolean() }).strict();
/** POST /api/mod-tools/:modId/try, answered with ModToolTryResult or an error carrying a ModToolErrorCode. */
export const modToolTryRequestSchema = z
  .object({ tool: modToolNameSchema, arguments: z.record(z.string(), z.unknown()).optional() })
  .strict();
export type ModToolTryResult = { result: unknown };

export type ModToolErrorCode =
  'E_INVALID' | 'E_PERMISSION' | 'E_UNAVAILABLE' | 'E_NOT_OPENED' | 'E_NO_WINDOW' | 'E_TIMEOUT' | 'E_TOOL' | 'E_LIMIT';
/** What the window shows for each failure; agents get a longer English explanation instead. */
export const modToolErrorCopy: Record<ModToolErrorCode, string> = {
  E_INVALID: '参数不符合这个工具的要求。',
  E_PERMISSION: '没有允许 AI 使用这个 Mod 的工具。',
  E_UNAVAILABLE: '这个 Mod 工具现在不可用，Mod 可能刚更新或移除。',
  E_NOT_OPENED: '这个 Mod 还没有打开过。先打开一次，再用它的工具。',
  E_NO_WINDOW: 'PugPort 窗口没有连上，Mod 工具只能在打开的窗口里运行。',
  E_TIMEOUT: 'Mod 没有按时返回结果。',
  E_TOOL: 'Mod 自己报告了一个错误。',
  E_LIMIT: '结果太大，或同时运行的 Mod 工具太多。',
};

/** Window ⇄ server: the event only names a call, and exactly one window wins the claim. */
export type ModToolOffer = { id: string; instanceId: string };
export type ModToolClaim = {
  modId: string;
  version: string;
  instanceId: string;
  conversation: { id: string; title: string };
  project?: { id: string; name: string };
};
/** Handed out only when the frame is ready: a call that expired or was revoked meanwhile never runs. */
export type ModToolStart = { tool: string; arguments: Record<string, unknown>; timeoutMs: number };
export const modToolSettleSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: z.unknown() }).strict(),
  z
    .object({
      ok: z.literal(false),
      code: z.enum(['E_UNAVAILABLE', 'E_TIMEOUT', 'E_TOOL', 'E_LIMIT']),
      message: z.string().max(MOD_TOOL_ERROR_MAX).optional(),
    })
    .strict(),
]);
export type ModToolSettle = z.infer<typeof modToolSettleSchema>;
