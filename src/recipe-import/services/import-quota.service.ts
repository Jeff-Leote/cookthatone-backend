import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { RedisService } from '../../redis/services/redis.service';
import {
  DAILY_IMPORT_LIMIT,
  QUOTA_TIME_ZONE,
  QUOTA_TTL_MARGIN_SECONDS,
  REDIS_TIMEOUT_MS,
} from '../recipe-import.constants';
import { IMPORT_MESSAGES } from '../recipe-import.messages';

export interface ImportQuota {
  limit: number;
  remaining: number;
}

const DAY_FORMAT = new Intl.DateTimeFormat('en-CA', {
  timeZone: QUOTA_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

/** Jour (AAAA-MM-JJ) et secondes écoulées depuis minuit, à l'heure de Paris. */
export function parisDay(now: Date): { day: string; secondsIntoDay: number } {
  const parts: Record<string, string> = {};
  for (const part of DAY_FORMAT.formatToParts(now)) {
    parts[part.type] = part.value;
  }
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    secondsIntoDay:
      Number(parts.hour) * 3600 +
      Number(parts.minute) * 60 +
      Number(parts.second),
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

@Injectable()
export class ImportQuotaService {
  private readonly logger = new Logger(ImportQuotaService.name);

  constructor(private readonly redis: RedisService) {}

  /**
   * Compte un import pour l'utilisateur, avant tout téléchargement : c'est lui
   * qui coûte. Le compteur est incrémenté de façon atomique (jamais lu puis écrit).
   * @throws HttpException 429 au-delà de la limite quotidienne.
   * @throws ServiceUnavailableException 503 si Redis ne répond pas (échec fermé).
   */
  async consume(userId: string, now: Date = new Date()): Promise<ImportQuota> {
    const { day, secondsIntoDay } = parisDay(now);
    const key = `import:quota:${userId}:${day}`;
    const ttlSeconds = 86400 - secondsIntoDay + QUOTA_TTL_MARGIN_SECONDS;

    let count: number;
    try {
      count = await withTimeout(
        this.redis.incrementWithExpiry(key, ttlSeconds),
        REDIS_TIMEOUT_MS,
      );
    } catch {
      this.logger.error('Compteur de quota des imports indisponible');
      throw new ServiceUnavailableException(IMPORT_MESSAGES.unavailable);
    }

    if (count > DAILY_IMPORT_LIMIT) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: IMPORT_MESSAGES.quotaExceeded,
          error: 'Too Many Requests',
          quota: { limit: DAILY_IMPORT_LIMIT, remaining: 0 },
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    return { limit: DAILY_IMPORT_LIMIT, remaining: DAILY_IMPORT_LIMIT - count };
  }
}
