const minute = 60_000;

// Return half-open intervals in remote wall-clock time; long views retain minute precision.
export function missingIntervals(coverage, end) {
  const start = end - coverage.length * minute;
  const groups = {all:[], cpu:[], network:[]};
  for (const [key, intervals] of Object.entries(groups)) {
    let opened;
    for (let i=0; i<=coverage.length; i++) {
      const flag = Number(coverage[i]);
      const missing = flag === 4 || (key === 'cpu' && (flag === 1 || flag === 3)) ||
        (key === 'network' && (flag === 2 || flag === 3));
      const at = start + i*minute;
      if (missing && opened === undefined) opened = at;
      if (!missing && opened !== undefined) {
        intervals.push([opened,at]);
        opened = undefined;
      }
    }
  }
  return groups;
}

export function liveIntervals(points, end, key, absent) {
  const intervals = [];
  let start;
  for (const point of points) {
    const missing = !point.memory || absent?.(point) || (key === 'cpu' && point.cpu == null) ||
      (key === 'network' && (point.network?.rx == null || point.network?.tx == null));
    if (missing && start === undefined) start = point.at;
    if (!missing && start !== undefined) {
      intervals.push([start,point.at]);
      start = undefined;
    }
  }
  if (start !== undefined) intervals.push([start,end]);
  return intervals;
}
