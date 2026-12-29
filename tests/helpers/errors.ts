export function errorField(err: unknown, key: string): unknown {
  if (typeof err === 'object' && err !== null && key in err) {
    return (err as Record<string, unknown>)[key];
  }
  return undefined;
}
