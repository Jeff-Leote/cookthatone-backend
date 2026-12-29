import { ArgumentsHost } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ConfirmImportDto } from '../dtos/confirm-import.dto';
import { ImportPreviewDto } from '../dtos/import-preview.dto';
import { ImportBusyException } from '../filters/import-busy.exception';
import { ImportBusyFilter } from '../filters/import-busy.filter';
import type { RecipeImportConfirmService } from '../services/recipe-import-confirm.service';
import type { RecipeImportService } from '../services/recipe-import.service';
import { RecipeImportController } from './recipe-import.controller';
import type { AuthenticatedRequest } from '../../auth/interfaces/authenticated-request.interface';

describe('RecipeImportController', () => {
  it('transmet le userId du jeton et l’adresse du corps au service', async () => {
    const result = {
      draft: {},
      warnings: [],
      quota: { limit: 10, remaining: 9 },
    };
    const service = { preview: jest.fn().mockResolvedValue(result) };
    const controller = new RecipeImportController(
      service as unknown as RecipeImportService,
      {} as RecipeImportConfirmService,
    );
    const req = { user: { userId: 'user-jeton' } } as AuthenticatedRequest;

    await expect(
      controller.preview(req, { url: 'https://exemple.fr/r' }),
    ).resolves.toBe(result);
    expect(service.preview).toHaveBeenCalledWith(
      'user-jeton',
      'https://exemple.fr/r',
    );
  });

  it('ignore un userId placé dans le corps', async () => {
    const service = { preview: jest.fn().mockResolvedValue({}) };
    const controller = new RecipeImportController(
      service as unknown as RecipeImportService,
      {} as RecipeImportConfirmService,
    );
    const req = { user: { userId: 'user-jeton' } } as AuthenticatedRequest;
    const dto = plainToInstance(ImportPreviewDto, {
      url: 'https://exemple.fr/r',
      userId: 'autre-utilisateur',
    });

    await controller.preview(req, dto);

    expect(service.preview.mock.calls[0]).toEqual([
      'user-jeton',
      'https://exemple.fr/r',
    ]);
  });
});

describe('RecipeImportController.confirm', () => {
  it('transmet le userId du jeton et le brouillon au service, jamais un userId du corps', async () => {
    const created = { id: 'recette-1', createdIngredients: [] };
    const confirmService = { confirm: jest.fn().mockResolvedValue(created) };
    const controller = new RecipeImportController(
      {} as RecipeImportService,
      confirmService as unknown as RecipeImportConfirmService,
    );
    const req = { user: { userId: 'user-jeton' } } as AuthenticatedRequest;
    const dto = plainToInstance(ConfirmImportDto, {
      title: 'Tarte',
      userId: 'autre-utilisateur',
      ingredients: [{ name: 'Farine', quantity: 200, unit: 'G' }],
    });

    await expect(controller.confirm(req, dto)).resolves.toBe(created);
    expect(confirmService.confirm).toHaveBeenCalledWith('user-jeton', dto);
  });
});

describe('ImportPreviewDto', () => {
  async function errorsFor(body: unknown) {
    return validate(plainToInstance(ImportPreviewDto, body), {
      whitelist: true,
    });
  }

  it.each([
    ['https://exemple.fr/recettes/tarte?a=1&b=2'],
    ['http://exemple.fr'],
    ['  https://exemple.fr/r  '],
    [`https://exemple.fr/${'a'.repeat(2048 - 'https://exemple.fr/'.length)}`],
  ])('accepte %j', async (url) => {
    expect(await errorsFor({ url })).toEqual([]);
  });

  it.each([
    [{}],
    [{ url: '' }],
    [{ url: 42 }],
    [{ url: null }],
    [{ url: ['https://exemple.fr'] }],
    [{ url: 'exemple.fr' }],
    [{ url: 'javascript:alert(1)' }],
    [{ url: 'ftp://exemple.fr' }],
    [{ url: 'https://user:pass@exemple.fr' }],
    [{ url: 'https://exemple.fr/a b' }],
    [{ url: `https://exemple.fr/${'a'.repeat(2048)}` }],
  ])('refuse %j avec un message en français', async (body) => {
    const errors = await errorsFor(body);
    expect(errors).toHaveLength(1);
    expect(Object.values(errors[0].constraints ?? {})[0]).toContain(
      "L'adresse de la recette doit être une URL http ou https valide",
    );
  });
});

describe('ImportBusyFilter', () => {
  it('répond 503 avec l’en-tête Retry-After et le message fixe', () => {
    const response = {
      status: jest.fn().mockReturnThis(),
      setHeader: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const host = {
      switchToHttp: () => ({ getResponse: () => response }),
    } as unknown as ArgumentsHost;

    new ImportBusyFilter().catch(new ImportBusyException(), host);

    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '2');
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Le service est occupé, réessaie dans un instant',
      }),
    );
  });
});
