/**
 * Answers worth keeping. A fresh one is given out again without asking; an
 * older one is asked for anew, and still does if that fails. In memory only.
 */
export class Keep<T> {
  private readonly kept = new Map<string, { value: T; at: number }>();
  private readonly asking = new Map<string, Promise<T>>();

  constructor(
    private readonly freshMs: number,
    private readonly staleMs: number,
    private readonly most: number,
  ) {}

  async get(key: string, ask: () => Promise<T>): Promise<T> {
    const had = this.kept.get(key);
    if (had && Date.now() - had.at < this.freshMs) return had.value;
    // (Asked for twice at once, it's fetched once.)
    let answer = this.asking.get(key);
    if (!answer) {
      answer = ask()
        .then((value) => {
          this.kept.delete(key); // (to the end: the oldest go first)
          this.kept.set(key, { value, at: Date.now() });
          for (const old of this.kept.keys()) {
            if (this.kept.size <= this.most) break;
            this.kept.delete(old);
          }
          return value;
        })
        .finally(() => this.asking.delete(key));
      this.asking.set(key, answer);
    }
    try {
      return await answer;
    } catch (error) {
      if (had && Date.now() - had.at < this.staleMs) return had.value;
      throw error;
    }
  }
}
