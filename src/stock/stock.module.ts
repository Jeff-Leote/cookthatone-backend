import { Module } from '@nestjs/common';
import { IngredientsModule } from '../ingredients/ingredients.module';
import { PrismaModule } from '../prisma/prisma.module';
import { StockWriteModule } from '../common/stock-write.module';
import { StockController } from './controllers/stock.controller';
import { StockService } from './services/stock.service';

@Module({
  imports: [PrismaModule, StockWriteModule, IngredientsModule],
  controllers: [StockController],
  providers: [StockService],
})
export class StockModule {}
