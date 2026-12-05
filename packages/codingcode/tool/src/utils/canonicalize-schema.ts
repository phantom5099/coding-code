export function canonicalizeSchema(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeSchema);
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(obj).sort()) {
      sorted[k] = canonicalizeSchema(obj[k]);
    }
    if (
      Array.isArray(sorted.required) &&
      sorted.properties &&
      typeof sorted.properties === 'object'
    ) {
      const propKeys = Object.keys(sorted.properties);
      const requiredSet = new Set<string>(sorted.required as string[]);
      sorted.required = propKeys.filter((k) => requiredSet.has(k));
    }
    return sorted;
  }
  return value;
}

export function enforceClosedSchema(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(enforceClosedSchema);
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      next[k] = enforceClosedSchema(v);
    }
    if (
      next.type === 'object' &&
      next.properties !== undefined &&
      next.additionalProperties === undefined
    ) {
      next.additionalProperties = false;
    }
    return canonicalizeSchema(next);
  }
  return value;
}

export function isStrictJsonSchema(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.every(isStrictJsonSchema);
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (obj.type === 'object') {
      if (obj.additionalProperties !== false) return false;
      const props =
        obj.properties && typeof obj.properties === 'object'
          ? (obj.properties as Record<string, unknown>)
          : {};
      const propKeys = Object.keys(props);
      const req = Array.isArray(obj.required) ? new Set(obj.required as string[]) : new Set();
      if (propKeys.some((k) => !req.has(k))) return false;
    }
    return Object.values(obj).every(isStrictJsonSchema);
  }
  return true;
}
