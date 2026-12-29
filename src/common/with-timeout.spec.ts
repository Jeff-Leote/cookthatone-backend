import { TimeoutError, withTimeout } from './with-timeout';

describe('withTimeout', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('rend la valeur d’une promesse rapide et nettoie le minuteur', async () => {
    jest.useFakeTimers();

    await expect(withTimeout(Promise.resolve('ok'), 2000)).resolves.toBe('ok');

    expect(jest.getTimerCount()).toBe(0);
  });

  it('relaie l’erreur d’une promesse rapide et nettoie le minuteur', async () => {
    jest.useFakeTimers();

    await expect(
      withTimeout(Promise.reject(new Error('échec')), 2000),
    ).rejects.toThrow('échec');

    expect(jest.getTimerCount()).toBe(0);
  });

  it('rejette avec une TimeoutError quand la promesse ne répond pas à temps', async () => {
    jest.useFakeTimers();
    const pending = withTimeout(new Promise<never>(() => undefined), 2000);
    const outcome = pending.catch((error: unknown) => error);

    await jest.advanceTimersByTimeAsync(1999);
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(1);

    const error = await outcome;
    expect(error).toBeInstanceOf(TimeoutError);
    expect((error as Error).name).toBe('TimeoutError');
    expect(jest.getTimerCount()).toBe(0);
  });
});
