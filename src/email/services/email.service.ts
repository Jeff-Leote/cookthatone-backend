import { Injectable, Logger } from '@nestjs/common';
import { Unit } from '@prisma/client';
import { isInvisibleOrControl } from '../../common/invisible-chars';

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// Plafond du titre de recette repris dans le sujet, en points de code : un
// sujet trop long est tronqué ou rejeté par les messageries.
export const MAX_SUBJECT_TITLE_LENGTH = 100;

// Marques gauche-droite et droite-gauche : invisibles, absentes de la liste
// partagée (qui sert aussi aux adresses) mais indésirables dans un sujet.
const DIRECTION_MARKS = [0x200e, 0x200f];

// Substituts isolés (texte mal formé) : refusés par certains fournisseurs.
const isLoneSurrogate = (code: number) => code >= 0xd800 && code <= 0xdfff;

// Un titre ne doit jamais porter de retour à la ligne, de caractère de contrôle
// ou invisible dans un sujet (en-tête d'e-mail) : on les remplace par une
// espace, on ramène toute suite d'espaces à une seule, puis on coupe **par
// points de code** (jamais au milieu d'un emoji) en ajoutant « … » quand le
// titre est tronqué. Le résultat ne dépasse jamais MAX_SUBJECT_TITLE_LENGTH
// points de code, « … » compris.
export function formatSubjectTitle(title: string): string {
  const spaced = Array.from(title)
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return isInvisibleOrControl(code) ||
        DIRECTION_MARKS.includes(code) ||
        isLoneSurrogate(code)
        ? ' '
        : char;
    })
    .join('');
  const clean = spaced.replace(/\s+/g, ' ').trim();
  const chars = Array.from(clean);
  if (chars.length <= MAX_SUBJECT_TITLE_LENGTH) return clean;
  return `${chars
    .slice(0, MAX_SUBJECT_TITLE_LENGTH - 1)
    .join('')
    .trimEnd()}…`;
}

const BREVO_SEND_URL = 'https://api.brevo.com/v3/smtp/email';

const UNIT_LABEL: Record<Unit, string> = {
  G: 'g',
  KG: 'kg',
  ML: 'ml',
  CL: 'cl',
  L: 'L',
  PIECE: 'pièce(s)',
  CUILLERE_A_SOUPE: 'cuillère(s) à soupe',
  CUILLERE_A_CAFE: 'cuillère(s) à café',
  TASSE: 'tasse(s)',
  PINCEE: 'pincée(s)',
};

export interface StockDeficit {
  ingredientName: string;
  missing: number;
  unit: Unit;
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly apiKey = process.env.BREVO_API_KEY;
  private readonly fromEmail =
    process.env.EMAIL_FROM ?? 'no-reply@cookthatone.app';
  private readonly fromName = process.env.EMAIL_FROM_NAME ?? 'CookthatOne';

  async sendVerificationEmail(to: string, pseudo: string, verifyUrl: string) {
    await this.send(
      to,
      'Confirme ton adresse email — CookthatOne',
      `
        <p>Bonjour ${escapeHtml(pseudo)},</p>
        <p>Merci de t'être inscrit sur CookthatOne. Clique sur le lien ci-dessous pour valider ton adresse email et activer ton compte :</p>
        <p><a href="${verifyUrl}">${escapeHtml(verifyUrl)}</a></p>
        <p>Ce lien expire dans 24 heures.</p>
      `,
      "l'email de vérification",
    );
  }

  async sendPasswordResetEmail(to: string, pseudo: string, resetUrl: string) {
    await this.send(
      to,
      'Réinitialise ton mot de passe — CookthatOne',
      `
        <p>Bonjour ${escapeHtml(pseudo)},</p>
        <p>Tu as demandé à réinitialiser ton mot de passe sur CookthatOne. Clique sur le lien ci-dessous pour choisir un nouveau mot de passe :</p>
        <p><a href="${resetUrl}">${escapeHtml(resetUrl)}</a></p>
        <p>Ce lien expire dans 1 heure. Si tu n'es pas à l'origine de cette demande, ignore cet email.</p>
      `,
      "l'email de réinitialisation du mot de passe",
    );
  }

  async sendInsufficientStockEmail(
    to: string,
    pseudo: string,
    recipeTitle: string,
    deficits: StockDeficit[],
  ) {
    const items = deficits
      .map(
        (d) =>
          `<li>${escapeHtml(d.ingredientName)} : il vous manque ${d.missing} ${UNIT_LABEL[d.unit]}</li>`,
      )
      .join('');

    await this.send(
      to,
      `Stock insuffisant pour "${formatSubjectTitle(recipeTitle)}" — CookthatOne`,
      `
        <p>Bonjour ${escapeHtml(pseudo)},</p>
        <p>Vous avez validé la recette <strong>${escapeHtml(recipeTitle)}</strong>, mais votre stock ne couvrait pas tous les ingrédients nécessaires :</p>
        <ul>${items}</ul>
        <p>N'oubliez pas de faire vos courses ou de remettre votre stock à jour.</p>
      `,
      "l'email de stock insuffisant",
    );
  }

  private async send(
    to: string,
    subject: string,
    htmlContent: string,
    description: string,
  ) {
    try {
      const res = await fetch(BREVO_SEND_URL, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'api-key': this.apiKey ?? '',
        },
        body: JSON.stringify({
          sender: { name: this.fromName, email: this.fromEmail },
          to: [{ email: to }],
          subject,
          htmlContent,
        }),
      });
      if (!res.ok) {
        const body = await res.text();
        throw new Error(`Brevo a renvoyé ${res.status} : ${body}`);
      }
    } catch (error) {
      // Un échec d'envoi ne doit jamais faire échouer l'opération métier
      // qui a déclenché l'email (inscription, validation d'un repas...).
      this.logger.error(
        `Échec de l'envoi de ${description}`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
}
