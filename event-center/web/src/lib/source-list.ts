type SourceListLike = {
  items: ReadonlyArray<{ source: { id: string } }>;
};

function isSourceList(data: unknown): data is SourceListLike {
  if (!data || typeof data !== "object" || !("items" in data)) return false;
  return Array.isArray(data.items);
}

export function withoutSource<T>(data: T, sourceId: string): T {
  if (!isSourceList(data)) return data;
  return { ...data, items: data.items.filter((item) => item.source.id !== sourceId) };
}
