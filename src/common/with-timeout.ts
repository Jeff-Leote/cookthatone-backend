export class TimeoutError extends Error {
  constructor() {
    super('Délai dépassé');
    this.name = 'TimeoutError';
  }
}

/** Borne l'attente d'une promesse ; le minuteur est toujours nettoyé. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
