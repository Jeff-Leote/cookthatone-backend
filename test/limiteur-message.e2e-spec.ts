import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import type { Response } from 'supertest';
import { AppModule } from '../src/app.module';
import { RATE_LIMIT_MESSAGE } from '../src/common/messages';
import { EmailService } from '../src/email/services/email.service';
import { fixedIp } from './support/test-ip';

// Plage d'IP propre à cette suite (`trust proxy`) : les compteurs du limiteur
// sont en mémoire, une IP fixe par scénario évite tout recoupement.
const IP_GLOBAL = fixedIp('limiteur-message', 1);
const IP_AUTH = fixedIp('limiteur-message', 2);
const IP_EMAIL = fixedIp('limiteur-message', 3);

describe('Limiteur de débit : message en français (e2e)', () => {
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
    await app.init();
    server = app.getHttpServer();
  });

  afterAll(async () => {
    await app.close();
  });

  const expectFrenchRefusal = (res: Response) => {
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ statusCode: 429, message: RATE_LIMIT_MESSAGE });
    expect(res.body).not.toHaveProperty('error');
    expect(res.headers['retry-after']).toMatch(/^\d+$/);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
  };

  it('la limite globale (30 par minute) répond 429 avec le message français et Retry-After', async () => {
    // Sans jeton, la route répond 401 une fois le limiteur passé : seul le
    // limiteur est mesuré ici.
    for (let i = 0; i < 30; i++) {
      const res = await request(server)
        .get('/recipes')
        .set('X-Forwarded-For', IP_GLOBAL);
      expect(res.status).not.toBe(429);
    }

    expectFrenchRefusal(
      await request(server).get('/recipes').set('X-Forwarded-For', IP_GLOBAL),
    );
  }, 30000);

  it('la limite de connexion (5 par minute) répond 429 avec le message français et Retry-After', async () => {
    const payload = { email: 'nobody@test.local', password: 'wrongpassword' };

    for (let i = 0; i < 5; i++) {
      const res = await request(server)
        .post('/auth/login')
        .set('X-Forwarded-For', IP_AUTH)
        .send(payload);
      expect(res.status).not.toBe(429);
    }

    expectFrenchRefusal(
      await request(server)
        .post('/auth/login')
        .set('X-Forwarded-For', IP_AUTH)
        .send(payload),
    );
  }, 30000);

  it("la limite des envois d'e-mails (3 par 15 minutes) répond aussi 429 en français, sans durée annoncée", async () => {
    const payload = { email: 'nobody@test.local' };

    for (let i = 0; i < 3; i++) {
      const res = await request(server)
        .post('/auth/forgot-password')
        .set('X-Forwarded-For', IP_EMAIL)
        .send(payload);
      expect(res.status).not.toBe(429);
    }

    const res = await request(server)
      .post('/auth/forgot-password')
      .set('X-Forwarded-For', IP_EMAIL)
      .send(payload);
    expectFrenchRefusal(res);
    // Le délai exact est dans l'en-tête, pas dans le texte (il varie selon la limite).
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(60);
    expect(res.body).toMatchObject({
      message: expect.not.stringMatching(/\d/) as unknown,
    });
  }, 30000);
});
