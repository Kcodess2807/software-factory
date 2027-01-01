import type { GatewayTool } from "./probe.ts";

type Kind = "string" | "boolean" | "integer" | "number" | "array" | "object";
type Flag = { name: string; type: Kind; required: boolean };
export type CliCommand = { name: string; flags: readonly Flag[] };
export type GatewayCall = { name: string; arguments: Record<string, unknown> };
/** The discovery probe only supplies names. Only a granted schema can add flags. */
export type CliTool = GatewayTool & { inputSchema?: unknown };

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]));
  if (!object(a) || !object(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]))
  );
}

const reserved = new Set(["__proto__", "constructor", "prototype"]);

function checkName(name: string) {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(name) || reserved.has(name))
    throw Error("Invalid tool or flag name");
}

type Field = { type: Kind; fields?: Fields; accepts(value: unknown): boolean };
type Fields = Map<string, Field & { required: boolean }>;

function matches(fields: Fields, value: unknown, additional = false): boolean {
  if (!object(value)) return false;
  for (const [name, field] of fields)
    if (field.required && !Object.hasOwn(value, name)) return false;
  return Object.entries(value).every(([key, v]) => {
    const field = fields.get(key);
    return field ? field.accepts(v) : additional && !reserved.has(key);
  });
}

function properties(schema: Record<string, unknown>): Fields {
  const props = schema.properties === undefined ? {} : schema.properties;
  const required = schema.required === undefined ? [] : schema.required;
  if (
    !object(props) ||
    !Array.isArray(required) ||
    !required.every((key) => typeof key === "string" && Object.hasOwn(props, key))
  )
    throw Error("Invalid tool properties");
  const fields: Fields = new Map();
  for (const [name, spec] of Object.entries(props)) {
    checkName(name);
    fields.set(name, { ...compile(spec), required: required.includes(name) });
  }
  return fields;
}

// Refuse unknown constraints instead of silently widening a tool's input contract.
function compile(schema: unknown): Field {
  if (!object(schema)) throw Error("Invalid tool schema");
  const type = schema.type;
  const allowed = ["type", "title", "description", "default", "$schema", "enum"];
  if (type === "object") allowed.push("properties", "required", "additionalProperties");
  if (type === "array") allowed.push("items");
  const choices = schema.enum;
  if (
    Object.keys(schema).some((key) => !allowed.includes(key)) ||
    (choices !== undefined && !Array.isArray(choices)) ||
    (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== "boolean")
  )
    throw Error("Unsupported tool schema");
  let accepts: Field["accepts"];
  let fields: Fields | undefined;
  switch (type) {
    case "object": {
      const nested = properties(schema);
      fields = nested;
      accepts = (value) => matches(nested, value, schema.additionalProperties === true);
      break;
    }
    case "array": {
      const item = compile(schema.items);
      accepts = (value) => Array.isArray(value) && value.every(item.accepts);
      break;
    }
    case "string":
    case "boolean":
      accepts = (value) => typeof value === type;
      break;
    case "integer":
      accepts = Number.isSafeInteger;
      break;
    case "number":
      accepts = Number.isFinite;
      break;
    default:
      throw Error("Unsupported tool argument type");
  }
  return {
    type,
    ...(fields && { fields }),
    accepts: (v) => accepts(v) && (!choices || choices.some((choice) => jsonEqual(choice, v))),
  };
}

/**
 * Project one grant at a time. No command line is ever constructed or executed.
 * Invoke through the caller's existing grant-checking, redacting gateway transport.
 */
export function projectToolsAsCli(tools: readonly CliTool[]) {
  const granted = new Map<string, Fields>();
  const commands: CliCommand[] = [];
  for (const { name, inputSchema } of tools) {
    checkName(name);
    if (granted.has(name)) throw Error("Duplicate granted tool");
    const schema = inputSchema === undefined ? { type: "object" } : structuredClone(inputSchema);
    if (!object(schema) || schema.type !== "object" || schema.enum !== undefined)
      throw Error("Expected an object input schema");
    const { fields } = compile(schema);
    if (!fields) throw Error("Expected an object input schema");
    granted.set(name, fields);
    commands.push({
      name,
      flags: Array.from(fields, ([name, { type, required }]) => ({ name, type, required })),
    });
  }
  function validate(argv: readonly string[]): GatewayCall {
    const [name, ...args] = argv;
    const fields = name && granted.get(name);
    if (!fields) throw Error("Tool not granted");
    const values: Record<string, unknown> = Object.create(null);
    for (let i = 0; i < args.length; ) {
      const flag = args[i++] ?? "";
      const separator = flag.indexOf("=");
      const key = flag.slice(2, separator < 0 ? undefined : separator);
      const field = fields.get(key);
      const raw = separator < 0 ? args[i++] : flag.slice(separator + 1);
      if (
        !flag.startsWith("--") ||
        !field ||
        Object.hasOwn(values, key) ||
        typeof raw !== "string" ||
        (separator < 0 && raw.startsWith("--"))
      )
        throw Error("Invalid or duplicate tool flag");
      try {
        values[key] = field.type === "string" ? raw : JSON.parse(raw);
      } catch {
        throw Error("Invalid tool argument");
      }
    }
    if (!matches(fields, values)) throw Error("Missing or invalid tool argument");
    return { name, arguments: values };
  }
  return {
    commands,
    validate,
    invoke<T>(argv: readonly string[], gateway: (call: GatewayCall) => T): T {
      return gateway(validate(argv));
    },
  };
}
