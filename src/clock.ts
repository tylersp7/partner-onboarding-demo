/**
 * Time is injected so tests can run retry schedules instantly and still assert
 * the exact delays the workflow chose.
 */
export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** A clock whose sleep returns at once and moves time forward. */
export class FakeClock implements Clock {
  t: number;
  readonly sleeps: number[] = [];

  constructor(start = Date.parse('2026-01-05T09:00:00.000Z')) {
    this.t = start;
  }

  now(): number {
    return this.t;
  }

  async sleep(ms: number): Promise<void> {
    this.sleeps.push(ms);
    this.t += ms;
  }

  advance(ms: number): void {
    this.t += ms;
  }
}
