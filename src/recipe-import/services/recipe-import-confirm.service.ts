import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Unit } from '@prisma/client';
import { IngredientsService } from '../../ingredients/services/ingredients.service';
import { roundQuantity, unitLabel } from '../../common/units';
import { withTimeout } from '../../common/with-timeout';
import { PrismaService } from '../../prisma/services/prisma.service';
import { RecipesService } from '../../recipes/services/recipes.service';
import type { ConfirmImportDto } from '../dtos/confirm-import.dto';
import type { ConfirmImportResponse } from '../dtos/confirm-import-response.dto';
import { ImportBusyException } from '../filters/import-busy.exception';
import { MAX_QUANTITY, REDIS_TIMEOUT_MS } from '../recipe-import.constants';
import {
  IMPORT_MESSAGES,
  totalQuantityMessage,
} from '../recipe-import.messages';
import { ConfirmConcurrencyService } from './confirm-concurrency.service';

const UNIQUE_CONSTRAINT_VIOLATION = 'P2002';
const FOREIGN_KEY_VIOLATION = 'P2003';
// Délai de transaction : pool épuisé (« Unable to start a transaction in the
// given time ») ou transaction trop longue.
const TRANSACTION_API_ERROR = 'P2028';
// Une seule relance : au deuxième échec, la collision n'est plus un hasard.
const MAX_ATTEMPTS = 2;
// Jusqu'à 100 ingrédients et 100 étapes dans une même transaction : la limite
// par défaut (5 s) est trop courte sur une base distante.
const TRANSACTION_OPTIONS = { maxWait: 5000, timeout: 20000 };

interface MergedLine {
  ingredientId: string;
  quantity: number;
  unit: Unit;
  /** Rang (à partir de 1) des lignes du brouillon réunies dans celle-ci. */
  positions: number[];
}

@Injectable()
export class RecipeImportConfirmService {
  private readonly logger = new Logger(RecipeImportConfirmService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ingredients: IngredientsService,
    private readonly recipes: RecipesService,
    private readonly concurrency: ConfirmConcurrencyService,
  ) {}

  /**
   * Enregistre le brouillon relu : ingrédients manquants puis recette, dans une
   * seule transaction (tout ou rien). Chaque module écrit dans ses propres
   * tables, ce service ne fait que les enchaîner.
   */
  async confirm(
    userId: string,
    dto: ConfirmImportDto,
  ): Promise<ConfirmImportResponse> {
    this.assertDistinctStepOrders(dto);

    // Avant d'ouvrir la transaction : au-delà du plafond, aucune connexion du
    // pool n'est prise.
    const release = this.concurrency.tryAcquire();
    if (!release) throw new ImportBusyException();

    let result: ConfirmImportResponse | undefined;
    try {
      for (let attempt = 1; result === undefined; attempt++) {
        try {
          result = await this.prisma.$transaction(
            (tx) => this.save(tx, userId, dto),
            TRANSACTION_OPTIONS,
          );
        } catch (error) {
          // Deux confirmations simultanées qui créent le même ingrédient (même
          // nom, ou quasi-doublon : casse, accents, « œ », pluriel simple) : la
          // seconde échoue sur l'unicité, puis le rapprochement par clé
          // normalisée retrouve l'ingrédient de la première au deuxième passage.
          if (isPrismaError(error, UNIQUE_CONSTRAINT_VIOLATION)) {
            if (attempt < MAX_ATTEMPTS) continue;
            throw new ConflictException(IMPORT_MESSAGES.confirmConflict);
          }
          throw this.translate(error);
        }
      }
    } finally {
      release();
    }

    // Seulement après la validation : une transaction annulée ne touche pas au
    // cache, et un Redis en panne n'annule pas une recette déjà enregistrée.
    await this.clearCache(userId);
    return result;
  }

  private async save(
    tx: Prisma.TransactionClient,
    userId: string,
    dto: ConfirmImportDto,
  ): Promise<ConfirmImportResponse> {
    // Ingrédients désignés par identifiant : contrôlés avant toute écriture
    // (404 si inconnu, 403 s'il est à un autre utilisateur), même si une autre
    // ligne est invalide. Le rapprochement par nom ne voit que le catalogue de
    // l'utilisateur.
    const referenced = await this.ingredients.ensureOwnedIngredients(
      userId,
      dto.ingredients
        .filter((line) => !isPresent(line.name))
        .map((line) => line.ingredientId as string),
      tx,
    );

    const namedLines = dto.ingredients.filter((line) => isPresent(line.name));
    const resolution = await this.ingredients.findOrCreateManyWithTx(
      tx,
      userId,
      namedLines.map((line) => ({
        name: line.name as string,
        defaultUnit: line.unit,
      })),
    );

    // Une ligne par ingrédient en base (unicité recette + ingrédient) : deux
    // lignes qui désignent le même ingrédient, par identifiant ou par nom, sont
    // réunies.
    const merged = new Map<string, MergedLine>();
    const namesById = new Map<string, string>();
    let namedIndex = 0;
    dto.ingredients.forEach((line, index) => {
      let ingredientId: string;
      if (isPresent(line.name)) {
        const ingredient = resolution.ingredients[namedIndex++];
        ingredientId = ingredient.id;
        namesById.set(ingredient.id, ingredient.name);
      } else {
        ingredientId = line.ingredientId as string;
      }
      const known = merged.get(ingredientId);
      if (!known) {
        merged.set(ingredientId, {
          ingredientId,
          quantity: line.quantity,
          unit: line.unit,
          positions: [index + 1],
        });
        return;
      }
      if (known.unit !== line.unit) {
        throw new BadRequestException(
          `Les lignes d'ingrédients ${known.positions[0]} et ${index + 1} désignent le même ingrédient avec des unités différentes (${unitLabel(known.unit)} et ${unitLabel(line.unit)}) : regroupe-les sur une seule ligne`,
        );
      }
      // Somme exacte, arrondie une seule fois après la dernière ligne :
      // arrondir à chaque ajout ferait disparaître les très petites quantités.
      known.quantity += line.quantity;
      known.positions.push(index + 1);
    });

    const lines = [...merged.values()];
    for (const line of lines) {
      if (line.positions.length > 1) {
        line.quantity = roundQuantity(line.quantity);
      }
    }
    for (const [id, ingredient] of referenced)
      namesById.set(id, ingredient.name);
    this.assertValidQuantities(lines, namesById);

    const recipe = await this.recipes.createWithTx(tx, userId, {
      title: dto.title,
      description: dto.description,
      servings: dto.servings,
      prepTimeMin: dto.prepTimeMin,
      cookTimeMin: dto.cookTimeMin,
      sourceUrl: dto.sourceUrl,
      ingredients: lines.map(({ ingredientId, quantity, unit }) => ({
        ingredientId,
        quantity,
        unit,
      })),
      steps: dto.steps,
    });

    return {
      ...recipe,
      createdIngredients: resolution.created.map(({ id, name }) => ({
        id,
        name,
      })),
    };
  }

  // Le total d'une ligne réunie reste dans les bornes d'une ligne seule : ni
  // nul (très petites quantités arrondies), ni infini, ni au-dessus du plafond.
  // Le nom sert seulement à dire quelle ligne est en cause.
  private assertValidQuantities(
    lines: MergedLine[],
    namesById: Map<string, string>,
  ): void {
    const invalid = lines.find(
      ({ quantity }) =>
        !Number.isFinite(quantity) || quantity <= 0 || quantity > MAX_QUANTITY,
    );
    if (!invalid) return;

    const name = namesById.get(invalid.ingredientId);
    if (name === undefined) {
      // Ne peut pas arriver : toute ligne a son nom (créé, rapproché ou contrôlé).
      throw new NotFoundException('Ingrédient introuvable');
    }
    throw new BadRequestException(totalQuantityMessage(name));
  }

  // Le champ `stepOrder` est unique par recette : un doublon finirait en erreur
  // 500 à l'écriture.
  private assertDistinctStepOrders(dto: ConfirmImportDto): void {
    const orders = (dto.steps ?? []).map((step) => step.stepOrder);
    if (new Set(orders).size !== orders.length) {
      throw new BadRequestException(IMPORT_MESSAGES.duplicateStepOrder);
    }
  }

  // L'attente est bornée : avec Redis en panne, la commande reste en file et la
  // réponse tarderait alors que la recette est déjà enregistrée.
  private async clearCache(userId: string): Promise<void> {
    try {
      await withTimeout(
        this.recipes.invalidateListCache(userId),
        REDIS_TIMEOUT_MS,
      );
    } catch (error) {
      // Les listes en cache expirent d'elles-mêmes (30 s) : on ne journalise
      // que le nom de l'erreur.
      const name = error instanceof Error ? error.name : 'ErreurInconnue';
      this.logger.warn(`Cache des recettes non vidé (${name})`);
    }
  }

  // Messages fixes : jamais celui d'une erreur reçue, jamais de pile ni de
  // contenu du brouillon dans les journaux.
  private translate(error: unknown): HttpException {
    if (error instanceof HttpException) return error;
    const name = error instanceof Error ? error.name : 'ErreurInconnue';
    this.logger.warn(`Confirmation d'import échouée (${name})`);
    if (isPrismaError(error, TRANSACTION_API_ERROR)) {
      return new ImportBusyException();
    }
    // Ingrédient supprimé entre la lecture et l'écriture.
    if (isPrismaError(error, FOREIGN_KEY_VIOLATION)) {
      return new NotFoundException('Ingrédient introuvable');
    }
    return new InternalServerErrorException(IMPORT_MESSAGES.confirmUnexpected);
  }
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function isPrismaError(error: unknown, code: string): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === code
  );
}
