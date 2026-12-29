import type { NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import request from 'supertest';
import { configureBodyParsers, IMPORT_CONFIRM_PATH } from './body-parsers';

function buildApp() {
  const app = express();
  configureBodyParsers(app as unknown as Pick<NestExpressApplication, 'use'>);
  const echo: express.RequestHandler = (req, res) => {
    res.status(200).json({ size: JSON.stringify(req.body).length });
  };
  app.post(IMPORT_CONFIRM_PATH, echo);
  app.post('/recipes', echo);
  app.post('/recipes/import/preview', echo);
  return app;
}

const bodyOf = (bytes: number) => ({ texte: 'a'.repeat(bytes) });

describe('configureBodyParsers', () => {
  it('garde la limite de 10 Ko sur les routes ordinaires', async () => {
    const app = buildApp();

    await request(app).post('/recipes').send(bodyOf(9000)).expect(200);
    await request(app).post('/recipes').send(bodyOf(11000)).expect(413);
    await request(app)
      .post('/recipes/import/preview')
      .send(bodyOf(11000))
      .expect(413);
  });

  it('élargit la limite à 64 Ko sur la seule route de confirmation', async () => {
    const app = buildApp();

    await request(app)
      .post(IMPORT_CONFIRM_PATH)
      .send(bodyOf(60000))
      .expect(200);
    await request(app)
      .post(IMPORT_CONFIRM_PATH)
      .send(bodyOf(66000))
      .expect(413);
  });
});

describe('configureBodyParsers : variantes du chemin de confirmation', () => {
  it('élargit aussi la limite avec une barre finale (/recipes/import/confirm/)', async () => {
    const app = buildApp();

    await request(app)
      .post(`${IMPORT_CONFIRM_PATH}/`)
      .send(bodyOf(60000))
      .expect(200);
    await request(app)
      .post(`${IMPORT_CONFIRM_PATH}/`)
      .send(bodyOf(66000))
      .expect(413);
  });

  // Comportement actuel, documenté : le montage se fait par préfixe, donc un
  // sous-chemin inexistant est lu jusqu'à 64 Ko avant de répondre 404 (le corps
  // n'est pas conservé et la limite reste étroite). Un corps plus gros est refusé.
  it('lit un sous-chemin (/recipes/import/confirm/x) jusqu’à 64 Ko puis répond 404', async () => {
    const app = buildApp();

    await request(app)
      .post(`${IMPORT_CONFIRM_PATH}/x`)
      .send(bodyOf(60000))
      .expect(404);
    await request(app)
      .post(`${IMPORT_CONFIRM_PATH}/x`)
      .send(bodyOf(66000))
      .expect(413);
  });

  it('garde 10 Ko sur un chemin voisin (/recipes/import/confirmx)', async () => {
    const app = buildApp();

    await request(app)
      .post(`${IMPORT_CONFIRM_PATH}x`)
      .send(bodyOf(11000))
      .expect(413);
  });
});
