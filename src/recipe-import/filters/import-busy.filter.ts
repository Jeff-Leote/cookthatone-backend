import { ArgumentsHost, Catch, ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { ImportBusyException } from './import-busy.exception';

@Catch(ImportBusyException)
export class ImportBusyFilter implements ExceptionFilter {
  catch(exception: ImportBusyException, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    response
      .status(exception.getStatus())
      .setHeader('Retry-After', String(exception.retryAfterSeconds))
      .json(exception.getResponse());
  }
}
