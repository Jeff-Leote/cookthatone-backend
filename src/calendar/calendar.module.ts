import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { StockWriteModule } from '../common/stock-write.module';
import { EmailModule } from '../email/email.module';
import { RecipesModule } from '../recipes/recipes.module';
import { CalendarController } from './controllers/calendar.controller';
import { CalendarService } from './services/calendar.service';

@Module({
  imports: [PrismaModule, StockWriteModule, EmailModule, RecipesModule],
  controllers: [CalendarController],
  providers: [CalendarService],
})
export class CalendarModule {}
