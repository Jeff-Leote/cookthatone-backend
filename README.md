# cookthatone-backend

Backend NestJS pour CookthatOne — projet personnel CDA RNCP37873.

Stack : NestJS v11 · Prisma v7 · PostgreSQL 16 · JWT/Passport · Docker · GitHub Actions.

## Installation

```bash
npm install
cp .env.example .env
docker compose up -d postgres
npx prisma migrate dev --name init
```

> **Windows** : les connexions TCP reelles vers le Postgres docker-compose echouent depuis un
> process Node natif Windows dans cet environnement, avec des erreurs `P1000: Authentication
> failed ... credentials for (not available)` (Prisma) ou `authentification par mot de passe
> echouee` (driver `pg` brut) — sans qu'aucune tentative de connexion n'atteigne Postgres (rien
> dans ses logs). Confirme independant de Prisma : le driver `pg` pur echoue de la meme facon, et
> changer la methode d'authentification (`trust` compris) ne change rien. C'est un probleme reseau
> Windows/Docker Desktop de cet environnement, pas un bug de code ni de config — et ca ne touche
> pas la CI (runners Linux) ni la prod (Docker Linux sur Render).
>
> `npx prisma generate` fonctionne normalement sur Windows (il n'ouvre pas de connexion reseau).
> Pour tout ce qui interroge reellement la base (`prisma migrate`, `prisma studio`, `npm run
> start`/`start:dev`, tester les endpoints en local), lancez la commande depuis un conteneur Linux
> sur le meme reseau Docker :
>
> ```bash
> docker run --rm --network cookthatone-backend_default \
>   -v "$(pwd):/app" -w /app \
>   -e DATABASE_URL="postgresql://cookthatone:cookthatone@postgres:5432/cookthatone?schema=public" \
>   node:22-alpine sh -c "npm install --no-save dotenv && npx prisma migrate dev --name init"
> ```
>
> Pour lancer le serveur complet en Linux, le plus simple reste WSL2 (npm install natif, pas de
> mount cross-OS) plutot qu'un conteneur ephemere avec `node_modules` Windows monte dedans (les
> binaires natifs comme `bcrypt` ou les moteurs Prisma ne sont pas compatibles entre OS).

## Lancer le projet

```bash
npm run start:dev   # hot-reload, localhost:3000
npx prisma studio    # localhost:5555
```

> **Windows** : les deux commandes ci-dessus ouvrent une vraie connexion a Postgres — voir la note
> Windows dans la section Installation pour le contournement (conteneur Linux / WSL2).

## API en production

L'API est déployée sur Render : <https://cookthatone-backend.onrender.com>. Vérification après un déploiement : `GET /health` répond 200 `{"status":"ok"}`. Avec l'offre gratuite, le serveur se met en veille : le premier appel peut prendre de 30 à 60 s.

## Tests

```bash
npm run test:cov   # tests unitaires (Jest, mocks Prisma)
npm run test:e2e   # tests e2e (Postgres + Redis locaux requis)
```

1607 tests unitaires · 60 suites · 24 suites e2e (343 tests)

Chaque suite e2e donne une adresse IP source différente à chaque requête (`X-Forwarded-For`) pour ne pas
dépasser le limiteur de débit. Ses adresses sont `10.<préfixe>.x.y`, le préfixe étant attribué dans
`test/support/test-ip.ts` ; une nouvelle suite y ajoute son entrée (préfixe libre, jamais d'adresse écrite
à la main). `npm test` vérifie l'unicité des préfixes.

## Sécurité

- **Access token** : JWT, durée 15 min, stocké en mémoire côté client (jamais en localStorage)
- **Refresh token** : opaque, durée 7 jours, haché SHA-256 en base ; cookie `httpOnly; SameSite=strict; path=/api/auth/` côté frontend ; rotation à chaque `/auth/refresh`
- **Rate-limiting** : `/auth/login` limité à 5 req/min par IP ; `/auth/forgot-password` et `/auth/resend-verification` à 3 req/15 min par IP ; `/health` exclu du rate-limiter
- **Body limit** : 10 Ko sur toutes les routes
- **Trust proxy** activé pour les adresses Render

## Documentation API

Swagger disponible sur `/api/docs` une fois le serveur démarré.
