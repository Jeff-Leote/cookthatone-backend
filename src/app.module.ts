import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AppController } from './app.controller';
import { RATE_LIMIT_MESSAGE } from './common/messages';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { RecipesModule } from './recipes/recipes.module';
import { IngredientsModule } from './ingredients/ingredients.module';
import { CalendarModule } from './calendar/calendar.module';
import { StockModule } from './stock/stock.module';
import { ShoppingModule } from './shopping/shopping.module';
import { SchedulerModule } from './scheduler/scheduler.module';
import { RecipeImportModule } from './recipe-import/recipe-import.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    // Limite globale par IP contre les abus généraux ; /auth/login et
    // /auth/register appliquent une limite plus stricte dédiée au
    // brute-force (voir @Throttle() sur AuthController).
    ThrottlerModule.forRoot({
      throttlers: [{ name: 'default', ttl: 60000, limit: 30 }],
      // Message français pour toutes les limites (le défaut du composant est
      // en anglais) ; le code 429 et `Retry-After` sont posés par le composant.
      errorMessage: RATE_LIMIT_MESSAGE,
    }),
    PrismaModule,
    AuthModule,
    RecipesModule,
    IngredientsModule,
    CalendarModule,
    StockModule,
    ShoppingModule,
    SchedulerModule,
    RecipeImportModule,
  ],
  controllers: [AppController],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
