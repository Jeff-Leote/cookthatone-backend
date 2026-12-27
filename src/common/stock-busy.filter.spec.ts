import type { ArgumentsHost } from '@nestjs/common';
import { StockBusyFilter } from './stock-busy.filter';
import {
  STOCK_RETRY_AFTER_SECONDS,
  StockBusyException,
  StockQueueFullException,
} from './stock-busy.exception';
import { STOCK_BUSY_MESSAGE, STOCK_QUEUE_FULL_MESSAGE } from './messages';

describe('StockBusyFilter', () => {
  const run = (exception: StockBusyException | StockQueueFullException) => {
    const json = jest.fn();
    const setHeader = jest.fn().mockReturnValue({ json });
    const status = jest.fn().mockReturnValue({ setHeader });
    const host = {
      switchToHttp: () => ({ getResponse: () => ({ status }) }),
    } as unknown as ArgumentsHost;

    new StockBusyFilter().catch(exception, host);
    return { status, setHeader, json };
  };

  it('répond 503 avec Retry-After et le message français pour une attente trop longue', () => {
    const { status, setHeader, json } = run(new StockBusyException());

    expect(status).toHaveBeenCalledWith(503);
    expect(setHeader).toHaveBeenCalledWith(
      'Retry-After',
      String(STOCK_RETRY_AFTER_SECONDS),
    );
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 503, message: STOCK_BUSY_MESSAGE }),
    );
  });

  it('répond 429 avec Retry-After et le message français pour une file pleine', () => {
    const { status, setHeader, json } = run(new StockQueueFullException());

    expect(status).toHaveBeenCalledWith(429);
    expect(setHeader).toHaveBeenCalledWith('Retry-After', '2');
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({
        statusCode: 429,
        message: STOCK_QUEUE_FULL_MESSAGE,
      }),
    );
  });
});
