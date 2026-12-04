export interface QueuedJob {
  name: string;
  payload: Record<string, unknown>;
}

// 非同期処理のキュー。後で処理する仕事を積み、順に取り出す。
export class JobQueue {
  private readonly jobs: QueuedJob[] = [];

  enqueue(job: QueuedJob): void {
    this.jobs.push(job);
  }

  dequeue(): QueuedJob | null {
    return this.jobs.shift() ?? null;
  }

  size(): number {
    return this.jobs.length;
  }
}
