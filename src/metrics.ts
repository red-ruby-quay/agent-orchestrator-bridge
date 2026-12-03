type Labels = Record<string, string>;

function labelString(labels: Labels): string {
  const entries = Object.keys(labels)
    .sort()
    .map((key) => `${key}="${labels[key].replace(/"/g, '\\"')}"`);
  return entries.length > 0 ? `{${entries.join(',')}}` : '';
}

const DURATION_BUCKETS = [25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

export class Metrics {
  private readonly counters = new Map<string, number>();
  private readonly gauges = new Map<string, number>();
  private durationCount = 0;
  private durationSum = 0;
  private readonly bucketCounts = new Array<number>(DURATION_BUCKETS.length).fill(0);

  incCounter(name: string, labels: Labels = {}, value = 1): void {
    const key = `${name}${labelString(labels)}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + value);
  }

  setGauge(name: string, value: number, labels: Labels = {}): void {
    this.gauges.set(`${name}${labelString(labels)}`, value);
  }

  observeDuration(ms: number): void {
    this.durationCount += 1;
    this.durationSum += ms;
    for (let index = 0; index < DURATION_BUCKETS.length; index += 1) {
      if (ms <= DURATION_BUCKETS[index]) this.bucketCounts[index] += 1;
    }
  }

  render(): string {
    const lines: string[] = [];
    for (const [key, value] of this.counters) lines.push(`${key} ${value}`);
    for (const [key, value] of this.gauges) lines.push(`${key} ${value}`);
    for (let index = 0; index < DURATION_BUCKETS.length; index += 1) {
      lines.push(
        `request_duration_ms_bucket{le="${DURATION_BUCKETS[index]}"} ${this.bucketCounts[index]}`,
      );
    }
    lines.push(`request_duration_ms_bucket{le="+Inf"} ${this.durationCount}`);
    lines.push(`request_duration_ms_sum ${this.durationSum}`);
    lines.push(`request_duration_ms_count ${this.durationCount}`);
    return `${lines.join('\n')}\n`;
  }
}
