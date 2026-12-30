export function objectAt(root: Record<string, unknown>, key: string): Record<string, unknown> {
  const existing = root[key];
  const object = asPlainObject(existing);
  if (object) {
    return object;
  }
  const next: Record<string, unknown> = {};
  root[key] = next;
  return next;
}

export function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Pi and Oh My Pi accept only "text" and "image" as model input. Map the Zro
 * catalog's input modalities onto that set so vision models receive images;
 * video/audio/pdf have no Pi equivalent and are dropped.
 */
export function piInputModalities(input: readonly string[]): Array<"text" | "image"> {
  return input.includes("image") ? ["text", "image"] : ["text"];
}
