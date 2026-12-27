// Local validation of the JSON Schema vocabulary that the schemas here use.
export function matchesSchema(value, schema) {
  if (schema === true) return true;
  if (!schema || typeof schema !== 'object' || schema === false) return false;
  if (schema.enum && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) return false;
  if (Object.hasOwn(schema, 'const') && JSON.stringify(schema.const) !== JSON.stringify(value)) return false;
  if (schema.allOf && !schema.allOf.every(s => matchesSchema(value, s))) return false;
  if (schema.anyOf && !schema.anyOf.some(s => matchesSchema(value, s))) return false;
  if (schema.oneOf && schema.oneOf.filter(s => matchesSchema(value, s)).length !== 1) return false;
  if (schema.not && matchesSchema(value, schema.not)) return false;
  const types = {
    object: value !== null && typeof value === 'object' && !Array.isArray(value),
    array: Array.isArray(value), string: typeof value === 'string', number: typeof value === 'number' && Number.isFinite(value),
    integer: Number.isSafeInteger(value), boolean: typeof value === 'boolean', null: value === null
  };
  if (schema.type && !(Array.isArray(schema.type) ? schema.type : [schema.type]).some(t => types[t])) return false;
  if (typeof value === 'string') {
    const length = [...value].length;
    if ((schema.minLength !== undefined && length < schema.minLength) || (schema.maxLength !== undefined && length > schema.maxLength)) return false;
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) return false;
  }
  if (typeof value === 'number') {
    if ((schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum)) return false;
  }
  if (Array.isArray(value)) {
    if ((schema.minItems !== undefined && value.length < schema.minItems) || (schema.maxItems !== undefined && value.length > schema.maxItems)) return false;
    if (schema.items && !value.every(item => matchesSchema(item, schema.items))) return false;
  } else if (types.object) {
    if (schema.required?.some(key => !Object.hasOwn(value, key))) return false;
    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(schema.properties ?? {}, key)) { if (!matchesSchema(item, schema.properties[key])) return false; }
      else if (schema.additionalProperties === false) return false;
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object' && !matchesSchema(item, schema.additionalProperties)) return false;
    }
  }
  return true;
}
