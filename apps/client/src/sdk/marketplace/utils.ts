export const groupBy = <T>(
  array: T[],
  getKey: (item: T) => string,
): Record<string, T[]> => {
  return array.reduce(
    (acc, item) => {
      const key = getKey(item);
      if (!acc[key]) {
        acc[key] = [];
      }
      acc[key].push(item);
      return acc;
    },
    {} as Record<string, T[]>,
  );
};

export const map = <T, R>(
  obj: Record<string, T>,
  fn: (value: T, key: string) => R,
): R[] => {
  return Object.entries(obj).map(([key, value]) => fn(value, key));
};
