import { Module } from '@nestjs/common';
import { IngredientsModule } from '../ingredients/ingredients.module';
import { RedisModule } from '../redis/redis.module';
import { UrlFetcherModule } from '../url-fetcher/url-fetcher.module';
import { RecipeImportController } from './controllers/recipe-import.controller';
import { ImportConcurrencyService } from './services/import-concurrency.service';
import { ImportQuotaService } from './services/import-quota.service';
import { RecipeImportService } from './services/recipe-import.service';

@Module({
  imports: [UrlFetcherModule, IngredientsModule, RedisModule],
  controllers: [RecipeImportController],
  providers: [
    RecipeImportService,
    ImportQuotaService,
    ImportConcurrencyService,
  ],
})
export class RecipeImportModule {}
