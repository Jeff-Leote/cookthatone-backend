import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { StockWriteModule } from '../common/stock-write.module';
import { IngredientsController } from './controllers/ingredients.controller';
import { IngredientsService } from './services/ingredients.service';

@Module({
  imports: [PrismaModule, StockWriteModule],
  controllers: [IngredientsController],
  providers: [IngredientsService],
  exports: [IngredientsService],
})
export class IngredientsModule {}
