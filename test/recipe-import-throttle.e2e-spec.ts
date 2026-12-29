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

// Limiteur de débit propre à la route d'aperçu (5 par minute et par IP), isolé
// dans sa suite : ses compteurs en mémoire ne doivent pas perturber les autres.
// Chaque requête porte une URL invalide (400) : aucun import n'est compté au
// quota et aucun téléchargement n'a lieu, seul le limiteur est mesuré.
describe("Limiteur de débit de l'aperçu d'import (e2e)", () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let server: App;
  let token: string;

  const suffix = Date.now().toString().slice(-8);
  const user = {
    email: `e2e-import-throttle-${suffix}@test.local`,
    pseudo: `e2ethr${suffix}`,
    password: 'motdepasse123',
  };
  // IP propres à cette suite : les compteurs du limiteur sont en mémoire, dans
  // l'application créée par la suite, donc neufs à chaque exécution.
  const FIXED_IP = fixedIp('recipe-import-throttle', 50);
  const OTHER_IP = fixedIp('recipe-import-throttle', 51);

  const preview = (ip: string) =>
    request(server)
      .post('/recipes/import/preview')
      .set({ Authorization: `Bearer ${token}`, 'X-Forwarded-For': ip })
      .send({ url: 'pas une adresse' });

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
      .set('X-Forwarded-For', fixedIp('recipe-import-throttle', 52))
      .send(user)
      .expect(201);
    await prisma.user.update({
      where: { email: user.email },
      data: { emailVerified: true },
    });
    const login = await request(server)
      .post('/auth/login')
      .set('X-Forwarded-For', fixedIp('recipe-import-throttle', 53))
      .send(user);
    token = (login.body as AuthResponse).access_token;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: user.email } });
    await app.close();
  });

  it('accepte 5 requêtes par minute depuis une même IP, refuse la 6e en 429', async () => {
    for (let i = 1; i <= 5; i++) {
      await preview(FIXED_IP).expect(400);
    }
    await preview(FIXED_IP).expect(429);
    await preview(FIXED_IP).expect(429);
  });

  it('ne limite pas une autre IP', async () => {
    await preview(OTHER_IP).expect(400);
  });
});
