import { Module } from '@nestjs/common';
import { IngredientsModule } from '../ingredients/ingredients.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RecipesModule } from '../recipes/recipes.module';
import { RedisModule } from '../redis/redis.module';
import { UrlFetcherModule } from '../url-fetcher/url-fetcher.module';
import { RecipeImportController } from './controllers/recipe-import.controller';
import { ConfirmConcurrencyService } from './services/confirm-concurrency.service';
import { ImportConcurrencyService } from './services/import-concurrency.service';
import { ImportQuotaService } from './services/import-quota.service';
import { RecipeImportConfirmService } from './services/recipe-import-confirm.service';
import { RecipeImportService } from './services/recipe-import.service';

@Module({
  imports: [
    UrlFetcherModule,
    IngredientsModule,
    RecipesModule,
    PrismaModule,
    RedisModule,
  ],
  controllers: [RecipeImportController],
  providers: [
    RecipeImportService,
    RecipeImportConfirmService,
    ImportQuotaService,
    ImportConcurrencyService,
    ConfirmConcurrencyService,
  ],
})
export class RecipeImportModule {}
