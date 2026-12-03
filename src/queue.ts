export class QueueOverflowError extends Error {
  constructor(maxDepth: number) {
    super(`queue is full (max depth ${maxDepth})`);
    this.name = 'QueueOverflowError';
  }
}

export class JobTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`job exceeded ${timeoutMs} ms`);
    this.name = 'JobTimeoutError';
  }
}

export type QueueJob<T> = () => Promise<T>;

export class SerialQueue {
  private readonly maxDepth: number;
  private readonly timeoutMs: number;
  private running = 0;
  private queued = 0;
  private tail: Promise<void> = Promise.resolve();
  onDepthChange: ((depth: number) => void) | null = null;

  constructor(maxDepth: number, timeoutMs: number) {
    if (maxDepth < 1) throw new Error('maxDepth must be >= 1');
    if (timeoutMs < 1) throw new Error('timeoutMs must be >= 1');
    this.maxDepth = maxDepth;
    this.timeoutMs = timeoutMs;
  }

  get depth(): number {
    return this.running + this.queued;
  }

  push<T>(job: QueueJob<T>): Promise<T> {
    if (this.depth >= this.maxDepth) {
      return Promise.reject(new QueueOverflowError(this.maxDepth));
    }
    this.queued += 1;
    this.emitDepth();
    const run = async (): Promise<T> => {
      this.queued -= 1;
      this.running += 1;
      this.emitDepth();
      try {
        return await this.withTimeout(job());
      } finally {
        this.running -= 1;
        this.emitDepth();
      }
    };
    const result = this.tail.then(run, run);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private emitDepth(): void {
    this.onDepthChange?.(this.depth);
  }

  private async withTimeout<T>(value: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new JobTimeoutError(this.timeoutMs)), this.timeoutMs);
    });
    try {
      return await Promise.race([value, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
