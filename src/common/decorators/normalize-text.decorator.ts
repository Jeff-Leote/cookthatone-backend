import { Transform } from 'class-transformer';
import { normalizeText } from '../normalize-text';

// Pour un texte libre qui n'est ni enregistré ni nettoyé du balisage (une
// recherche) mais qui atteint la base : retire les caractères de contrôle (le
// caractère nul est refusé par PostgreSQL) et passe le texte en forme NFC, sans
// toucher aux espaces ni à la casse. Une valeur qui n'est pas une chaîne est
// laissée à la validation.
export function NormalizeText(): PropertyDecorator {
  return Transform(({ value }: { value: unknown }): unknown =>
    typeof value === 'string' ? normalizeText(value) : value,
  );
}
