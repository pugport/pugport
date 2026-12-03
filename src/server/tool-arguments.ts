/**
 * Checks the shape of a built-in bridge tool's arguments against the `inputSchema` it advertises, before its
 * handler runs: unknown parameters (where the schema closes the object), types, enums and nested shapes.
 * Required fields, ranges, lengths and patterns stay with each handler, whose messages explain the domain rule, and
 * `null` in an optional field counts as absent because several handlers read it as "use the default".
 * Problems are written in English because they go back to the model, not to the interface.
 */
export type ToolSchema = {
  type?: string | string[];
  properties?: Record<string, ToolSchema>;
  required?: string[];
  additionalProperties?: boolean | ToolSchema;
  items?: ToolSchema;
  enum?: unknown[];
  const?: unknown;
  anyOf?: ToolSchema[];
  oneOf?: ToolSchema[];
  [keyword: string]: unknown;
};

const maxProblems = 5;

const typeOf = (value: unknown): string =>
  value === null
    ? 'null'
    : Array.isArray(value)
      ? 'array'
      : typeof value === 'number'
        ? Number.isInteger(value)
          ? 'integer'
          : 'number'
        : typeof value;

const matchesType = (value: unknown, type: string) => {
  const actual = typeOf(value);
  return actual === type || (type === 'number' && actual === 'integer');
};

const show = (value: unknown) => {
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

function check(value: unknown, schema: ToolSchema, path: string, problems: string[]) {
  if (problems.length >= maxProblems || !schema || typeof schema !== 'object') return;
  const at = path || 'arguments';
  // Exclusivity between oneOf branches is usually a required-field rule, which the handler owns; shape needs one match.
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (alternatives?.length && !alternatives.some((option) => validateToolArguments(value, option, path).length === 0)) {
    problems.push(`${at} does not match any of the allowed forms`);
    return;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) {
      problems.push(`${at} must be ${types.join(' or ')}, got ${typeOf(value)}`);
      return;
    }
  }
  if (schema.enum && !schema.enum.some((option) => Object.is(option, value)))
    problems.push(`${at} must be one of ${schema.enum.map(show).join(', ')}, got ${show(value)}`);
  if ('const' in schema && !Object.is(schema.const, value)) problems.push(`${at} must be ${show(schema.const)}`);
  if (Array.isArray(value) && schema.items)
    value.forEach((item, index) => check(item, schema.items!, `${at}[${index}]`, problems));
  if (typeOf(value) === 'object') {
    const properties = schema.properties ?? {};
    const owner = path ? `of ${path}` : 'of this tool';
    for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined || (item === null && !schema.required?.includes(name))) continue;
      const child = path ? `${path}.${name}` : name;
      if (Object.hasOwn(properties, name)) check(item, properties[name]!, child, problems);
      else if (schema.additionalProperties === false)
        problems.push(
          `${child} is not a parameter ${owner}${
            Object.keys(properties).length ? ` (allowed: ${Object.keys(properties).join(', ')})` : ''
          }`,
        );
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object')
        check(item, schema.additionalProperties, child, problems);
    }
  }
}

/** Every shape problem found (at most five), as short sentences; an empty list means the arguments fit. */
export function validateToolArguments(value: unknown, schema: ToolSchema | undefined, path = ''): string[] {
  const problems: string[] = [];
  if (schema) check(value, schema, path, problems);
  return problems.slice(0, maxProblems);
}

/** The refusal text a tool call gets back, naming the tool and each problem. */
export function toolArgumentError(tool: string, problems: string[]): string {
  return `Invalid arguments for ${tool}: ${problems.join('; ')}. Nothing was run; fix the arguments and call it again.`;
}
