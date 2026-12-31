/** CloudFront's shape for headers and query strings. */
export type Values = Partial<Record<string, { value: string }>>;

/** Evaluate the exact source that ships to CloudFront and pull out its handler. */
export function loadHandler(code: string): unknown {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const load = new Function(`${code}\nreturn handler;`) as () => unknown;
  return load();
}
