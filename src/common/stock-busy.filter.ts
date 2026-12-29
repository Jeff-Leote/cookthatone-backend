import { ArgumentsHost, Catch, ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import {
  StockBusyException,
  StockQueueFullException,
} from './stock-busy.exception';

// Ajoute `Retry-After` aux deux refus de l'écriture de stock ; le corps reste
// celui d'une exception Nest habituelle.
@Catch(StockBusyException, StockQueueFullException)
export class StockBusyFilter implements ExceptionFilter {
  catch(
    exception: StockBusyException | StockQueueFullException,
    host: ArgumentsHost,
  ): void {
    const response = host.switchToHttp().getResponse<Response>();
    response
      .status(exception.getStatus())
      .setHeader('Retry-After', String(exception.retryAfterSeconds))
      .json(exception.getResponse());
  }
}
