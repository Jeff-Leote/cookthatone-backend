import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { IngredientsService } from '../../ingredients/services/ingredients.service';
import { PrismaService } from '../../prisma/services/prisma.service';
import {
  limitLockWait,
  lockUserStock,
  rethrowStockWriteFailure,
} from '../../common/concurrency';
import { UserWriteQueue } from '../../common/user-write-queue';
import { ACCESS_DENIED_MESSAGE } from '../../common/messages';
import { convertQuantity, incompatibleUnitMessage } from '../../common/units';
import { CreateStockDto } from '../dtos/create-stock.dto';
import { UpdateStockDto } from '../dtos/update-stock.dto';
import { FindStockQueryDto } from '../dtos/find-stock-query.dto';

const UNIQUE_CONSTRAINT_VIOLATION = 'P2002';
const EXPIRING_SOON_WINDOW_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

@Injectable()
export class StockService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly userWrites: UserWriteQueue,
    private readonly ingredients: IngredientsService,
  ) {}

  findAll(userId: string, query: FindStockQueryDto) {
    return this.prisma.stock.findMany({
      where: {
        userId,
        ...(query.expiringSoon
          ? {
              expiresAt: {
                not: null,
                lte: new Date(
                  Date.now() + EXPIRING_SOON_WINDOW_DAYS * MS_PER_DAY,
                ),
              },
            }
          : {}),
      },
      orderBy: { expiresAt: 'asc' },
      include: { ingredient: true },
    });
  }

  // Création, modification et suppression passent par la file des écritures de
  // stock de l'utilisateur, puis par une transaction qui prend d'abord le verrou
  // de stock de l'utilisateur : une validation de repas ou de liste de courses
  // simultanée n'écrase jamais la quantité saisie, et inversement. Le contrôle
  // d'appartenance (404 si l'ingrédient est inconnu, 403 s'il est à un autre
  // utilisateur) passe avant la file. L'ingrédient est relu après le verrou :
  // son unité peut changer en même temps (changement d'unité d'un ingrédient).
  async create(userId: string, dto: CreateStockDto) {
    await this.ingredients.ensureOwnedIngredient(userId, dto.ingredientId);

    return this.userWrites.run(userId, () => this.createLocked(userId, dto));
  }

  private createLocked(userId: string, dto: CreateStockDto) {
    return this.prisma
      .$transaction(async (tx) => {
        await limitLockWait(tx);
        await lockUserStock(tx, userId);

        const ingredient = await tx.ingredient.findFirst({
          where: { id: dto.ingredientId, userId },
        });
        if (!ingredient) {
          throw new NotFoundException('Ingrédient introuvable');
        }

        // L'unité de l'ingrédient est définitive : le stock y est toujours
        // enregistré, quelle que soit l'unité compatible saisie.
        const quantity = convertQuantity(
          dto.quantity,
          dto.unit,
          ingredient.defaultUnit,
          ingredient.gramsPerTablespoon,
        );
        if (quantity === null) {
          throw new BadRequestException(
            incompatibleUnitMessage(
              dto.unit,
              ingredient.name,
              ingredient.defaultUnit,
            ),
          );
        }
        if (quantity <= 0) {
          throw new BadRequestException('La quantité est trop petite');
        }

        return tx.stock.create({
          data: {
            userId,
            ingredientId: dto.ingredientId,
            quantity,
            unit: ingredient.defaultUnit,
            expiresAt: dto.expiresAt,
          },
          include: { ingredient: true },
        });
      })
      .catch((error: unknown) => {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === UNIQUE_CONSTRAINT_VIOLATION
        ) {
          throw new ConflictException('Cet ingrédient est déjà en stock');
        }
        return rethrowStockWriteFailure(error);
      });
  }

  async update(userId: string, id: string, dto: UpdateStockDto) {
    await this.ensureOwnedStock(userId, id);
    return this.userWrites.run(userId, () =>
      this.prisma
        .$transaction(async (tx) => {
          await limitLockWait(tx);
          await lockUserStock(tx, userId);
          return tx.stock.update({
            where: { id, userId },
            data: dto,
            include: { ingredient: true },
          });
        })
        .catch(rethrowStockWriteFailure),
    );
  }

  async remove(userId: string, id: string) {
    await this.ensureOwnedStock(userId, id);
    await this.userWrites.run(userId, () =>
      this.prisma
        .$transaction(async (tx) => {
          await limitLockWait(tx);
          await lockUserStock(tx, userId);
          await tx.stock.delete({ where: { id, userId } });
        })
        .catch(rethrowStockWriteFailure),
    );
  }

  private async ensureOwnedStock(userId: string, id: string) {
    const stock = await this.prisma.stock.findUnique({ where: { id } });
    if (!stock) {
      throw new NotFoundException('Article de stock introuvable');
    }
    if (stock.userId !== userId) {
      throw new ForbiddenException(ACCESS_DENIED_MESSAGE);
    }
    return stock;
  }
}
