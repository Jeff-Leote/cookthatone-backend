import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/services/prisma.service';
import { EmailService } from '../src/email/services/email.service';
import { fixedIp } from './support/test-ip';

interface AuthResponse {
  access_token: string;
}

// Limiteur de débit propre à la route de confirmation (10 par minute et par IP),
// isolé dans sa suite : ses compteurs en mémoire ne doivent pas perturber les
// autres. Chaque requête porte un corps vide (400) : rien n'est écrit en base,
// seul le limiteur est mesuré (il passe avant la validation).
describe("Limiteur de débit de la confirmation d'import (e2e)", () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let server: App;
  let token: string;

  const suffix = Date.now().toString().slice(-8);
  const user = {
    email: `e2e-confirm-throttle-${suffix}@test.local`,
    pseudo: `e2ecthr${suffix}`,
    password: 'motdepasse123',
  };
  // IP propres à cette suite : les compteurs du limiteur sont en mémoire, dans
  // l'application créée par la suite, donc neufs à chaque exécution.
  const FIXED_IP = fixedIp('recipe-import-confirm-throttle', 60);
  const OTHER_IP = fixedIp('recipe-import-confirm-throttle', 61);

  const confirm = (ip: string) =>
    request(server)
      .post('/recipes/import/confirm')
      .set({ Authorization: `Bearer ${token}`, 'X-Forwarded-For': ip })
      .send({});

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
    prisma = app.get(PrismaService);

    await request(server)
      .post('/auth/register')
      .set('X-Forwarded-For', fixedIp('recipe-import-confirm-throttle', 62))
      .send(user)
      .expect(201);
    await prisma.user.update({
      where: { email: user.email },
      data: { emailVerified: true },
    });
    const login = await request(server)
      .post('/auth/login')
      .set('X-Forwarded-For', fixedIp('recipe-import-confirm-throttle', 63))
      .send(user);
    token = (login.body as AuthResponse).access_token;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: user.email } });
    await app.close();
  });

  it('accepte 10 requêtes par minute depuis une même IP, refuse la 11e en 429', async () => {
    for (let i = 1; i <= 10; i++) {
      await confirm(FIXED_IP).expect(400);
    }
    await confirm(FIXED_IP).expect(429);
    await confirm(FIXED_IP).expect(429);
  });

  it('ne limite pas une autre IP', async () => {
    await confirm(OTHER_IP).expect(400);
  });
});
