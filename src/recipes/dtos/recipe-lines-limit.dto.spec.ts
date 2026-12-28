import { ArgumentMetadata, ValidationPipe } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { MAX_INGREDIENTS, MAX_STEPS } from '../../common/limits';
import {
  MAX_INGREDIENTS as IMPORT_MAX_INGREDIENTS,
  MAX_STEPS as IMPORT_MAX_STEPS,
} from '../../recipe-import/recipe-import.constants';
import { CreateRecipeDto } from './create-recipe.dto';
import { ReplaceRecipeStepsDto } from './replace-recipe-steps.dto';

// Ticket #154 : plafond du nombre de lignes d'une recette, identique à celui
// de l'import, avec le même message en français.
const MESSAGES = {
  ingredients: 'La recette ne peut pas avoir plus de 100 ingrédients',
  steps: 'La recette ne peut pas avoir plus de 100 étapes',
};

const UUID = '6f1c2f6e-2d3b-4c1a-9a57-0a1b2c3d4e5f';
const ingredients = (count: number) =>
  Array.from({ length: count }, () => ({
    ingredientId: UUID,
    quantity: 1,
    unit: 'G',
  }));
const steps = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    stepOrder: i + 1,
    instruction: 'Mélanger',
  }));

async function messagesOf(object: object): Promise<string[]> {
  const out: string[] = [];
  const walk = (list: ValidationError[]) => {
    for (const error of list) {
      out.push(...Object.values(error.constraints ?? {}));
      walk(error.children ?? []);
    }
  };
  walk(await validate(object));
  return out;
}

describe('Plafond des lignes d’une recette (#154)', () => {
  it('reprend les valeurs de l’import (100 lignes)', () => {
    expect(MAX_INGREDIENTS).toBe(100);
    expect(MAX_STEPS).toBe(100);
    expect(IMPORT_MAX_INGREDIENTS).toBe(MAX_INGREDIENTS);
    expect(IMPORT_MAX_STEPS).toBe(MAX_STEPS);
  });

  describe('CreateRecipeDto', () => {
    const build = (overrides: Record<string, unknown>) =>
      plainToInstance(CreateRecipeDto, { title: 'Tarte', ...overrides });

    it('accepte 100 ingrédients', async () => {
      const dto = build({ ingredients: ingredients(MAX_INGREDIENTS) });
      expect(await messagesOf(dto)).toEqual([]);
    });

    it('refuse 101 ingrédients en français', async () => {
      const dto = build({ ingredients: ingredients(MAX_INGREDIENTS + 1) });
      expect(await messagesOf(dto)).toEqual([MESSAGES.ingredients]);
    });

    it('accepte 100 étapes', async () => {
      const dto = build({ steps: steps(MAX_STEPS) });
      expect(await messagesOf(dto)).toEqual([]);
    });

    it('refuse 101 étapes en français', async () => {
      const dto = build({ steps: steps(MAX_STEPS + 1) });
      expect(await messagesOf(dto)).toEqual([MESSAGES.steps]);
    });

    it('accepte une recette sans ingrédient ni étape', async () => {
      expect(await messagesOf(build({}))).toEqual([]);
    });
  });

  describe('ReplaceRecipeStepsDto', () => {
    const build = (count: number) =>
      plainToInstance(ReplaceRecipeStepsDto, { steps: steps(count) });

    it('accepte 100 étapes', async () => {
      expect(await messagesOf(build(MAX_STEPS))).toEqual([]);
    });

    it('refuse 101 étapes en français', async () => {
      expect(await messagesOf(build(MAX_STEPS + 1))).toEqual([MESSAGES.steps]);
    });
  });

  // Même pipe qu'en production : la borne est appliquée avant le service, donc
  // avant toute lecture ou écriture en base, et répond 400.
  describe('pipe de validation global', () => {
    const pipe = new ValidationPipe({ whitelist: true, transform: true });
    const metadata = (metatype: ArgumentMetadata['metatype']) => ({
      type: 'body' as const,
      metatype,
    });

    it('répond 400 pour 101 étapes au remplacement', async () => {
      await expect(
        pipe.transform(
          { steps: steps(MAX_STEPS + 1) },
          metadata(ReplaceRecipeStepsDto),
        ),
      ).rejects.toMatchObject({
        status: 400,
        response: { message: [MESSAGES.steps] },
      });
    });

    it('répond 400 pour 101 ingrédients à la création', async () => {
      await expect(
        pipe.transform(
          { title: 'Tarte', ingredients: ingredients(MAX_INGREDIENTS + 1) },
          metadata(CreateRecipeDto),
        ),
      ).rejects.toMatchObject({
        status: 400,
        response: { message: [MESSAGES.ingredients] },
      });
    });

    it('laisse passer 100 étapes au remplacement', async () => {
      const out = (await pipe.transform(
        { steps: steps(MAX_STEPS) },
        metadata(ReplaceRecipeStepsDto),
      )) as ReplaceRecipeStepsDto;
      expect(out.steps).toHaveLength(MAX_STEPS);
    });
  });
});
