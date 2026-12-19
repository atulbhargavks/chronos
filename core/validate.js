const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const isType = (v, t) => typeOf(v) === t || (t === "number" && typeOf(v) === "integer");

/** Check a value against the schema subset we use. Returns "" or the first problem, in plain words. */
export function check(value, schema, path = "reply") {
  if (schema.anyOf) {
    return schema.anyOf.some((s) => !check(value, s, path)) ? "" : `${path} matches none of the allowed shapes`;
  }
  if (schema.type) {
    const types = [].concat(schema.type);
    if (!types.some((t) => isType(value, t))) return `${path} must be ${types.join(" or ")}, not ${typeOf(value)}`;
  }
  if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of ${schema.enum.join(", ")}`;
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${path} is too short`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${path} is longer than ${schema.maxLength} characters`;
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} is below ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} is above ${schema.maximum}`;
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${path} needs at least ${schema.minItems} items`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${path} has more than ${schema.maxItems} items`;
    if (schema.uniqueItems && new Set(value.map((v) => JSON.stringify(v))).size !== value.length) return `${path} has repeated items`;
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const problem = check(value[i], schema.items, `${path}[${i}]`);
        if (problem) return problem;
      }
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const key of schema.required ?? []) if (!(key in value)) return `${path}.${key} is missing`;
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (key in value) {
        const problem = check(value[key], sub, `${path}.${key}`);
        if (problem) return problem;
      }
    }
    if (schema.additionalProperties === false) {
      const extra = Object.keys(value).find((k) => !(k in (schema.properties ?? {})));
      if (extra) return `${path}.${extra} is not allowed`;
    }
  }
  return "";
}

/** Parse a whole reply. Strict: no code fences, no text around it. */
export function parseReply(text) {
  try {
    return { value: JSON.parse(String(text).trim()) };
  } catch (err) {
    return { error: `The reply was not valid JSON (${String(err.message).slice(0, 120)})` };
  }
}

const UNENFORCED = new Set(["minLength", "maxLength", "uniqueItems", "minProperties", "maxProperties"]);
/** The schema as sent: keywords the service does not enforce are left out, and checked here instead. */
export function forModel(schema) {
  if (Array.isArray(schema)) return schema.map(forModel);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(Object.entries(schema).filter(([k]) => !UNENFORCED.has(k)).map(([k, v]) => [k, forModel(v)]));
}

/** The text of one top-level string field so far, from partial JSON. Used to show a summary as it arrives. */
export function streamedString(partial, key) {
  const start = new RegExp(`"${key}"\\s*:\\s*"`).exec(partial);
  if (!start) return "";
  const escapes = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" };
  let out = "";
  let i = start.index + start[0].length;
  while (i < partial.length) {
    const c = partial[i];
    if (c === '"') break;
    if (c === "\\") {
      const next = partial[i + 1];
      if (next === undefined) break;
      if (next === "u") {
        const hex = partial.slice(i + 2, i + 6);
        if (hex.length < 4) break;
        out += String.fromCharCode(parseInt(hex, 16) || 63);
        i += 6;
        continue;
      }
      out += escapes[next] ?? next;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}
