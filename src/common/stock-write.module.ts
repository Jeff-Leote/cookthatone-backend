import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { StockBusyFilter } from './stock-busy.filter';
import { UserWriteQueue } from './user-write-queue';

// Une seule file par instance, partagée par tous les modules qui écrivent dans
// le stock (calendrier, courses, stock, ingrédients), et le filtre qui ajoute
// `Retry-After` à ses refus.
@Module({
  providers: [
    UserWriteQueue,
    { provide: APP_FILTER, useClass: StockBusyFilter },
  ],
  exports: [UserWriteQueue],
})
export class StockWriteModule {}
