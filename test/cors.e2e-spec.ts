import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { corsOptions } from '../src/common/cors';
import { EmailService } from '../src/email/services/email.service';
import { fixedIp } from './support/test-ip';

const ALLOWED_ORIGIN = 'https://app.example.test';
const OTHER_ALLOWED_ORIGIN = 'https://autre.example.test';
const FOREIGN_ORIGIN = 'https://inconnu.example.test';

// Plage d'IP propre à cette suite (`trust proxy`) : le compteur du limiteur
// de débit est en mémoire, mais une IP fixe évite tout recoupement.
const IP_LIMITED = fixedIp('cors', 1);
const IP_NORMAL = fixedIp('cors', 2);

describe('CORS : en-têtes exposés (e2e)', () => {
  let app: NestExpressApplication;
  let server: App;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EmailService)
      .useValue({
        sendVerificationEmail: () => Promise.resolve(),
        sendInsufficientStockEmail: () => Promise.resolve(),
      })
      .compile();

    app = moduleFixture.createNestApplication<NestExpressApplication>();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    app.set('trust proxy', 1);
    // Même configuration CORS que `main.ts` (fonction partagée).
    app.enableCors(corsOptions(`${ALLOWED_ORIGIN},${OTHER_ALLOWED_ORIGIN}`));
    await app.init();
    server = app.getHttpServer();
  });

  afterAll(async () => {
    await app.close();
  });

  it('expose Retry-After sur une réponse 429 d’une origine autorisée', async () => {
    const payload = { email: 'nobody@test.local', password: 'wrongpassword' };

    // Les 5 premières tentatives passent le limiteur ; leur code (401 ou autre)
    // n'est pas vérifié ici.
    for (let i = 0; i < 5; i++) {
      await request(server)
        .post('/auth/login')
        .set('Origin', ALLOWED_ORIGIN)
        .set('X-Forwarded-For', IP_LIMITED)
        .send(payload);
    }

    const res = await request(server)
      .post('/auth/login')
      .set('Origin', ALLOWED_ORIGIN)
      .set('X-Forwarded-For', IP_LIMITED)
      .send(payload);

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
    expect(res.headers['access-control-expose-headers']).toMatch(
      /(^|,\s*)Retry-After(\s*,|$)/i,
    );
  }, 30000);

  it('expose aussi Retry-After sur une réponse normale d’une origine autorisée', async () => {
    const res = await request(server)
      .get('/health')
      .set('Origin', OTHER_ALLOWED_ORIGIN)
      .set('X-Forwarded-For', IP_NORMAL);

    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(
      OTHER_ALLOWED_ORIGIN,
    );
    expect(res.headers['access-control-expose-headers']).toMatch(
      /(^|,\s*)Retry-After(\s*,|$)/i,
    );
  });

  it('ne donne aucun accès CORS à une origine non autorisée', async () => {
    const res = await request(server)
      .get('/health')
      .set('Origin', FOREIGN_ORIGIN)
      .set('X-Forwarded-For', IP_NORMAL);

    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
